"""One chat turn as a stream of Server-Sent Events.

    token        {text}                        visible answer text
    reset        {}                            drop the narration streamed so far (a read follows)
    tool_start   {tool}                        a read tool is running
    tool_end     {tool}
    image        {tool, diagram, mimeType, data}  a picture a tool produced, for the user
    proposal     {id, tool, arguments, summary, signature}  an approval card
    choices      {question, options}           option buttons
    done         {}
    error        {message}

The agent's own events (LangGraph astream_events v2) are translated here and nowhere else, so this
module is the single place that decides what the user sees.
"""

import logging
from collections.abc import AsyncIterator
from typing import Any

from app.ea_tools import ImageSink, content_text
from app.proposals import ASK_OPTIONS, PROPOSE_CHANGE, PROPOSED, TERMINAL_TOOLS, ApprovalSigner, new_proposal_id
from app.stream import StreamCleaner, ThinkStripper, sse

logger = logging.getLogger(__name__)

# Streaming responses must not be buffered by proxies, or every token arrives in one blob at the end.
SSE_HEADERS = {
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
}


async def translate_events(
    events: AsyncIterator[dict[str, Any]],
    *,
    images: ImageSink,
    signer: ApprovalSigner,
) -> AsyncIterator[str]:
    stripper, cleaner = ThinkStripper(), StreamCleaner()
    # Text that continues after a card or buttons is a new paragraph. Each segment is cleaned on
    # its own, which trims the whitespace at its edges and would glue "…proposed:" to "Approve…".
    emitted_text, paragraph_due = False, False
    # Model calls that streamed tokens. A model or proxy that does not stream delivers its whole
    # answer at the end of the call instead; without this the user would see no answer at all.
    streamed: set[str] = set()
    # propose_change calls still running, by run id: their arguments become a card when they end.
    proposing: dict[str, dict[str, Any]] = {}
    try:
        async for event in events:
            kind = event.get("event")
            # A tool that propose_change calls itself (ea-mcp's write check) is not the model's
            # read: shown, it announced a tool the model never called and dropped the text
            # streamed before it.
            if kind in ("on_tool_start", "on_tool_end") and proposing.keys() & set(event.get("parent_ids") or []):
                continue
            if kind == "on_chat_model_stream" or (kind == "on_chat_model_end" and event.get("run_id", "") not in streamed):
                data = event.get("data", {})
                text = chunk_text(data.get("chunk") if kind == "on_chat_model_stream" else data.get("output"))
                if text:
                    if kind == "on_chat_model_stream":
                        streamed.add(event.get("run_id", ""))
                    visible = cleaner.feed(stripper.feed(text))
                    if visible:
                        if paragraph_due:
                            visible, paragraph_due = "\n\n" + visible, False
                        emitted_text = True
                        yield sse("token", {"text": visible})

            elif kind == "on_tool_start":
                name = event.get("name", "")
                args = (event.get("data") or {}).get("input") or {}
                tail = cleaner.feed(stripper.flush())
                if tail:
                    emitted_text = True
                    yield sse("token", {"text": tail})
                stripper, cleaner = ThinkStripper(), StreamCleaner()
                # After a read the earlier text is dropped (reset); after a card it stays, so text
                # that follows starts a new paragraph.
                paragraph_due = name in TERMINAL_TOOLS and emitted_text
                if name not in TERMINAL_TOOLS:
                    # Text before a read is "let me check…" narration; the answer comes after it.
                    emitted_text = False
                    yield sse("reset", {})
                    yield sse("tool_start", {"tool": name})
                elif name == PROPOSE_CHANGE:
                    proposing[event.get("run_id", "")] = args
                elif name == ASK_OPTIONS:
                    # The input is not validated yet: a string sent for the list would become one
                    # button per character. The tool refuses it and the model sends a list.
                    raw = args.get("options")
                    options = list(dict.fromkeys(str(o) for o in raw if str(o).strip())) if isinstance(raw, list) else []
                    if options:
                        yield sse("choices", {"question": str(args.get("question") or ""), "options": options})

            elif kind == "on_tool_end":
                name = event.get("name", "")
                if name == PROPOSE_CHANGE:
                    # The tool decides: only a proposal it showed becomes a card. A refused one gets
                    # none, and the model has the reason as the tool result to correct itself.
                    args = proposing.pop(event.get("run_id", ""), {})
                    output = (event.get("data") or {}).get("output")
                    if content_text(getattr(output, "content", output)) == PROPOSED:
                        tool, arguments = args.get("tool", ""), args.get("arguments")
                        proposal_id = new_proposal_id()
                        yield sse("proposal", {
                            "id": proposal_id,
                            "tool": tool,
                            "arguments": arguments,
                            "summary": str(args.get("summary") or ""),
                            "signature": signer.sign(proposal_id, tool, arguments),
                        })
                elif name not in TERMINAL_TOOLS:
                    yield sse("tool_end", {"tool": name})
                for image in images.drain():
                    yield sse("image", {"tool": image.tool, "diagram": image.diagram,
                                        "mimeType": image.mime_type, "data": image.data})

        tail = cleaner.feed(stripper.flush())
        if tail:
            yield sse("token", {"text": tail})
        yield sse("done", {})
    except Exception as error:  # noqa: BLE001 — a stream reports failure as an event, never as a broken 500
        logger.exception("chat turn failed")
        yield sse("error", {"message": user_facing_error(error)})


def chunk_text(chunk: Any) -> str | None:
    """Plain text of a streamed chunk, whether the provider sends a string or content blocks."""
    content = getattr(chunk, "content", None)
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(part.get("text", "") for part in content if isinstance(part, dict))
    return None


MAX_ERROR_CHARS = 400


def user_facing_error(error: Exception) -> str:
    """A message a user can act on. Proxies answer with pages of nested JSON; that goes to the log."""
    message = str(error) or type(error).__name__
    lowered = message.lower()
    if type(error).__name__ in ("APIConnectionError", "APITimeoutError") or "connection error" in lowered:
        return "The language model is not reachable. Check the LiteLLM proxy address and the network, then try again."
    if "contextwindowexceeded" in lowered or "maximum context length" in lowered:
        return ("The conversation no longer fits the model's context. Start a new conversation, or ask "
                "about one package or diagram at a time.")
    if type(error).__name__ == "GraphRecursionError":
        return "The assistant took too many steps for one answer. Ask a narrower question."
    first_line = message.strip().splitlines()[0]
    return first_line if len(first_line) <= MAX_ERROR_CHARS else first_line[:MAX_ERROR_CHARS - 1] + "…"
