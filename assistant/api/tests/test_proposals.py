import pytest

from app.proposals import (
    ApprovalLedger, ApprovalSigner, describe_write_tools, proposable_schema, terminal_tools, validate_proposal,
)
from tests.conftest import CREATE_PACKAGE_SCHEMA

SCHEMAS = {"ea_create_package": CREATE_PACKAGE_SCHEMA}
GOOD = {"name": "Sales", "parentResourceIdentifier": "pk_{00000000-0000-0000-0000-000000000001}"}


class TestValidateProposal:
    def test_accepts_arguments_that_match_the_tools_schema(self):
        assert validate_proposal("ea_create_package", GOOD, SCHEMAS) is None

    def test_refuses_a_tool_that_is_not_offered_and_names_the_ones_that_are(self):
        error = validate_proposal("ea_delete_resource", {}, SCHEMAS)
        assert error and "ea_delete_resource" in error and "ea_create_package" in error

    def test_refuses_arguments_that_are_not_an_object(self):
        assert validate_proposal("ea_create_package", ["Sales"], SCHEMAS) == "arguments must be a JSON object."

    @pytest.mark.parametrize("arguments, where", [
        ({"name": "Sales"}, "(top level)"),
        ({**GOOD, "parentResourceIdentifier": "el_{00000000-0000-0000-0000-000000000001}"}, "parentResourceIdentifier"),
        ({**GOOD, "colour": "red"}, "(top level)"),
    ])
    def test_says_where_the_arguments_are_wrong(self, arguments, where):
        error = validate_proposal("ea_create_package", arguments, SCHEMAS)
        assert error and f"at {where}" in error


class TestPlaceholderIdentifiers:
    schemas = {"t": {"type": "object", "properties": {"source": {"type": "string"},
                                                      "items": {"type": "array", "items": {"type": "object"}}}}}

    def test_a_made_up_identifier_is_refused_wherever_it_is(self):
        error = validate_proposal("t", {"source": "el_{ROOMMGMT_SVC}",
                                        "items": [{"elementGuid": "el_{ROOM}"}, {"elementGuid": "el_{ROOM}"}]},
                                  self.schemas)
        assert error and error.startswith("el_{ROOMMGMT_SVC}, el_{ROOM} is not an identifier")

    @pytest.mark.parametrize("value", [
        "el_{B1751297-9C35-4081-A506-D50F2D605181}", "mr_{0d1e2f30-4a5b-4c6d-8e7f-90a1b2c3d4e5}",
        "Uses el_{X} in a sentence", "http://host/EA/oslc/am/resource/el_{X}/",
    ])
    def test_real_identifiers_and_other_text_pass(self, value):
        assert validate_proposal("t", {"source": value}, self.schemas) is None

    def test_a_name_where_an_identifier_belongs_is_refused(self):
        schemas = {"t": {"type": "object", "properties": {
            "elementResourceIdentifier": {"type": "string"}, "name": {"type": "string"},
            "items": {"type": "array", "items": {"type": "object"}}}}}
        error = validate_proposal("t", {"elementResourceIdentifier": "MESTNOST", "name": "nazov",
                                        "items": [{"elementGuid": "Room"}]}, schemas)
        assert error and error.startswith("MESTNOST, Room is not an identifier")
        resource_url = "https://host/EA/oslc/am/resource/el_{B1751297-9C35-4081-A506-D50F2D605181}/"
        assert validate_proposal("t", {"elementResourceIdentifier": resource_url}, schemas) is None


class TestProposableSchema:
    schema = {"type": "object", "properties": {"name": {"type": "string"}, "userIdentifier": {"type": "string"},
                                               "database": {"type": "string"}},
              "required": ["name", "userIdentifier"]}

    def test_server_only_parameters_are_not_offered_to_the_model(self):
        proposable = proposable_schema(self.schema)
        assert list(proposable["properties"]) == ["name"]
        assert proposable["required"] == ["name"]
        assert describe_write_tools({"t": proposable}) == "- t(name)"

    def test_a_proposal_that_sends_one_anyway_is_refused(self):
        error = validate_proposal("t", {"name": "x", "userIdentifier": "{FAKE}"}, {"t": proposable_schema(self.schema)})
        assert error and "userIdentifier" in error


class TestApprovalSigner:
    signer = ApprovalSigner(b"0123456789abcdef0123")

    def test_a_signature_verifies_regardless_of_key_order(self):
        signature = self.signer.sign("p1", "ea_create_package", {"a": 1, "b": 2})
        assert self.signer.verify("p1", "ea_create_package", {"b": 2, "a": 1}, signature)

    @pytest.mark.parametrize("proposal_id, tool, arguments", [
        ("p2", "ea_create_package", GOOD),
        ("p1", "ea_create_element", GOOD),
        ("p1", "ea_create_package", {**GOOD, "name": "Other"}),
    ])
    def test_any_change_to_id_tool_or_arguments_breaks_the_signature(self, proposal_id, tool, arguments):
        signature = self.signer.sign("p1", "ea_create_package", GOOD)
        assert not self.signer.verify(proposal_id, tool, arguments, signature)

    def test_a_different_key_does_not_verify(self):
        signature = ApprovalSigner(b"another-key-of-16b").sign("p1", "ea_create_package", GOOD)
        assert not self.signer.verify("p1", "ea_create_package", GOOD, signature)

    def test_refuses_a_short_secret(self):
        with pytest.raises(ValueError):
            ApprovalSigner(b"short")


class TestApprovalLedger:
    def test_an_id_is_claimed_once(self):
        ledger = ApprovalLedger()
        assert ledger.claim("p1") and not ledger.claim("p1")

    def test_a_released_id_can_be_claimed_again(self):
        ledger = ApprovalLedger()
        ledger.claim("p1")
        ledger.release("p1")
        assert ledger.claim("p1")

    def test_stays_bounded_by_forgetting_the_oldest(self):
        ledger = ApprovalLedger(capacity=2)
        for proposal_id in ("p1", "p2", "p3"):
            ledger.claim(proposal_id)
        assert ledger.claim("p1") and not ledger.claim("p3")


def test_write_tools_are_described_with_optional_parameters_marked():
    schemas = {"t": {"properties": {"a": {}, "b": {}}, "required": ["a"]}}
    assert describe_write_tools(schemas) == "- t(a, b?)"


async def test_propose_change_tells_the_model_why_a_proposal_was_refused():
    propose, _ = terminal_tools(SCHEMAS)
    refused = await propose.ainvoke({"tool": "ea_create_package", "arguments": {"name": "x"}, "summary": "s"})
    accepted = await propose.ainvoke({"tool": "ea_create_package", "arguments": GOOD, "summary": "s"})
    assert refused.startswith("Not proposed:")
    assert "approval card" in accepted


async def test_what_ea_mcp_would_refuse_is_refused_when_proposed():
    asked = []

    async def check(tool, arguments):
        asked.append(tool)
        return ["\"ArchiMate3::ArchiMate_Goal\" is created on elementType Class, not Interface."]

    propose, _ = terminal_tools(SCHEMAS, check)
    refused = await propose.ainvoke({"tool": "ea_create_package", "arguments": GOOD, "summary": "s"})
    assert refused == "Not proposed: \"ArchiMate3::ArchiMate_Goal\" is created on elementType Class, not Interface."
    malformed = await propose.ainvoke({"tool": "ea_create_package", "arguments": {"name": "x"}, "summary": "s"})
    assert malformed.startswith("Not proposed: arguments") and asked == ["ea_create_package"]


async def test_one_answer_creates_a_thing_once_however_it_is_worded():
    schemas = {"ea_create_package": {**CREATE_PACKAGE_SCHEMA, "properties": {
        **CREATE_PACKAGE_SCHEMA["properties"], "description": {"type": "string"}}}}
    propose, _ = terminal_tools(schemas)

    async def card(**arguments):
        return await propose.ainvoke({"tool": "ea_create_package", "arguments": {**GOOD, **arguments}, "summary": "s"})

    assert "approval card" in await card(description="First wording.")
    assert (await card(description="Second wording.")).startswith("Not proposed: a card in this answer already")
    assert "approval card" in await card(name="Other")
    fresh, _ = terminal_tools(schemas)
    assert "approval card" in await fresh.ainvoke({"tool": "ea_create_package", "arguments": GOOD, "summary": "s"})


async def test_one_answer_proposes_any_other_change_once():
    # A live run proposed the same two renames 34 times in one answer.
    schema = {"type": "object", "properties": {"updatePath": {"type": "string"}, "body": {"type": "string"}},
              "required": ["updatePath", "body"]}
    propose, _ = terminal_tools({"ea_update_resource": schema})
    rename = {"updatePath": "dg_{00000000-0000-0000-0000-000000000002}", "body": "<title>A2 (old)</title>"}

    async def card(arguments):
        return await propose.ainvoke({"tool": "ea_update_resource", "arguments": arguments, "summary": "s"})

    assert "approval card" in await card(rename)
    assert (await card(dict(rename))).startswith("Not proposed: a card in this answer already makes this change")
    assert "approval card" in await card({**rename, "body": "<title>A2 (new)</title>"})
