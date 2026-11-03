"""Configuration from the environment (or a .env file next to the service).

Flat variable names on purpose: the assistant is one small service, and every value has to be
settable from docker-compose without a nesting convention to remember.
"""

from functools import lru_cache

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # ── LLM, through an OpenAI-compatible LiteLLM proxy ──────────────────────
    litellm_base_url: str = Field(description="LiteLLM proxy base URL, e.g. https://litellm.example.com/v1")
    litellm_api_key: SecretStr = SecretStr("")
    litellm_model: str = Field("gpt-4o-mini", description="Model name as the proxy knows it")
    litellm_verify_ssl: bool = True
    # Reasoning models (qwen *-think and similar) stream <think> traces; the proxy can be asked not
    # to produce them at all. The stream strips them either way.
    litellm_disable_thinking: bool = False
    litellm_timeout_seconds: float = 120.0
    # The most one model call may write. The read timeout never ends a call that keeps streaming:
    # in a P1 run the model repeated one sentence for 15 minutes. A large answer with two dozen
    # cards stays well under it.
    litellm_max_tokens: int | None = 16_000
    litellm_temperature: float | None = None

    # ── ea-mcp ───────────────────────────────────────────────────────────────
    ea_mcp_url: str = "http://ea-mcp:3003/mcp"
    # ea-mcp's EA_MCP_AUTH_TOKEN, sent as a bearer token. Unset: ea-mcp checks none.
    ea_mcp_auth_token: SecretStr | None = None
    # The PCS model a conversation works on when the UI does not choose one.
    ea_model: str | None = None
    # A PCS OSLC token to act as a specific user. Unset: ea-mcp's own service account.
    ea_token: SecretStr | None = None
    ea_timeout_seconds: float = 60.0

    # ── Assistant ────────────────────────────────────────────────────────────
    # Signs every proposed change, so /api/actions only runs what the assistant proposed. Unset: a
    # random key per process — approvals then do not survive a restart, which is the safe default.
    approval_secret: SecretStr | None = None
    # Model calls one answer may make; the last of them gets no tools and says where the answer
    # stands, so the user can ask it to continue. Reviewing a design renders and analyses each
    # diagram: at 12 calls three P1 runs stopped mid-review, and at 20 (a recursion limit of 40) two
    # more stopped in the diagram phase. 30 fits a phase of several diagrams; a runaway loop still
    # ends within a few minutes.
    max_model_calls: int = 30
    # Several ea-mcp tools return the raw OSLC document alongside their summary; one search over a
    # large model filled a 262k-token context by itself. Results are cut to this for the model.
    tool_result_max_chars: int = 12_000


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]  # required fields come from the environment
