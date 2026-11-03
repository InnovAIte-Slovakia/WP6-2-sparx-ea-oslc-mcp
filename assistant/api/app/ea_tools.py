"""ea-mcp as LangChain tools, loaded per conversation turn.

Two decisions shape this module:

- **The agent can read, but never write.** Read tools are bound to the agent directly. Write tools
  are not: the agent can only *propose* a write (proposals.py), and it runs when the user approves
  the card. A prompt injection hidden in model content can therefore change nothing on its own.
- **Few, curated tools.** ea-mcp registers ~80 tools. Proxy-hosted models choose noticeably worse
  from a long list, so the agent gets the ones a modelling conversation needs. Which ones is
  knowledge-base data (ToolSelection); which of them may run without approval is ea-mcp's to say.

Every call carries X-EA-Model / X-EA-Token / X-EA-Isolated, so concurrent conversations on one
ea-mcp server cannot switch each other's model or reuse each other's token.
"""

import json
import logging
from dataclasses import dataclass, field
from typing import Any

from langchain_core.tools import BaseTool
from langchain_mcp_adapters.interceptors import MCPToolCallRequest
from langchain_mcp_adapters.sessions import StreamableHttpConnection
from langchain_mcp_adapters.tools import load_mcp_tools
from mcp.types import CallToolResult, ImageContent, TextContent

from app.config import Settings

logger = logging.getLogger(__name__)

@dataclass(frozen=True)
class ToolSelection:
    """Which ea-mcp tools the assistant works with — knowledge-base data, sent with its system prompt.

    read:  run without asking the user. Only tools ea-mcp marks read-only are accepted (select_tools):
           the selection curates, the server's own hint guards the boundary, so an edit of the
           knowledge base can never let the agent change the model without a card.
    write: offered as proposals; one runs only when the user approves its card.
    uncut: results the model must see whole (see ResultLimiter).
    """

    read: frozenset[str] = frozenset()
    write: frozenset[str] = frozenset()
    uncut: frozenset[str] = frozenset()

    @classmethod
    def from_meta(cls, meta: Any) -> "ToolSelection | None":
        """The selection in a prompt's _meta, or None when it carries none."""
        tools = meta.get("tools") if isinstance(meta, dict) else None
        if not isinstance(tools, dict):
            return None

        def names(key: str) -> frozenset[str]:
            value = tools.get(key)
            return frozenset(n for n in value if isinstance(n, str) and n) if isinstance(value, list) else frozenset()

        return cls(read=names("read"), write=names("write"), uncut=names("uncut"))


# Runs ea-mcp's checks of a write without writing; the assistant calls it when a change is proposed.
CHECK_TOOL = "ea_check_write"

# What the model reads in place of an image. The proxy models are text-only, and a tool message
# carrying an image block is rejected by some of them; the picture goes to the user instead.
IMAGE_NOTE = "[The diagram image was shown to the user in the chat. Use the text above for your own review.]"


@dataclass(frozen=True)
class EaContext:
    """Which model a conversation works on, and as whom."""

    model: str | None = None
    token: str | None = None

    def headers(self) -> dict[str, str]:
        headers = {"X-EA-Isolated": "true"}
        if self.model:
            headers["X-EA-Model"] = self.model
        if self.token:
            headers["X-EA-Token"] = self.token
        return headers


@dataclass(frozen=True)
class DiagramImage:
    tool: str
    mime_type: str
    data: str
    """Base64, as the MCP content block carried it."""
    diagram: str | None


class ResultLimiter:
    """Tool-call interceptor that caps the text a tool result puts in front of the model.

    The cut is announced in the result itself, so the model knows the answer is partial and asks
    a narrower question instead of reasoning from half a list. Tools in `uncut` are never cut: the
    methodology guidance is what the model works by, and cut at 12,000 characters it lost the
    rules of every step that had more.
    """

    def __init__(self, max_chars: int, uncut: frozenset[str] = frozenset()) -> None:
        self._max = max_chars
        self._uncut = uncut

    async def __call__(self, request: MCPToolCallRequest, handler):  # type: ignore[no-untyped-def]
        result = await handler(request)
        if not isinstance(result, CallToolResult) or request.name in self._uncut:
            return result
        budget, blocks, cut = self._max, [], 0
        for block in result.content:
            if isinstance(block, TextContent):
                kept = block.text[:max(budget, 0)]
                cut += len(block.text) - len(kept)
                budget -= len(kept)
                if kept:
                    blocks.append(block.model_copy(update={"text": kept}))
            else:
                blocks.append(block)
        if not cut:
            return result
        note = (f"[Result cut: {cut} more characters were not shown. Ask a narrower question — a "
                f"package, a type, a name filter, or a smaller limit.]")
        return result.model_copy(update={"content": [*blocks, TextContent(type="text", text=note)]})


class ImageSink:
    """Tool-call interceptor that takes images out of tool results and keeps them for the user."""

    def __init__(self) -> None:
        self._images: list[DiagramImage] = []

    async def __call__(self, request: MCPToolCallRequest, handler):  # type: ignore[no-untyped-def]
        result = await handler(request)
        if not isinstance(result, CallToolResult):
            return result
        kept, images = [], []
        for block in result.content:
            if isinstance(block, ImageContent):
                images.append(DiagramImage(
                    tool=request.name, mime_type=block.mimeType, data=block.data,
                    diagram=_diagram_of(request.args),
                ))
            else:
                kept.append(block)
        if not images:
            return result
        self._images.extend(images)
        return result.model_copy(update={"content": [*kept, TextContent(type="text", text=IMAGE_NOTE)]})

    def drain(self) -> list[DiagramImage]:
        """The images collected since the last call, oldest first."""
        images, self._images = self._images, []
        return images


def content_text(content: Any) -> str:
    """The text of a tool's content, whether it is a string or a list of content blocks."""
    if isinstance(content, str):
        return content
    return "\n".join(block.get("text", "") for block in content or []
                     if isinstance(block, dict) and block.get("type") == "text")


@dataclass
class EaToolset:
    read: list[BaseTool]
    write: dict[str, BaseTool]
    images: ImageSink = field(default_factory=ImageSink)
    # ea_check_write: ea-mcp's own checks of a write, run without writing. Never offered to the model.
    check: BaseTool | None = None

    async def write_problems(self, tool: str, arguments: dict[str, Any]) -> list[str]:
        """What ea-mcp would refuse in this write; empty when it has nothing against it.

        Fails open: when the check itself fails, the card is shown and the write, if approved, runs
        the same check again and refuses there.
        """
        if self.check is None:
            return []
        try:
            result = await self.check.ainvoke({"tool": tool, "arguments": arguments})
            return [str(problem) for problem in json.loads(content_text(result)).get("problems") or []]
        except Exception:  # noqa: BLE001 — a check that cannot run must not block a proposal
            logger.warning("ea_check_write failed for %s", tool, exc_info=True)
            return []


def connection(settings: Settings, context: EaContext) -> StreamableHttpConnection:
    headers = context.headers()
    if settings.ea_mcp_auth_token:
        headers["Authorization"] = f"Bearer {settings.ea_mcp_auth_token.get_secret_value()}"
    return {
        "transport": "streamable_http",
        "url": settings.ea_mcp_url,
        "headers": headers,
        "timeout": settings.ea_timeout_seconds,
    }


def is_read_only(tool: BaseTool) -> bool:
    """Whether ea-mcp marks the tool as one that does not change the model (MCP readOnlyHint)."""
    return bool((tool.metadata or {}).get("readOnlyHint") is True)


def select_tools(tools: list[BaseTool], selection: ToolSelection | None) -> tuple[list[BaseTool], dict[str, BaseTool]]:
    """The read tools and the write tools of a selection, from what ea-mcp offers.

    Without a selection (ea-mcp served no system prompt) the assistant can look but not change:
    every read-only tool, and no proposals.
    """
    by_name = {tool.name: tool for tool in tools}
    if selection is None:
        return sorted((t for t in tools if is_read_only(t)), key=lambda t: t.name), {}
    # A tool missing here means ea-mcp runs without that toolset (EA_TOOLSETS); the assistant works
    # with what is there rather than refusing to start.
    absent = (selection.read | selection.write) - by_name.keys()
    if absent:
        logger.info("ea-mcp does not offer: %s", ", ".join(sorted(absent)))
    unsafe = sorted(name for name in selection.read & by_name.keys() if not is_read_only(by_name[name]))
    if unsafe:
        logger.warning("not run without approval — ea-mcp does not mark them read-only: %s", ", ".join(unsafe))
    read = [by_name[name] for name in sorted(selection.read & by_name.keys()) if name not in unsafe]
    write = {name: by_name[name] for name in sorted(selection.write & by_name.keys())}
    return read, write


async def load_toolset(settings: Settings, context: EaContext, selection: ToolSelection | None = None) -> EaToolset:
    sink = ImageSink()
    uncut = selection.uncut if selection else frozenset()
    tools = await load_mcp_tools(
        None,
        connection=connection(settings, context),
        # Independent of order: the limiter counts only text, the sink only takes pictures out.
        tool_interceptors=[sink, ResultLimiter(settings.tool_result_max_chars, uncut)],
        server_name="ea-mcp",
    )
    read, write = select_tools(tools, selection)
    return EaToolset(read=read, write=write, images=sink,
                     check=next((t for t in tools if t.name == CHECK_TOOL), None))


def _diagram_of(args: dict) -> str | None:
    value = args.get("diagramGuid") or args.get("diagramIdentifier")
    return str(value) if value else None
