"""The agent: a tool-calling loop over the curated ea-mcp read tools and the two terminal tools.

Stateless: the client sends the recent history with every turn, so the service keeps nothing
between requests and scales by adding replicas.
"""

from collections.abc import Awaitable, Callable
from typing import Any, Literal

from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware, ModelRequest
from langchain.agents.middleware.types import ModelResponse
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import BaseTool
from pydantic import BaseModel, Field, model_validator


class HistoryCard(BaseModel):
    """A card an earlier answer carried: the terminal tool call behind it, and what became of it."""

    call: Literal["propose_change", "ask_options"]
    arguments: dict[str, Any]
    outcome: str = Field(max_length=4000, description="Reported by the application, e.g. an applied change's result.")


class HistoryMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = ""
    cards: list[HistoryCard] = Field(default_factory=list)

    @model_validator(mode="after")
    def _only_answers_carry_cards(self) -> "HistoryMessage":
        if self.cards and self.role != "assistant":
            raise ValueError("only an assistant message carries cards")
        return self


class Focus(BaseModel):
    """What the user is looking at — questions without another subject are about it."""

    kind: Literal["package", "element", "diagram"]
    id: str = Field(pattern=r"^(pk|el|dg)_\{[0-9A-Fa-f-]{36}\}$")
    name: str | None = None


# What the application tells the model on the last call of an answer. What to do then is the
# system prompt's to say (knowledge base); this only states the fact.
STEPS_USED_UP = "[application] The steps for this answer are used up: no tool can be called in it any more."


def model_calls_in_answer(messages: list[BaseMessage]) -> int:
    """Model calls this answer has made so far: the AI messages after the user's last message."""
    last_user = max((i for i, m in enumerate(messages) if isinstance(m, HumanMessage)), default=-1)
    return sum(isinstance(m, AIMessage) for m in messages[last_user + 1:])


class StepBudget(AgentMiddleware):
    """Ends an answer with words instead of an error when it has used its model calls.

    Cut off by the graph's recursion limit, an answer died as "too many steps": the cards it had
    proposed stayed, but the user got no word of what was done or what was left, and two P1 runs
    stopped mid-phase that way. The last call this budget allows gets no tools and the notice above,
    so the model says where it stands and the user can ask it to continue.
    """

    def __init__(self, model_calls: int) -> None:
        super().__init__()
        self.model_calls = model_calls

    def _last_call(self, request: ModelRequest) -> bool:
        return model_calls_in_answer(request.messages) + 1 >= self.model_calls

    def _limit(self, request: ModelRequest) -> ModelRequest:
        return request.override(tool_choice="none", messages=[*request.messages, HumanMessage(STEPS_USED_UP)])

    @staticmethod
    def _words_only(response: ModelResponse) -> ModelResponse:
        # A model that calls a tool anyway would run one more round and hit the recursion limit.
        result = [AIMessage(m.content, id=m.id) if isinstance(m, AIMessage) and m.tool_calls else m
                  for m in response.result]
        return ModelResponse(result=result, structured_response=response.structured_response)

    def wrap_model_call(self, request: ModelRequest, handler: Callable[[ModelRequest], ModelResponse]) -> ModelResponse:
        if not self._last_call(request):
            return handler(request)
        return self._words_only(handler(self._limit(request)))

    async def awrap_model_call(self, request: ModelRequest,
                               handler: Callable[[ModelRequest], Awaitable[ModelResponse]]) -> ModelResponse:
        if not self._last_call(request):
            return await handler(request)
        return self._words_only(await handler(self._limit(request)))


def recursion_limit(model_calls: int) -> int:
    """The graph steps an answer of this many model calls needs: a call and a tool round each, and a margin.

    The graph's own limit stays as the backstop StepBudget should never reach.
    """
    return 2 * model_calls + 5


def build_agent(model: BaseChatModel, tools: list[BaseTool], model_calls: int):
    # The system prompt goes in as the single leading message from build_messages, NOT as
    # `system_prompt=` here: both together give the model two system messages, which some
    # proxy-hosted models reject ("System message must be at the beginning").
    return create_agent(model, tools, middleware=[StepBudget(model_calls)])


def build_messages(system_prompt: str, message: str, history: list[HistoryMessage],
                   focus: Focus | None = None, ea_model: str | None = None) -> list[BaseMessage]:
    system = system_prompt
    if ea_model:
        system += f"\n\nThe Enterprise Architect model in use is '{ea_model}'."
    if focus:
        label = f" ({focus.name})" if focus.name else ""
        system += (f"\n\nCURRENT FOCUS: the user is looking at {focus.kind} {focus.id}{label}. "
                   "Questions without another subject are about it.")
    messages: list[BaseMessage] = [SystemMessage(system)]
    for n, turn in enumerate([*history, HistoryMessage(role="user", content=message)]):
        if turn.cards:
            messages.extend(_answer_with_cards(turn, f"history-{n}"))
        elif turn.content:
            _append_text(messages, HumanMessage if turn.role == "user" else AIMessage, turn.content)
    return messages


def _answer_with_cards(turn: HistoryMessage, id_prefix: str) -> list[BaseMessage]:
    """An answer that carried cards, as the tool calls that made them, each answered by its outcome.

    Sent as text alone ("I proposed 14 cards"), such answers taught the model that writing the
    sentence is how a card is made: in a live run it went on writing them with no call behind,
    eight answers in nineteen. Shown as calls, the history makes the same point the tools do.
    """
    ids = [f"{id_prefix}-{i}" for i in range(len(turn.cards))]
    return [
        AIMessage(turn.content, tool_calls=[{"name": card.call, "args": card.arguments, "id": call_id}
                                            for card, call_id in zip(turn.cards, ids)]),
        *(ToolMessage(card.outcome, tool_call_id=call_id) for card, call_id in zip(turn.cards, ids)),
    ]


def _append_text(messages: list[BaseMessage], kind: type[HumanMessage] | type[AIMessage], content: str) -> None:
    # Consecutive texts of one role are joined: the application's card report arrives as a user
    # message right before the user's next one, and some chat templates require roles to alternate.
    # An answer with tool calls is never extended: its tool messages must follow it directly.
    last = messages[-1]
    if type(last) is kind and not getattr(last, "tool_calls", None):
        messages[-1] = kind(f"{last.content}\n\n{content}")
    else:
        messages.append(kind(content))
