"""The chat model, through an OpenAI-compatible LiteLLM proxy."""

from typing import Any

import httpx
from langchain_openai import ChatOpenAI

from app.config import Settings


def build_chat_model(settings: Settings) -> ChatOpenAI:
    kwargs: dict[str, Any] = dict(
        model=settings.litellm_model,
        api_key=settings.litellm_api_key.get_secret_value() or "none",
        base_url=settings.litellm_base_url,
        timeout=settings.litellm_timeout_seconds,
        max_retries=2,
        streaming=True,
    )
    if settings.litellm_max_tokens:
        kwargs["max_tokens"] = settings.litellm_max_tokens
    # Reasoning models often reject a non-default temperature, so it is sent only when configured.
    if settings.litellm_temperature is not None:
        kwargs["temperature"] = settings.litellm_temperature
    if settings.litellm_disable_thinking:
        kwargs["extra_body"] = {"chat_template_kwargs": {"enable_thinking": False}}
    # Internal proxies often sit behind a self-signed certificate; httpx has no environment switch
    # for that, so unverified clients are injected only when explicitly configured.
    if not settings.litellm_verify_ssl:
        kwargs["http_client"] = httpx.Client(verify=False, timeout=settings.litellm_timeout_seconds)
        kwargs["http_async_client"] = httpx.AsyncClient(verify=False, timeout=settings.litellm_timeout_seconds)
    return ChatOpenAI(**kwargs)
