"""Changes the assistant may propose, and the approvals that let them run.

The agent has no write tool. It calls ``propose_change`` with the ea-mcp write tool it wants and the
arguments; the stream turns that into an approval card, and only the user's Approve executes it.

Two checks stand between a proposal and the repository:

- **Allowed and well-formed.** The tool must be one of the write tools on offer, the arguments
  must validate against that tool's own input schema as ea-mcp publishes it, and every identifier
  in them must be a real one. A malformed proposal is refused back to the model, which can correct
  it in the same turn.
- **Signed, and used once.** Each card carries an id and an HMAC of (id, tool, arguments).
  /api/actions runs a change only with a valid signature, so the endpoint executes what the
  assistant proposed and the user saw, not anything a client chooses to send. And only once, so a
  double click or a replayed request cannot create the same package twice.
"""

import hashlib
import hmac
import json
import re
import secrets
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any

from jsonschema import ValidationError
from jsonschema.validators import validator_for
from langchain_core.tools import StructuredTool

from app.config import Settings

PROPOSE_CHANGE = "propose_change"
ASK_OPTIONS = "ask_options"
# Tools whose call is the answer itself (a card, buttons), not a read whose result the model uses.
TERMINAL_TOOLS: frozenset[str] = frozenset({PROPOSE_CHANGE, ASK_OPTIONS})


@dataclass(frozen=True)
class Proposal:
    tool: str
    arguments: dict[str, Any]
    summary: str


# Parameters ea-mcp fills from the request context, never from the model: credentials, the database,
# and OSLC endpoint paths. In a live run the model filled userIdentifier with an invented token and
# twelve approved changes failed with 401. They are taken out of what the model sees, and a proposal
# that sends one anyway is refused.
SERVER_ONLY_PARAMETERS: frozenset[str] = frozenset({
    "userIdentifier", "password", "database", "creationFactoryPath", "queryCapabilityPath",
})


def proposable_schema(schema: dict) -> dict:
    """A write tool's input schema as the model may fill it: no server-only parameters, nothing extra."""
    properties = {k: v for k, v in (schema.get("properties") or {}).items() if k not in SERVER_ONLY_PARAMETERS}
    return {
        **schema,
        "properties": properties,
        "required": [r for r in schema.get("required") or [] if r in properties],
        "additionalProperties": False,
    }


# An EA identifier as ea-mcp writes it: a short kind prefix and a GUID in braces (el_{…}, pk_{…}).
IDENTIFIER = re.compile(r"[a-z]{2,4}_\{(?P<guid>[^{}]*)\}")
GUID = re.compile(r"[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}")


# ea-mcp's parameters that take an identifier: elementGuid, parentResourceIdentifier, …
IDENTIFIER_PARAMETER = re.compile(r".*(Guid|ResourceIdentifier)$")


def placeholder_identifiers(value: Any, parameter: str = "") -> list[str]:
    """Identifiers the model made up rather than read: el_{ROOMMGMT_SVC}, or a name such as
    "MESTNOST" where a parameter takes an identifier.

    A model proposing a connector or an attribute together with the elements it belongs to has no
    identifiers for them yet and makes some up; in live runs that was 34 cards and then 15, each
    failing only once approved. A parameter that takes an identifier may also take a resource URL.
    """
    if isinstance(value, str):
        text = value.strip()
        match = IDENTIFIER.fullmatch(text)
        if match:
            return [] if GUID.fullmatch(match["guid"]) else [value]
        takes_identifier = IDENTIFIER_PARAMETER.fullmatch(parameter) is not None
        return [value] if takes_identifier and text and not text.startswith(("http://", "https://")) else []
    if isinstance(value, Mapping):
        return [found for key, item in value.items() for found in placeholder_identifiers(item, str(key))]
    if isinstance(value, list):
        return [found for item in value for found in placeholder_identifiers(item, parameter)]
    return []


def validate_proposal(tool: str, arguments: Any, schemas: Mapping[str, dict]) -> str | None:
    """None when the proposal may be shown, otherwise the reason it may not — written for the model."""
    if tool not in schemas:
        return f"'{tool}' is not a change you can propose. Use one of: {', '.join(sorted(schemas))}."
    if not isinstance(arguments, dict):
        return "arguments must be a JSON object."
    schema = schemas[tool]
    try:
        validator_for(schema)(schema).validate(arguments)
    except ValidationError as error:
        where = "/".join(str(p) for p in error.absolute_path) or "(top level)"
        return f"arguments for {tool} are invalid at {where}: {error.message}"
    placeholders = placeholder_identifiers(arguments)
    if placeholders:
        return (f"{', '.join(dict.fromkeys(placeholders))} is not an identifier from the model. A change that "
                "refers to something not yet created waits until the card creating it has been applied; "
                "its identifier is in that card's result.")
    return None


def canonical(proposal_id: str, tool: str, arguments: Mapping[str, Any]) -> bytes:
    """One byte string per (id, tool, arguments), independent of key order."""
    return json.dumps({"id": proposal_id, "tool": tool, "arguments": arguments}, sort_keys=True,
                      separators=(",", ":"), ensure_ascii=False).encode()


def new_proposal_id() -> str:
    return secrets.token_hex(16)


class ApprovalSigner:
    def __init__(self, secret: bytes) -> None:
        if len(secret) < 16:
            raise ValueError("approval secret must be at least 16 bytes")
        self._secret = secret

    @classmethod
    def from_settings(cls, settings: Settings) -> "ApprovalSigner":
        configured = settings.approval_secret.get_secret_value().encode() if settings.approval_secret else b""
        return cls(configured or secrets.token_bytes(32))

    def sign(self, proposal_id: str, tool: str, arguments: Mapping[str, Any]) -> str:
        return hmac.new(self._secret, canonical(proposal_id, tool, arguments), hashlib.sha256).hexdigest()

    def verify(self, proposal_id: str, tool: str, arguments: Mapping[str, Any], signature: str) -> bool:
        return hmac.compare_digest(self.sign(proposal_id, tool, arguments), signature)


class ApprovalLedger:
    """Proposal ids already run, so each approval executes once.

    Held in memory, like the signing key when none is configured: per process and bounded. With
    several replicas, route a conversation to one of them (sticky sessions), or the guarantee holds
    per replica only.
    """

    def __init__(self, capacity: int = 10_000) -> None:
        self._capacity = capacity
        self._used: OrderedDict[str, None] = OrderedDict()

    def claim(self, proposal_id: str) -> bool:
        """True the first time an id is claimed, False after that (until it is released)."""
        if proposal_id in self._used:
            return False
        self._used[proposal_id] = None
        if len(self._used) > self._capacity:
            self._used.popitem(last=False)
        return True

    def release(self, proposal_id: str) -> None:
        """Give an id back after a failed run, so the user can retry the same card."""
        self._used.pop(proposal_id, None)


def describe_write_tools(schemas: Mapping[str, dict]) -> str:
    """One line per write tool with its parameters, for the propose_change description."""
    lines = []
    for name, schema in sorted(schemas.items()):
        properties = schema.get("properties") or {}
        required = set(schema.get("required") or [])
        params = ", ".join(f"{p}{'' if p in required else '?'}" for p in properties)
        lines.append(f"- {name}({params})")
    return "\n".join(lines)


# What propose_change answers when it shows a card; the stream makes a card of exactly this result.
PROPOSED = ("Shown to the user as an approval card. It runs only if they approve it. Do not "
            "propose the same change again and do not say it has been done.")

# ea-mcp's own checks of a write, run without writing: what it would refuse, empty when nothing.
WriteCheck = Callable[[str, dict[str, Any]], Awaitable[list[str]]]

# Free text a model rewords between two cards for the same thing.
WORDING_PARAMETERS: frozenset[str] = frozenset({"description", "notes"})


def change_key(tool: str, arguments: Mapping[str, Any]) -> str:
    """What a card changes: a creation regardless of its wording, any other change exactly as given."""
    if tool.startswith("ea_create_"):
        arguments = {k: v for k, v in arguments.items() if k not in WORDING_PARAMETERS}
    return json.dumps([tool, arguments], sort_keys=True, ensure_ascii=False)


def terminal_tools(schemas: Mapping[str, dict], check: WriteCheck | None = None) -> list[StructuredTool]:
    """The two tools whose call becomes UI: an approval card and a set of option buttons.

    A proposal becomes a card only if it would run: it fits the tool's schema, ea-mcp's own checks
    (`check`) find nothing — run only at execution, a refusal reached the model after the user had
    approved, and one answer repeated the same wrong base type in 36 cards — and the answer has not
    already offered the same change. Built per answer for that last one: in live runs one answer
    proposed the same diagram six times, the copies differing in description at most, and another
    the same two renames 34 times.
    """
    changes: set[str] = set()

    async def propose_change(tool: str, arguments: dict[str, Any], summary: str) -> str:
        error = validate_proposal(tool, arguments, schemas)
        if error:
            return f"Not proposed: {error}"
        problems = await check(tool, arguments) if check else []
        if problems:
            return f"Not proposed: {' '.join(problems)}"
        key = change_key(tool, arguments)
        if key in changes:
            return "Not proposed: a card in this answer already makes this change. Do not propose it again."
        changes.add(key)
        return PROPOSED

    async def ask_options(question: str, options: list[str]) -> str:
        return "Shown to the user as buttons. Their choice arrives as the next message."

    return [
        StructuredTool.from_function(
            coroutine=propose_change,
            name=PROPOSE_CHANGE,
            description=(
                "Propose ONE change to the Enterprise Architect model. It is shown to the user as an "
                "approval card and runs only if they approve; you cannot change the model any other "
                "way. `tool` is one of the write tools below, `arguments` follow that tool's "
                "parameters (? = optional), `summary` says in one sentence what the change does and "
                "why. Call it once per change; several calls produce several cards.\n"
                + describe_write_tools(schemas)
            ),
        ),
        StructuredTool.from_function(
            coroutine=ask_options,
            name=ASK_OPTIONS,
            description=("Ask the user to choose between 2-5 short options, shown as buttons. Use it "
                         "instead of listing alternatives in prose."),
        ),
    ]
