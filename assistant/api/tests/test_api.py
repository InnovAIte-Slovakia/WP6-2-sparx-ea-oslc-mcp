"""The HTTP surface with a scripted model and a fake ea-mcp: a whole turn, then its approval."""

from fastapi.testclient import TestClient

from app.agent import STEPS_USED_UP
from app.ea_tools import IMAGE_NOTE, ImageSink
from app.main import create_app
from tests.conftest import sse_events, tool_call

GOOD = {"name": "Sales", "parentResourceIdentifier": "pk_{00000000-0000-0000-0000-000000000001}"}
DIAGRAM = "dg_{00000000-0000-0000-0000-000000000001}"


def chat(client, message="Hi", **extra):
    response = client.post("/api/chat", json={"message": message, **extra})
    assert response.status_code == 200
    assert response.headers["x-accel-buffering"] == "no"
    return list(sse_events(response.text))


def test_a_turn_that_reads_shows_the_picture_and_proposes_a_change(make_services, fake_ea):
    from langchain_core.messages import AIMessage
    client = TestClient(create_app(make_services([
        tool_call("ea_db_render_diagram", {"diagramGuid": DIAGRAM}),
        tool_call("propose_change", {"tool": "ea_create_package", "arguments": GOOD, "summary": "Add Sales"}, "c2"),
        AIMessage(content="Approve the card to add the package."),
    ])))

    events = chat(client, focus={"kind": "diagram", "id": DIAGRAM})
    names = [e for e, _ in events]
    assert names[:3] == ["reset", "tool_start", "tool_end"]
    assert dict(events)["image"]["diagram"] == DIAGRAM
    card = dict(events)["proposal"]
    assert card["arguments"] == GOOD
    assert "".join(d["text"] for e, d in events if e == "token") == "Approve the card to add the package."
    assert names[-1] == "done"
    assert fake_ea.written == [], "a proposal changes nothing by itself"

    approval = {k: card[k] for k in ("id", "tool", "arguments", "signature")}
    first = client.post("/api/actions", json=approval)
    assert first.status_code == 200 and first.json()["ok"] is True
    assert fake_ea.written == [GOOD]

    replay = client.post("/api/actions", json=approval)
    assert replay.status_code == 409
    assert fake_ea.written == [GOOD], "a replayed approval runs nothing"


def test_an_answer_that_uses_its_steps_ends_in_words_not_an_error(make_services, fake_ea, settings):
    # A model that would go on reading for ever: every call is another tool call.
    settings.max_model_calls = 3
    services = make_services([tool_call("ea_db_render_diagram", {"diagramGuid": DIAGRAM}, f"c{i}") for i in range(10)])
    client = TestClient(create_app(services))

    events = chat(client)
    names = [e for e, _ in events]
    assert "error" not in names and names[-1] == "done"
    model = make_services.model
    assert len(model.seen) == 3, "the third call is the last"
    assert model.seen[-1][-1].content == STEPS_USED_UP
    assert model.tool_choices[-1] == "none"
    assert all(STEPS_USED_UP not in str(m.content) for m in model.seen[1])


def test_an_approval_that_was_not_proposed_is_refused(make_services, fake_ea):
    client = TestClient(create_app(make_services()))
    response = client.post("/api/actions", json={"id": "x", "tool": "ea_create_package", "arguments": GOOD,
                                                "signature": "0" * 64})
    assert response.status_code == 403
    assert fake_ea.written == []


def test_a_failed_change_can_be_retried(make_services, fake_ea):
    services = make_services()
    client = TestClient(create_app(services))
    approval = {"id": "p1", "tool": "ea_create_package", "arguments": GOOD}
    approval["signature"] = services.signer.sign("p1", "ea_create_package", GOOD)

    fake_ea.fail_writes = True
    failed = client.post("/api/actions", json=approval)
    assert failed.status_code == 200 and failed.json() == {"ok": False, "result": "PCS answered 400"}

    fake_ea.fail_writes = False
    assert client.post("/api/actions", json=approval).json()["ok"] is True


def test_a_pcs_rejection_inside_a_successful_tool_result_is_a_failure(make_services, fake_ea):
    services = make_services()
    client = TestClient(create_app(services))
    approval = {"id": "p1", "tool": "ea_create_package", "arguments": GOOD}
    approval["signature"] = services.signer.sign("p1", "ea_create_package", GOOD)

    fake_ea.pcs_status = 400
    rejected = client.post("/api/actions", json=approval).json()
    assert rejected["ok"] is False and '"status": 400' in rejected["result"]

    fake_ea.pcs_status = 201
    assert client.post("/api/actions", json=approval).json()["ok"] is True, "a rejected change can be retried"


def test_an_unreachable_ea_mcp_ends_the_turn_with_an_explanation(make_services, fake_ea):
    fake_ea.reachable = False
    events = chat(TestClient(create_app(make_services())))
    assert events == [("error", {"message": "ea-mcp is not reachable at http://ea.invalid/mcp: connection refused"})]


def test_the_prompt_list_leaves_out_the_system_prompt(make_services):
    client = TestClient(create_app(make_services()))
    assert [p["name"] for p in client.get("/api/prompts").json()] == ["review_diagram"]


def test_a_prompt_is_rendered_and_a_missing_argument_is_the_callers_to_fix(make_services):
    client = TestClient(create_app(make_services()))
    ok = client.post("/api/prompts/review_diagram", json={"arguments": {"diagram": DIAGRAM}})
    assert ok.json() == {"text": f"Review diagram {DIAGRAM}."}
    assert client.post("/api/prompts/review_diagram", json={}).status_code == 422


def test_health_reports_ea_mcp_without_failing(make_services, fake_ea):
    client = TestClient(create_app(make_services()))
    assert client.get("/api/health").json()["eaMcp"] == {"reachable": True, "readTools": 1, "writeTools": 1}
    fake_ea.reachable = False
    assert client.get("/api/health").json()["eaMcp"]["reachable"] is False


def test_card_results_and_the_next_message_reach_the_model_as_one_user_turn():
    from app.agent import HistoryMessage, build_messages

    messages = build_messages("System.", "Continue.", [
        HistoryMessage(role="user", content="Design it."),
        HistoryMessage(role="assistant", content="Proposed two packages."),
        HistoryMessage(role="user", content="[Card results, reported by the application]\n- APPLIED …"),
    ])
    assert [m.type for m in messages] == ["system", "human", "ai", "human"]
    assert messages[-1].content == "[Card results, reported by the application]\n- APPLIED …\n\nContinue."


def test_an_answers_cards_reach_the_model_as_the_calls_that_made_them():
    from app.agent import HistoryCard, HistoryMessage, build_messages
    from app.proposals import ASK_OPTIONS, PROPOSE_CHANGE

    proposal = {"tool": "ea_create_package", "arguments": GOOD, "summary": "Creates Sales."}
    messages = build_messages("System.", "Continue.", [
        HistoryMessage(role="assistant", content="Two cards.", cards=[
            HistoryCard(call=PROPOSE_CHANGE, arguments=proposal, outcome="APPLIED. Result: pk_{00000000-0000-0000-0000-000000000002}"),
            HistoryCard(call=ASK_OPTIONS, arguments={"question": "Next?", "options": ["A", "B"]},
                        outcome="Shown as buttons; none picked."),
        ]),
    ])
    assert [m.type for m in messages] == ["system", "ai", "tool", "tool", "human"]
    answer = messages[1]
    assert answer.content == "Two cards."
    assert [(c["name"], c["args"]) for c in answer.tool_calls] == [
        (PROPOSE_CHANGE, proposal), (ASK_OPTIONS, {"question": "Next?", "options": ["A", "B"]})]
    assert [m.tool_call_id for m in messages[2:4]] == [c["id"] for c in answer.tool_calls]
    assert messages[2].content == "APPLIED. Result: pk_{00000000-0000-0000-0000-000000000002}"


def test_only_an_answer_carries_cards(make_services):
    client = TestClient(create_app(make_services()))
    card = {"call": "propose_change", "arguments": {}, "outcome": "APPLIED."}
    response = client.post("/api/chat", json={"message": "Hi", "history": [
        {"role": "user", "content": "Do it.", "cards": [card]}]})
    assert response.status_code == 422


def test_focus_must_be_a_real_identifier(make_services):
    client = TestClient(create_app(make_services()))
    response = client.post("/api/chat", json={"message": "Hi", "focus": {"kind": "diagram", "id": "drop table"}})
    assert response.status_code == 422


async def test_ea_mcps_write_check_is_read_and_a_failing_one_blocks_nothing():
    from langchain_core.tools import StructuredTool

    from app.ea_tools import EaToolset

    async def answering(tool: str, arguments: dict) -> str:
        return '{"tool": "ea_create_element", "checked": true, "problems": ["wrong base type"]}'

    async def broken(tool: str, arguments: dict) -> str:
        raise ConnectionError("ea-mcp went away")

    def toolset(check):
        return EaToolset(read=[], write={}, check=StructuredTool.from_function(
            coroutine=check, name="ea_check_write", description="check"))

    assert await toolset(answering).write_problems("ea_create_element", {}) == ["wrong base type"]
    assert await toolset(broken).write_problems("ea_create_element", {}) == []
    assert await EaToolset(read=[], write={}).write_problems("ea_create_element", {}) == []


async def test_the_methodology_guidance_is_never_cut():
    from mcp.types import CallToolResult, TextContent

    from app.ea_tools import ResultLimiter
    from langchain_mcp_adapters.interceptors import MCPToolCallRequest

    async def handler(_):
        return CallToolResult(content=[TextContent(type="text", text="x" * 500)])

    limiter = ResultLimiter(100, frozenset({"ea_rules_guidance"}))
    guidance = await limiter(MCPToolCallRequest(name="ea_rules_guidance", args={}, server_name="ea-mcp"), handler)
    other = await limiter(MCPToolCallRequest(name="ea_search_items", args={}, server_name="ea-mcp"), handler)
    assert len(guidance.content[0].text) == 500
    assert len(other.content[0].text) == 100 and "Result cut" in other.content[-1].text


async def test_a_long_tool_result_is_cut_and_the_model_is_told():
    from mcp.types import CallToolResult, TextContent

    from app.ea_tools import ResultLimiter
    from langchain_mcp_adapters.interceptors import MCPToolCallRequest

    request = MCPToolCallRequest(name="ea_search_items", args={}, server_name="ea-mcp")

    async def handler(_):
        return CallToolResult(content=[TextContent(type="text", text="a" * 30),
                                       TextContent(type="text", text="b" * 30)])

    result = await ResultLimiter(40)(request, handler)
    texts = [c.text for c in result.content]
    assert texts[:2] == ["a" * 30, "b" * 10]
    assert texts[2].startswith("[Result cut: 20 more characters")

    async def small(_):
        return CallToolResult(content=[TextContent(type="text", text="short")])

    assert [c.text for c in (await ResultLimiter(40)(request, small)).content] == ["short"]


async def test_the_image_sink_replaces_pictures_with_a_note_for_the_model():
    from mcp.types import CallToolResult, ImageContent, TextContent

    from langchain_mcp_adapters.interceptors import MCPToolCallRequest

    sink = ImageSink()
    request = MCPToolCallRequest(name="ea_db_render_diagram", args={"diagramGuid": DIAGRAM}, server_name="ea-mcp")

    async def handler(_):
        return CallToolResult(content=[TextContent(type="text", text="summary"),
                                       ImageContent(type="image", data="AAAA", mimeType="image/png")])

    result = await sink(request, handler)
    assert [c.text for c in result.content] == ["summary", IMAGE_NOTE]
    [image] = sink.drain()
    assert (image.diagram, image.data) == (DIAGRAM, "AAAA")
    assert sink.drain() == []


def test_a_turn_uses_the_tools_the_system_prompt_selects(make_services, fake_ea):
    chat(TestClient(create_app(make_services())))
    assert fake_ea.selection.read == frozenset({"ea_db_render_diagram"})
    assert fake_ea.selection.write == frozenset({"ea_create_package"})
