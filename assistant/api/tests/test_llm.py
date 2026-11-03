from app.config import Settings
from app.llm import build_chat_model


def settings(**overrides) -> Settings:
    return Settings(litellm_base_url="http://proxy.invalid/v1", **overrides)


def test_a_model_call_is_capped_so_a_repeating_model_ends():
    assert build_chat_model(settings()).max_tokens == 16_000
    assert build_chat_model(settings(litellm_max_tokens=4000)).max_tokens == 4000


def test_the_cap_can_be_left_to_the_proxy():
    assert build_chat_model(settings(litellm_max_tokens=None)).max_tokens is None
