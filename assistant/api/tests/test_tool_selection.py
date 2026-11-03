"""Which ea-mcp tools the assistant uses: the knowledge base selects, ea-mcp's hint guards reading."""

from typing import Any

from langchain_core.tools import StructuredTool

from app.ea_tools import ToolSelection, select_tools


def tool(name: str, read_only: bool | None) -> StructuredTool:
    async def run() -> str:
        return ""
    metadata: dict[str, Any] | None = None if read_only is None else {"readOnlyHint": read_only}
    return StructuredTool.from_function(coroutine=run, name=name, description=name, metadata=metadata)


OFFERED = [tool("ea_status", True), tool("ea_rules_guidance", True), tool("ea_db_get_elements", True),
           tool("ea_create_element", False), tool("ea_update_resource", False), tool("ea_unmarked", None)]


def names(tools: list[StructuredTool]) -> list[str]:
    return [t.name for t in tools]


def test_a_selection_comes_from_the_system_prompts_meta():
    selection = ToolSelection.from_meta({"kind": "system", "tools": {"read": ["ea_status", "", 7], "uncut": ["x"]}})
    assert selection == ToolSelection(read=frozenset({"ea_status"}), uncut=frozenset({"x"}))
    assert ToolSelection.from_meta({"kind": "system"}) is None
    assert ToolSelection.from_meta(None) is None


def test_the_selection_decides_which_tools_the_agent_gets():
    selection = ToolSelection(read=frozenset({"ea_status", "ea_rules_guidance", "ea_not_offered"}),
                              write=frozenset({"ea_create_element"}))
    read, write = select_tools(OFFERED, selection)
    assert names(read) == ["ea_rules_guidance", "ea_status"]
    assert list(write) == ["ea_create_element"]


def test_a_tool_ea_mcp_does_not_mark_read_only_never_runs_without_a_card():
    # A knowledge-base edit that lists a writing tool as a read tool must not let the agent run it.
    selection = ToolSelection(read=frozenset({"ea_status", "ea_update_resource", "ea_unmarked"}))
    read, write = select_tools(OFFERED, selection)
    assert names(read) == ["ea_status"]
    assert write == {}


def test_without_a_selection_the_assistant_can_read_but_not_propose():
    read, write = select_tools(OFFERED, None)
    assert names(read) == ["ea_db_get_elements", "ea_rules_guidance", "ea_status"]
    assert write == {}


def test_the_connection_carries_ea_mcps_bearer_token_only_when_one_is_set() -> None:
    from app.config import Settings
    from app.ea_tools import EaContext, connection

    base = {"litellm_base_url": "http://llm.invalid/v1", "ea_mcp_url": "http://ea.invalid/mcp"}
    context = EaContext(model="M", token="{PCS}")
    open_headers = connection(Settings(**base), context)["headers"]
    assert "Authorization" not in open_headers and open_headers["X-EA-Token"] == "{PCS}"
    secured = connection(Settings(**base, ea_mcp_auth_token="a-long-enough-shared-secret"), context)["headers"]
    assert secured["Authorization"] == "Bearer a-long-enough-shared-secret"
    assert secured["X-EA-Model"] == "M"
