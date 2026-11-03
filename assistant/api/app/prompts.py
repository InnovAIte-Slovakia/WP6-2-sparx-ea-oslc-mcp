"""The assistant's instructions — from the ea-mcp knowledge base, served as MCP prompts.

The system prompt and the task prompts (review a diagram, design from requirements, …) are data in
the same knowledge base as the methodology (rules-seed/assistant/ in ea-mcp). This service only
asks for them, so changing how the assistant works is a knowledge-base edit, not a release, and
every MCP client sees the same instructions.

The system prompt also carries, in its _meta, which ea-mcp tools the assistant works with.

FALLBACK_SYSTEM_PROMPT is used only when ea-mcp serves no system prompt (its rules toolset is off,
or the knowledge base is unreachable). It is deliberately short — the safety rules and nothing
else — so it cannot drift into a second copy of the real one. With it the assistant has no tool
selection, so it can read but not propose changes (ea_tools.select_tools).
"""

import logging
import time
from dataclasses import dataclass, field
from typing import Any

from langchain_mcp_adapters.sessions import create_session

from app.config import Settings
from app.ea_tools import EaContext, ToolSelection, connection

logger = logging.getLogger(__name__)

SYSTEM_PROMPT_NAME = "assistant_system"

FALLBACK_SYSTEM_PROMPT = """\
You are a software-modelling assistant working on a Sparx Enterprise Architect model through the \
ea-mcp tools. Ground every statement on a tool result and never invent names or identifiers. You \
cannot change the model: the knowledge base that says how is not reachable, so you can only read \
it. Say so when the user asks for a change. Answer in the language the user writes in.\
"""


@dataclass(frozen=True)
class SystemPrompt:
    text: str
    """The assistant's instructions."""
    tools: ToolSelection | None = None
    """The tools it works with; None when ea-mcp served no system prompt."""


@dataclass(frozen=True)
class PromptInfo:
    name: str
    title: str
    description: str
    kind: str
    arguments: list[dict[str, Any]] = field(default_factory=list)


class PromptSource:
    """Prompts from ea-mcp, with a short cache: they change by a knowledge-base edit, not per turn."""

    def __init__(self, settings: Settings, ttl_seconds: float = 60.0) -> None:
        self._settings = settings
        self._ttl = ttl_seconds
        self._system: tuple[float, SystemPrompt] | None = None

    async def list(self, context: EaContext) -> list[PromptInfo]:
        async with create_session(connection(self._settings, context)) as session:
            await session.initialize()
            result = await session.list_prompts()
        return [
            PromptInfo(
                name=p.name,
                title=p.title or p.name,
                description=p.description or "",
                kind=str((p.meta or {}).get("kind", "user")),
                arguments=[{"name": a.name, "description": a.description or "", "required": bool(a.required)}
                           for a in (p.arguments or [])],
            )
            for p in result.prompts
        ]

    async def _get(self, context: EaContext, name: str, arguments: dict[str, str]) -> tuple[str, Any]:
        async with create_session(connection(self._settings, context)) as session:
            await session.initialize()
            result = await session.get_prompt(name, arguments)
        text = "\n\n".join(m.content.text for m in result.messages if getattr(m.content, "type", "") == "text")
        return text, result.meta

    async def render(self, context: EaContext, name: str, arguments: dict[str, str]) -> str:
        return (await self._get(context, name, arguments))[0]

    async def system(self, context: EaContext) -> SystemPrompt:
        now = time.monotonic()
        if self._system and now - self._system[0] < self._ttl:
            return self._system[1]
        try:
            text, meta = await self._get(context, SYSTEM_PROMPT_NAME, {})
        except Exception:  # noqa: BLE001 — the assistant keeps working on the fallback, and says so in the log
            logger.warning("ea-mcp served no '%s' prompt; using the built-in fallback", SYSTEM_PROMPT_NAME,
                           exc_info=True)
            return SystemPrompt(FALLBACK_SYSTEM_PROMPT)
        prompt = SystemPrompt(text, ToolSelection.from_meta(meta))
        if prompt.tools is None:
            logger.warning("the '%s' prompt names no tools; the assistant can only read", SYSTEM_PROMPT_NAME)
        self._system = (now, prompt)
        return prompt
