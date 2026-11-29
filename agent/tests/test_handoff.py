import re

from vela_agent.agent_config import AgentResources, conversation_config, workflow
from vela_agent.agent_tests import TOOL_CALL_TESTS, build_request, history_ending_with
from vela_agent.constants import CONTACT_CENTER_SIP_URI, IDENTITY_VERIFIED, SPECIALIST_DESK_NUMBER
from vela_agent.handoff import HANDOFF_CONDITION, TRANSFER_RULES, TRANSFER_TO_SPECIALIST
from vela_agent.prompts import BASE_PROMPT

RESOURCES = AgentResources(mcp_server_id="mcp_1", kb_folder_id="kb_folder_1", payment_status_tool_id="tool_status_1")
ON_REQUEST = next(test for test in TOOL_CALL_TESTS if test.key == "handoff_on_request")
WITHOUT_REQUEST = next(test for test in TOOL_CALL_TESTS if test.key == "no_handoff_without_request")


def _provider_config(provider: str) -> dict:
    configs = TRANSFER_RULES[0]["provider_configs"]
    return next(entry["config"] for entry in configs if entry["type"] == provider)


def test_transfer_should_use_per_provider_rules_instead_of_legacy_transfers() -> None:
    params = TRANSFER_TO_SPECIALIST["params"]

    assert params["system_tool_type"] == "transfer_to_number"
    assert params["transfers"] == []
    assert len(params["transfer_rules"]) == 1
    assert params["enable_client_message"] is True


def test_transfer_should_trigger_only_on_an_explicit_request_for_a_person() -> None:
    assert TRANSFER_RULES[0]["condition"] == HANDOFF_CONDITION
    assert "explicitly asks to speak with a person" in HANDOFF_CONDITION
    assert "is not a request for a person" in HANDOFF_CONDITION


def test_twilio_calls_should_warm_transfer_so_the_specialist_hears_a_briefing_first() -> None:
    twilio = _provider_config("twilio")

    assert twilio["type"] == "twilio_warm_conference_transfer"
    assert twilio["transfer_destination"] == {"type": "phone", "destination": SPECIALIST_DESK_NUMBER}


def test_sip_calls_should_refer_to_the_contact_center_with_the_account_id_for_the_screen_pop() -> None:
    sip = _provider_config("sip_trunk")

    assert sip["type"] == "sip_cold_refer_transfer"
    assert sip["transfer_destination"] == {"type": "sip_uri", "destination": CONTACT_CENTER_SIP_URI}
    assert {"type": "dynamic", "key": "X-Account-ID", "value": "account_id"} in sip["custom_sip_headers"]
    assert sip["uui"]["data"] == "account_id={{account_id}}"
    assert len(sip["uui"]["data"].encode()) < 256


def test_handoff_destinations_should_be_fictional() -> None:
    assert re.fullmatch(r"\+1\d{3}55501\d{2}", SPECIALIST_DESK_NUMBER)
    assert CONTACT_CENTER_SIP_URI.endswith(".example")


def test_every_workflow_step_should_be_able_to_hand_off() -> None:
    assert "transfer_to_number" in conversation_config(RESOURCES)["agent"]["prompt"]["built_in_tools"]
    for node in workflow(RESOURCES)["nodes"].values():
        tools = node.get("conversation_config", {}).get("agent", {}).get("prompt", {}).get("built_in_tools")
        if tools is not None:
            assert tools["transfer_to_number"] == TRANSFER_TO_SPECIALIST


def test_prompt_should_fall_back_to_a_callback_when_the_transfer_is_not_available() -> None:
    assert "## transfer_to_number" in BASE_PROMPT
    assert "If that tool is not available on this call, call escalate_to_specialist" in BASE_PROMPT
    assert "Never include the date of birth or ZIP code" in BASE_PROMPT


def test_handoff_tests_should_run_as_twilio_calls_and_check_the_call_and_its_absence() -> None:
    positive = build_request(ON_REQUEST, payment_status_tool_id="tool_status_1")
    negative = build_request(WITHOUT_REQUEST, payment_status_tool_id="tool_status_1")

    for request in (positive, negative):
        assert request["type"] == "tool"
        assert request["conversation_initiation_source"] == "twilio"
        assert request["tool_call_parameters"]["referenced_tool"] == {"id": "transfer_to_number", "type": "system"}
        assert request["dynamic_variables"][IDENTITY_VERIFIED] is True
    assert positive["tool_call_parameters"]["verify_absence"] is False
    assert negative["tool_call_parameters"]["verify_absence"] is True
    paths = [p["path"] for p in positive["tool_call_parameters"]["parameters"]]
    assert paths == ["transfer_number", "agent_message"]


def test_handoff_histories_should_end_with_the_customer_turn_under_test() -> None:
    history = history_ending_with(ON_REQUEST.history_fixture, ON_REQUEST.customer_says)

    assert history[-1]["role"] == "user"
    assert "real person" in history[-1]["message"]
    assert any(r["tool_name"].endswith("verify_identity") for turn in history for r in turn.get("tool_results", []))
