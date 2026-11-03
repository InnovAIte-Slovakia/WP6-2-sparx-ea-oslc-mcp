"""Streaming helpers for the chat SSE endpoint: a ``<think>`` stripper, a whitespace cleaner, SSE framing.

Reasoning models (e.g. qwen *-think) emit ``<think>…</think>`` traces in the streamed content. They are
stripped incrementally before tokens are forwarded, holding back a few trailing characters so a tag
split across chunk boundaries is never leaked.
"""
import json
from typing import Any, Dict

_OPEN, _CLOSE = "<think>", "</think>"


class ThinkStripper:
    """Incrementally remove ``<think>…</think>`` spans from a token stream."""

    def __init__(self) -> None:
        self._buf = ""
        self._in_think = False

    def feed(self, text: str) -> str:
        self._buf += text
        out = ""
        while True:
            if not self._in_think:
                i = self._buf.find(_OPEN)
                if i == -1:
                    # Emit all but a possible partial open tag at the tail.
                    hold = len(_OPEN) - 1
                    if len(self._buf) > hold:
                        out += self._buf[:-hold]
                        self._buf = self._buf[-hold:]
                    break
                out += self._buf[:i]
                self._buf = self._buf[i + len(_OPEN):]
                self._in_think = True
            else:
                j = self._buf.find(_CLOSE)
                if j == -1:
                    # Drop think content; keep only a possible partial close tag tail.
                    hold = len(_CLOSE) - 1
                    if len(self._buf) > hold:
                        self._buf = self._buf[-hold:]
                    break
                self._buf = self._buf[j + len(_CLOSE):]
                self._in_think = False
        return out

    def flush(self) -> str:
        """Emit any safe remainder once the stream ends (drops an unterminated think tail)."""
        out = "" if self._in_think else self._buf
        self._buf = ""
        return out


class StreamCleaner:
    """Tidy the whitespace a reasoning model spews between steps.

    Around its tool calls and reasoning the model streams long runs of blank lines (plus leading /
    trailing whitespace). Forwarded verbatim they render as a wall of empty lines AND keep the chat
    bubble non-empty, so the frontend's typing indicator never reappears during the pauses (it reads
    as a freeze). We drop leading/trailing whitespace and cap consecutive blank lines at one, while
    preserving inline spacing and the indentation inside the actual answer (code blocks, lists)."""

    def __init__(self) -> None:
        self._started = False   # emitted any non-whitespace yet?
        self._pending = ""      # buffered whitespace run, normalised + flushed before the next text

    def feed(self, text: str) -> str:
        out = ""
        for ch in text:
            if ch.isspace():
                if self._started:          # drop leading whitespace entirely
                    self._pending += ch
            else:
                if self._pending:
                    out += self._squeeze(self._pending)
                    self._pending = ""
                out += ch
                self._started = True
        return out

    @staticmethod
    def _squeeze(ws: str) -> str:
        # No newline → inline spaces, keep as-is. Otherwise cap blank lines at one but preserve the
        # indentation that follows the final newline.
        nl = ws.count("\n")
        if nl == 0:
            return ws
        indent = ws[ws.rfind("\n") + 1:]
        return ("\n\n" if nl >= 2 else "\n") + indent

    def flush(self) -> str:
        """Trailing whitespace is dropped — no dangling blank lines at the end of the answer."""
        self._pending = ""
        return ""


def sse(event: str, data: Dict[str, Any]) -> str:
    """Format a single Server-Sent Event frame."""
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
