"""translate_events: LangGraph's event stream in, the SSE the user sees out."""

from types import SimpleNamespace

from app.chat import translate_events
from app.ea_tools import DiagramImage, ImageSink
from app.proposals import PROPOSED, ApprovalSigner
from app.stream import StreamCleaner, ThinkStripper
from tests.conftest import sse_events

SIGNER = ApprovalSigner(b"0123456789abcdef0123")
GOOD = {"name": "Sales", "parentResourceIdentifier": "pk_{00000000-0000-0000-0000-000000000001}"}


def token(text):
    return {"event": "on_chat_model_stream", "data": {"chunk": SimpleNamespace(content=text)}}


def start(name, args=None, run_id="run-1"):
    return {"event": "on_tool_start", "name": name, "run_id": run_id, "data": {"input": args or {}}}


def end(name, output=None, run_id="run-1"):
    return {"event": "on_tool_end", "name": name, "run_id": run_id, "data": {"output": output}}


def proposal(args, answer=PROPOSED, run_id="run-1"):
    """A propose_change call and what the tool answered, as LangGraph reports them."""
    return [start("propose_change", args, run_id), end("propose_change", SimpleNamespace(content=answer), run_id)]


async def run(events, sink=None):
    async def stream():
        for event in events:
            if isinstance(event, Exception):
                raise event
            yield event

    out = [frame async for frame in translate_events(stream(), images=sink or ImageSink(), signer=SIGNER)]
    return list(sse_events("".join(out)))


async def test_streams_the_answer_without_reasoning_traces():
    events = await run([token("<thi"), token("nk>plan</think>The ans"), token("wer.")])
    assert "".join(d["text"] for e, d in events if e == "token") == "The answer."
    assert events[-1] == ("done", {})


async def test_a_model_that_does_not_stream_still_answers():
    ended = {"event": "on_chat_model_end", "run_id": "r1",
             "data": {"output": SimpleNamespace(content="<think>x</think>Whole answer.")}}
    events = await run([ended])
    assert "".join(d["text"] for e, d in events if e == "token") == "Whole answer."


async def test_a_streamed_answer_is_not_repeated_when_its_call_ends():
    streamed = {**token("Streamed."), "run_id": "r1"}
    ended = {"event": "on_chat_model_end", "run_id": "r1", "data": {"output": SimpleNamespace(content="Streamed.")}}
    events = await run([streamed, ended])
    assert "".join(d["text"] for e, d in events if e == "token") == "Streamed."


async def test_a_read_clears_the_narration_before_it_and_is_announced():
    events = await run([token("Let me check… "), start("ea_list_packages"), end("ea_list_packages"), token("Done.")])
    names = [e for e, _ in events]
    assert names[names.index("reset"):names.index("reset") + 3] == ["reset", "tool_start", "tool_end"]


async def test_a_shown_proposal_becomes_a_signed_card():
    events = await run(proposal({"tool": "ea_create_package", "arguments": GOOD, "summary": "New package"}))
    card = next(d for e, d in events if e == "proposal")
    assert card["tool"] == "ea_create_package" and card["summary"] == "New package"
    assert SIGNER.verify(card["id"], card["tool"], card["arguments"], card["signature"])
    assert ("reset", {}) not in events, "the text before a card is the answer, not narration"


async def test_text_after_a_card_starts_a_new_paragraph():
    args = {"tool": "ea_create_package", "arguments": GOOD, "summary": "s"}
    events = await run([token("I propose:"), *proposal(args), token("Approve it to continue.")])
    assert "".join(d["text"] for e, d in events if e == "token") == "I propose:\n\nApprove it to continue."


async def test_a_card_as_the_first_thing_needs_no_paragraph_break():
    args = {"tool": "ea_create_package", "arguments": GOOD, "summary": "s"}
    events = await run([*proposal(args), token("Approve it.")])
    assert "".join(d["text"] for e, d in events if e == "token") == "Approve it."


async def test_a_proposal_the_tool_refused_shows_no_card():
    # The tool's answer decides, not a check repeated here: only the tool knows, for one, that the
    # same answer already proposed this creation.
    args = {"tool": "ea_create_package", "arguments": GOOD, "summary": "s"}
    events = await run(proposal(args, answer="Not proposed: a card in this answer already makes this change."))
    assert not [e for e, _ in events if e == "proposal"]


async def test_a_tool_propose_change_calls_itself_is_not_shown():
    args = {"tool": "ea_create_package", "arguments": GOOD, "summary": "s"}
    check = {"run_id": "check", "parent_ids": ["root", "run-1"]}
    events = await run([token("Answer so far."), start("propose_change", args),
                        {**start("ea_check_write"), **check}, {**end("ea_check_write"), **check},
                        end("propose_change", PROPOSED)])
    names = [e for e, _ in events]
    assert "tool_start" not in names and "reset" not in names
    assert "proposal" in names


async def test_a_card_waits_for_the_tool_and_pairs_with_its_own_call():
    first = {"tool": "ea_create_package", "arguments": GOOD, "summary": "first"}
    second = {"tool": "ea_create_package", "arguments": {**GOOD, "name": "Other"}, "summary": "second"}
    events = await run([start("propose_change", first, "a"), start("propose_change", second, "b"),
                        end("propose_change", PROPOSED, "b"), end("propose_change", "Not proposed: no.", "a")])
    assert [d["summary"] for e, d in events if e == "proposal"] == ["second"]


async def test_two_proposals_get_different_ids():
    args = {"tool": "ea_create_package", "arguments": GOOD, "summary": "s"}
    events = await run([*proposal(args, run_id="a"), *proposal(args, run_id="b")])
    ids = [d["id"] for e, d in events if e == "proposal"]
    assert len(ids) == 2 and ids[0] != ids[1]


async def test_options_become_buttons_and_blank_options_are_dropped():
    events = await run([start("ask_options", {"question": "Which?", "options": ["A", " ", "B"]})])
    assert ("choices", {"question": "Which?", "options": ["A", "B"]}) in events


async def test_options_sent_as_a_string_make_no_buttons_and_repeats_make_one():
    events = await run([start("ask_options", {"question": "Which?", "options": '["Áno", "Nie"]'})])
    assert not [e for e, _ in events if e == "choices"]
    events = await run([start("ask_options", {"question": "Which?", "options": ["A", "B", "A"]})])
    assert ("choices", {"question": "Which?", "options": ["A", "B"]}) in events


async def test_a_picture_goes_out_after_the_tool_that_drew_it():
    sink = ImageSink()
    sink._images.append(DiagramImage("ea_db_render_diagram", "image/png", "AAAA", "dg_{00000000-0000-0000-0000-000000000001}"))
    events = await run([start("ea_db_render_diagram"), end("ea_db_render_diagram")], sink)
    names = [e for e, _ in events]
    assert names.index("image") == names.index("tool_end") + 1
    assert dict(events)["image"] == {"tool": "ea_db_render_diagram", "diagram": "dg_{00000000-0000-0000-0000-000000000001}",
                                     "mimeType": "image/png", "data": "AAAA"}


async def test_a_failure_mid_stream_is_an_error_event_not_a_broken_response():
    events = await run([token("Partial"), RuntimeError("boom")])
    assert events[-1] == ("error", {"message": "boom"})


async def test_an_overflowing_context_is_explained_without_the_proxys_payload():
    events = await run([RuntimeError("Error code: 400 - {'error': {'message': \"litellm.ContextWindowExceededError: "
                                     "This model's maximum context length is 262144 tokens\" ...}}")])
    assert events[-1][1]["message"].startswith("The conversation no longer fits")


async def test_a_long_error_is_cut_to_something_readable():
    events = await run([RuntimeError("x" * 5000)])
    assert len(events[-1][1]["message"]) == 400


async def test_an_unreachable_model_is_explained():
    class APIConnectionError(Exception):
        pass

    events = await run([APIConnectionError("Connection error.")])
    assert "LiteLLM proxy" in events[-1][1]["message"]


def test_think_stripper_holds_back_a_tag_split_across_chunks():
    stripper = ThinkStripper()
    out = stripper.feed("Hello <th") + stripper.feed("ink>secret</thi") + stripper.feed("nk> world") + stripper.flush()
    assert out == "Hello  world"


def test_stream_cleaner_caps_blank_lines_and_trims_the_ends():
    cleaner = StreamCleaner()
    assert cleaner.feed("\n\n  First\n\n\n\nSecond  \n\n") + cleaner.flush() == "First\n\nSecond"
