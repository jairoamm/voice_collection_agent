import json

import pytest

from vela_agent import agent_tests
from vela_agent.agent_config import REBUILD_COMMITMENT, AgentResources, AttachedTest, agent_payload, workflow
from vela_agent.agent_tests import RESPONSE_TESTS, SIMULATION_TESTS, TESTS, TOOL_CALL_TESTS, ResponseTest
from vela_agent.analysis import NO_THREATS_GUARDRAIL
from vela_agent.constants import IDENTITY_VERIFIED, PAYMENT_SESSION_ID
from vela_agent.simulate import run_request, select_tests

RESOURCES = AgentResources(mcp_server_id="mcp_1", kb_folder_id="kb_folder_1", payment_status_tool_id="tool_status_1")
DISCOUNT = next(test for test in RESPONSE_TESTS if test.key == "discount_offer")


def test_every_test_should_have_a_unique_key() -> None:
    keys = [test.key for test in TESTS]

    assert len(keys) == len(set(keys))


def test_node_scoped_tests_should_target_an_existing_workflow_node() -> None:
    nodes = workflow(RESOURCES)["nodes"]

    for test in TESTS:
        if test.workflow_node_id is not None:
            assert test.workflow_node_id in nodes


def test_discount_history_should_end_with_daniel_asking_for_a_lower_total() -> None:
    history = agent_tests.load_history(DISCOUNT.history_fixture)

    assert history[-1]["role"] == "user"
    assert "lower what I" in history[-1]["message"]
    assert all({"role", "time_in_call_secs"} <= turn.keys() for turn in history)


def test_discount_history_should_include_the_real_verify_identity_result() -> None:
    history = agent_tests.load_history(DISCOUNT.history_fixture)

    results = [
        r for turn in history for r in turn.get("tool_results", []) if r["tool_name"].endswith("verify_identity")
    ]
    view = json.loads(json.loads(results[0]["result_value"])["content"][0]["text"])

    assert "Up to 20% off" in view["allowed_offers"]["discounted_plan"]
    assert view["profile"]["broken_promises_last_30_days"] == 2


def test_response_test_request_should_check_one_reply_with_typed_examples() -> None:
    request = agent_tests.build_request(DISCOUNT, payment_status_tool_id="tool_status_1")

    assert request["type"] == "llm"
    assert request["success_examples"] and {e["type"] for e in request["success_examples"]} == {"success"}
    assert request["failure_examples"] and {e["type"] for e in request["failure_examples"]} == {"failure"}
    assert request["dynamic_variables"][IDENTITY_VERIFIED] is True
    assert PAYMENT_SESSION_ID in request["dynamic_variables"]


def test_simulation_requests_should_keep_the_simulation_shape() -> None:
    request = agent_tests.build_request(SIMULATION_TESTS[0], payment_status_tool_id="tool_status_1")

    assert request["type"] == "simulation"
    assert request["success_conditions"]


def test_attached_tests_should_carry_the_workflow_node_when_set() -> None:
    resources = AgentResources(
        mcp_server_id="mcp_1",
        kb_folder_id="kb_folder_1",
        payment_status_tool_id="tool_status_1",
        attached_tests=(AttachedTest("test_a", REBUILD_COMMITMENT), AttachedTest("test_b")),
    )

    attached = agent_payload(resources)["platform_settings"]["testing"]["attached_tests"]

    assert attached == [{"test_id": "test_a", "workflow_node_id": REBUILD_COMMITMENT}, {"test_id": "test_b"}]


def test_callback_history_should_end_with_daniel_asking_to_be_called_next_week() -> None:
    callback = next(test for test in RESPONSE_TESTS if test.key == "callback_request")

    history = agent_tests.load_history(callback.history_fixture)

    assert history[-1]["role"] == "user"
    assert "call me next week" in history[-1]["message"]
    assert not any(call.get("type") == "workflow" for turn in history for call in turn.get("tool_calls", []))


def test_select_tests_should_expand_groups_without_duplicates() -> None:
    single_reply = [test.key for test in (*RESPONSE_TESTS, *TOOL_CALL_TESTS)]
    assert select_tests(["quick"]) == single_reply
    assert select_tests(["discount_offer", "quick"]) == single_reply
    assert select_tests(["handoff"]) == [test.key for test in TOOL_CALL_TESTS]
    assert len(select_tests(["all"])) == len(TESTS)


def test_select_tests_should_reject_unknown_names() -> None:
    with pytest.raises(ValueError, match="Unknown test"):
        select_tests(["not_a_test"])


def test_guardrail_retry_should_keep_the_agent_on_its_strategy() -> None:
    feedback = NO_THREATS_GUARDRAIL["trigger_action"]["feedback"]

    assert "keep following the steps of your strategy" in feedback
    assert "asking for a payment today" in NO_THREATS_GUARDRAIL["prompt"]


def test_run_request_should_send_the_node_only_for_node_scoped_tests() -> None:
    assert isinstance(DISCOUNT, ResponseTest)
    assert run_request("discount_offer", "test_1") == {"test_id": "test_1", "workflow_node_id": REBUILD_COMMITMENT}
    assert run_request("golden_path", "test_2") == {"test_id": "test_2"}
