"""Fakes for the three things the assistant talks to: the LLM, ea-mcp's tools, ea-mcp's prompts.

Nothing here opens a socket, so the whole suite runs without a proxy, an ea-mcp server or PCS.
"""

from collections.abc import Iterator
from typing import Any

import pytest
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import StructuredTool
from pydantic import PrivateAttr

from app.config import Settings
from app.ea_tools import DiagramImage, EaContext, EaToolset, ImageSink, ToolSelection
from app.main import Services
from app.prompts import PromptInfo, SystemPrompt
from app.proposals import ApprovalSigner

CREATE_PACKAGE_SCHEMA = {
    "type": "object",
    "properties": {
        "name": {"type": "string", "minLength": 1},
        "parentResourceIdentifier": {"type": "string", "pattern": "^(mr|pk)_"},
    },
    "required": ["name", "parentResourceIdentifier"],
    "additionalProperties": False,
}


class ScriptedModel(BaseChatModel):
    """Answers with the next scripted message on every call; tools are 'bound' by ignoring them."""

    script: list[AIMessage]
    _calls: int = PrivateAttr(default=0)
    # What each call got: its messages, and the tool_choice of the binding it went through.
    seen: list[list[BaseMessage]] = []
    tool_choices: list[Any] = []

    @property
    def _llm_type(self) -> str:
        return "scripted"

    def bind_tools(self, tools: Any, **kwargs: Any) -> "ScriptedModel":
        self.tool_choices.append(kwargs.get("tool_choice"))
        return self

    def _generate(self, messages: list[BaseMessage], stop: Any = None, run_manager: Any = None,
                  **kwargs: Any) -> ChatResult:
        self.seen.append(list(messages))
        message = self.script[min(self._calls, len(self.script) - 1)]
        self._calls += 1
        return ChatResult(generations=[ChatGeneration(message=message)])


def tool_call(name: str, args: dict[str, Any], call_id: str = "call-1") -> AIMessage:
    return AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": call_id, "type": "tool_call"}])


class FakeEa:
    """A toolset with one read tool that also yields a picture, and one write tool."""

    def __init__(self) -> None:
        self.sink = ImageSink()
        self.written: list[dict[str, Any]] = []
        self.fail_writes = False
        self.pcs_status = 201
        self.reachable = True

    async def _render(self, diagramGuid: str) -> str:  # noqa: N803 — ea-mcp's argument name
        self.sink._images.append(DiagramImage(tool="ea_db_render_diagram", mime_type="image/png",
                                              data="iVBORw0KGgo=", diagram=diagramGuid))
        return '{"drawn": {"objects": 3, "links": 2}}'

    async def _create_package(self, **kwargs: Any) -> str:
        if self.fail_writes:
            from langchain_core.tools import ToolException
            raise ToolException("PCS answered 400")
        self.written.append(kwargs)
        return f'{{"status": {self.pcs_status}, "package": {{"guid": "{{NEW}}"}}}}'

    async def load(self, settings: Settings, context: EaContext, selection: ToolSelection | None) -> EaToolset:
        self.selection = selection
        if not self.reachable:
            raise ConnectionError("connection refused")
        render = StructuredTool.from_function(coroutine=self._render, name="ea_db_render_diagram",
                                              description="render")
        create = StructuredTool(name="ea_create_package", description="create", args_schema=CREATE_PACKAGE_SCHEMA,
                                coroutine=self._create_package, handle_tool_error=True)
        return EaToolset(read=[render], write={"ea_create_package": create}, images=self.sink)


class FakePrompts:
    async def list(self, context: EaContext) -> list[PromptInfo]:
        return [PromptInfo("assistant_system", "System", "", "system"),
                PromptInfo("review_diagram", "Review this diagram", "", "user",
                           [{"name": "diagram", "description": "", "required": True}])]

    async def render(self, context: EaContext, name: str, arguments: dict[str, str]) -> str:
        if name != "review_diagram" or "diagram" not in arguments:
            raise ValueError("Prompt needs: diagram")
        return f"Review diagram {arguments['diagram']}."

    async def system(self, context: EaContext) -> SystemPrompt:
        return SystemPrompt("You are a test assistant.",
                            ToolSelection(read=frozenset({"ea_db_render_diagram"}), write=frozenset({"ea_create_package"})))


@pytest.fixture
def settings() -> Settings:
    return Settings(litellm_base_url="http://llm.invalid/v1", ea_mcp_url="http://ea.invalid/mcp",
                    ea_model="TEST_MODEL", approval_secret="test-secret-of-sufficient-length")


@pytest.fixture
def fake_ea() -> FakeEa:
    return FakeEa()


@pytest.fixture
def make_services(settings: Settings, fake_ea: FakeEa):
    def make(script: list[AIMessage] | None = None) -> Services:
        model = ScriptedModel(script=script or [AIMessage(content="Hello.")], seen=[], tool_choices=[])
        make.model = model
        return Services(settings=settings, signer=ApprovalSigner.from_settings(settings),
                        prompts=FakePrompts(),  # type: ignore[arg-type]
                        load_toolset=fake_ea.load, build_model=lambda _: model)
    return make


def sse_events(body: str) -> Iterator[tuple[str, dict[str, Any]]]:
    import json
    for frame in body.split("\n\n"):
        event, data = None, None
        for line in frame.splitlines():
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                data = line[5:].strip()
        if event:
            yield event, json.loads(data) if data else {}
