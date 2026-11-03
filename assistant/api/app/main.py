"""HTTP surface of the assistant.

    POST /api/chat             one chat turn, streamed as Server-Sent Events (see chat.py)
    POST /api/actions          run one approved change
    GET  /api/prompts          the task prompts the knowledge base offers (the UI's starting points)
    POST /api/prompts/{name}   one task prompt with its arguments filled in
    GET  /api/health           configuration and ea-mcp reachability, for the UI header

The service is stateless; the browser keeps the conversation. Authentication is deliberately not
built in: run it behind the organisation's SSO proxy or ingress, as the ea-mcp server itself is.

Served with `uvicorn app.main:create_app --factory`: the app is built on start from the
environment, and importing this module (tests do) has no side effects.
"""

import json
import logging
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import ToolMessage
from pydantic import BaseModel, Field

from app.agent import Focus, HistoryMessage, build_agent, build_messages, recursion_limit
from app.chat import SSE_HEADERS, translate_events, user_facing_error
from app.config import Settings, get_settings
from app.ea_tools import EaContext, EaToolset, ToolSelection, content_text, load_toolset
from app.llm import build_chat_model
from app.prompts import PromptInfo, PromptSource
from app.proposals import ApprovalLedger, ApprovalSigner, proposable_schema, terminal_tools, validate_proposal
from app.stream import sse

logger = logging.getLogger(__name__)

MAX_HISTORY = 40


@dataclass
class Services:
    """Everything a request needs from outside the process — replaced wholesale in tests."""

    settings: Settings
    signer: ApprovalSigner
    prompts: PromptSource
    ledger: ApprovalLedger = field(default_factory=ApprovalLedger)
    load_toolset: Callable[[Settings, EaContext, ToolSelection | None], Awaitable[EaToolset]] = load_toolset
    build_model: Callable[[Settings], BaseChatModel] = build_chat_model

    @classmethod
    def from_settings(cls, settings: Settings) -> "Services":
        return cls(settings=settings, signer=ApprovalSigner.from_settings(settings), prompts=PromptSource(settings))

    def context(self, model: str | None) -> EaContext:
        token = self.settings.ea_token.get_secret_value() if self.settings.ea_token else None
        return EaContext(model=model or self.settings.ea_model, token=token)

    async def toolset(self, context: EaContext) -> EaToolset:
        """ea-mcp's tools, as the knowledge base selects them (it travels with the system prompt)."""
        return await self.load_toolset(self.settings, context, (await self.prompts.system(context)).tools)


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=20_000)
    history: list[HistoryMessage] = Field(default_factory=list)
    model: str | None = Field(None, description="PCS model name; defaults to EA_MODEL")
    focus: Focus | None = None


class ActionRequest(BaseModel):
    id: str
    tool: str
    arguments: dict[str, Any]
    signature: str
    model: str | None = None


class ActionResult(BaseModel):
    ok: bool
    result: str


class PromptRequest(BaseModel):
    arguments: dict[str, str] = Field(default_factory=dict)
    model: str | None = None


class RenderedPrompt(BaseModel):
    text: str


def create_app(services: Services | None = None) -> FastAPI:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    app = FastAPI(title="EA Modelling Assistant", version="0.1.0")
    svc = services or Services.from_settings(get_settings())

    @app.post("/api/chat")
    async def chat(body: ChatRequest) -> StreamingResponse:
        context = svc.context(body.model)
        try:
            toolset = await svc.toolset(context)
        except Exception as error:  # noqa: BLE001 — reported in the stream the UI is already reading
            logger.exception("could not load ea-mcp tools")
            return error_stream(f"ea-mcp is not reachable at {svc.settings.ea_mcp_url}: {user_facing_error(error)}")

        schemas = write_schemas(toolset)
        agent = build_agent(svc.build_model(svc.settings),
                            [*toolset.read, *terminal_tools(schemas, toolset.write_problems)],
                            svc.settings.max_model_calls)
        system_prompt = (await svc.prompts.system(context)).text
        messages = build_messages(system_prompt, body.message, body.history[-MAX_HISTORY:], body.focus, context.model)
        events = agent.astream_events({"messages": messages}, version="v2",
                                      config={"recursion_limit": recursion_limit(svc.settings.max_model_calls)})
        stream = translate_events(events, images=toolset.images, signer=svc.signer)
        return StreamingResponse(stream, media_type="text/event-stream", headers=SSE_HEADERS)

    @app.post("/api/actions")
    async def run_action(body: ActionRequest) -> ActionResult:
        if not svc.signer.verify(body.id, body.tool, body.arguments, body.signature):
            raise HTTPException(403, "This change was not proposed by the assistant in this session. "
                                     "Ask the assistant to propose it again.")
        if not svc.ledger.claim(body.id):
            raise HTTPException(409, "This change has already been applied.")
        succeeded = False
        try:
            try:
                toolset = await svc.toolset(svc.context(body.model))
            except Exception as error:  # noqa: BLE001
                logger.exception("could not load ea-mcp tools")
                raise HTTPException(502, f"ea-mcp is not reachable: {user_facing_error(error)}") from error
            error = validate_proposal(body.tool, body.arguments, write_schemas(toolset))
            if error:
                raise HTTPException(422, error)

            message = await toolset.write[body.tool].ainvoke(
                {"type": "tool_call", "id": uuid.uuid4().hex, "name": body.tool, "args": body.arguments})
            if not isinstance(message, ToolMessage):  # a tool_call input always yields one; guard the contract
                raise HTTPException(500, f"{body.tool} returned no result")
            text = message_text(message)
            succeeded = message.status != "error" and not failed_http_status(text)
            return ActionResult(ok=succeeded, result=text)
        finally:
            if not succeeded:
                svc.ledger.release(body.id)

    @app.get("/api/prompts")
    async def list_prompts(model: str | None = None) -> list[PromptInfo]:
        try:
            prompts = await svc.prompts.list(svc.context(model))
        except Exception as error:  # noqa: BLE001
            raise HTTPException(502, f"ea-mcp is not reachable: {user_facing_error(error)}") from error
        # The system prompt is the assistant's own instruction, not a starting point for the user.
        return [p for p in prompts if p.kind != "system"]

    @app.post("/api/prompts/{name}")
    async def render_prompt(name: str, body: PromptRequest) -> RenderedPrompt:
        try:
            return RenderedPrompt(text=await svc.prompts.render(svc.context(body.model), name, body.arguments))
        except Exception as error:  # noqa: BLE001 — unknown prompt or a missing argument: the user's to fix
            raise HTTPException(422, user_facing_error(error)) from error

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        settings = svc.settings
        report: dict[str, Any] = {"llmModel": settings.litellm_model, "eaModel": settings.ea_model,
                                  "eaMcpUrl": settings.ea_mcp_url}
        try:
            toolset = await svc.toolset(svc.context(None))
            report["eaMcp"] = {"reachable": True, "readTools": len(toolset.read), "writeTools": len(toolset.write)}
        except Exception as error:  # noqa: BLE001 — health reports, it does not fail
            report["eaMcp"] = {"reachable": False, "error": user_facing_error(error)}
        return report

    return app


def error_stream(message: str) -> StreamingResponse:
    async def events():
        yield sse("error", {"message": message})

    return StreamingResponse(events(), media_type="text/event-stream", headers=SSE_HEADERS)


def write_schemas(toolset: EaToolset) -> dict[str, dict]:
    """What a proposal may contain for each write tool: ea-mcp's input schema without the parameters
    the server fills itself (see proposable_schema)."""
    return {name: proposable_schema(tool.args_schema) for name, tool in toolset.write.items()
            if isinstance(tool.args_schema, dict)}


def failed_http_status(result: str) -> bool:
    """Whether ea-mcp reported a PCS failure inside a successful tool result.

    ea-mcp's OSLC write tools return the PCS answer as their result, including a 400 or 401, without
    marking the call as failed — a client reads that status from the body. Taken at face value,
    the first P1 run showed seven rejected elements as applied.
    """
    try:
        status = json.loads(result).get("status")
    except (ValueError, AttributeError):
        return False
    return isinstance(status, int) and status >= 400


def message_text(message: ToolMessage) -> str:
    return content_text(message.content)
