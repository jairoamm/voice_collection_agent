import json
import re

from elevenlabs.agent_workflows import Workflow

from vela_agent.agent_config import (
    COMPLIANCE_HOLD,
    DISCLOSURE,
    HARDSHIP_SUPPORT,
    QUICK_SETTLEMENT,
    REBUILD_COMMITMENT,
    START,
    STRATEGY_NODES,
    VERIFICATION,
    AgentResources,
    agent_payload,
    conversation_config,
    workflow,
)
from vela_agent.analysis import DATA_COLLECTION, platform_settings
from vela_agent.constants import (
    AGENCY_LEGAL_NAME,
    CALL_VARIABLES,
    COLLECTION_ON_HOLD,
    DYNAMIC_VARIABLE_PLACEHOLDERS,
    FIRST_MESSAGE,
    IDENTITY_VERIFIED,
    MINI_MIRANDA,
    PAYMENT_SESSION_ID,
)
from vela_agent.mcp_server import MCP_REQUEST_META, MCP_TOOL_OVERRIDES, mcp_server_create_config
from vela_agent.prompts import BASE_PROMPT, REBUILD_COMMITMENT_PROMPT, VERIFICATION_PROMPT
from vela_agent.tools import PAYMENT_STATUS_TOOL, payment_status_tool

RESOURCES = AgentResources(mcp_server_id="mcp_1", kb_folder_id="kb_folder_1", payment_status_tool_id="tool_status_1")
PLACEHOLDER = re.compile(r"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}")


def _dynamic_variable_refs(value: object) -> set[str]:
    """Every dynamic variable a payload references, through {{placeholders}} or variable fields."""
    found: set[str] = set()
    if isinstance(value, dict):
        for key, item in value.items():
            if key in ("dynamic_variable", "variable_name") and isinstance(item, str) and item:
                found.add(item)
            elif key == "type" and item == "dynamic_variable" and isinstance(value.get("name"), str):
                found.add(value["name"])
            else:
                found |= _dynamic_variable_refs(item)
    elif isinstance(value, list):
        for item in value:
            found |= _dynamic_variable_refs(item)
    elif isinstance(value, str):
        found |= set(PLACEHOLDER.findall(value))
    return found


def _edges_from(node: str) -> list[dict]:
    wf = workflow(RESOURCES)
    return [wf["edges"][edge_id] for edge_id in wf["nodes"][node]["edge_order"]]


def test_workflow_should_pass_the_sdk_graph_validation_with_every_node_reachable() -> None:
    warnings: list[str] = []

    Workflow.from_json(json.dumps(workflow(RESOURCES))).build(on_warning=lambda issue: warnings.append(issue.message))

    assert [w for w in warnings if "unreachable" in w.lower()] == []


def test_workflow_should_verify_then_disclose_before_any_strategy() -> None:
    assert [e["target"] for e in _edges_from(START)] == [VERIFICATION]
    assert [e["target"] for e in _edges_from(VERIFICATION)] == [DISCLOSURE]
    condition = _edges_from(VERIFICATION)[0]["forward_condition"]
    assert condition["expression"]["left"] == {"type": "dynamic_variable", "name": IDENTITY_VERIFIED}


def test_legal_holds_should_be_routed_by_a_rule_before_the_llm_chooses_a_strategy() -> None:
    edges = _edges_from(DISCLOSURE)

    assert [e["target"] for e in edges] == [COMPLIANCE_HOLD, HARDSHIP_SUPPORT, REBUILD_COMMITMENT, QUICK_SETTLEMENT]
    assert edges[0]["forward_condition"]["type"] == "expression"
    assert edges[0]["forward_condition"]["expression"]["left"]["name"] == COLLECTION_ON_HOLD
    assert [e["forward_condition"]["type"] for e in edges[1:]] == ["llm", "llm", "unconditional"]


def test_strategies_should_move_to_hardship_support_when_a_hardship_comes_up_mid_call() -> None:
    for node in (REBUILD_COMMITMENT, QUICK_SETTLEMENT):
        assert [e["target"] for e in _edges_from(node)] == [HARDSHIP_SUPPORT]
        assert _edges_from(node)[0]["forward_condition"]["type"] == "llm"


def test_say_node_should_speak_the_debt_collector_disclosure_word_for_word() -> None:
    node = workflow(RESOURCES)["nodes"][DISCLOSURE]

    assert node["type"] == "say"
    assert node["message"] == {"type": "literal", "text": MINI_MIRANDA}
    assert f"{AGENCY_LEGAL_NAME} is a debt collector" in MINI_MIRANDA
    assert "attempt to collect a debt" in MINI_MIRANDA
    assert "will be used for that purpose" in MINI_MIRANDA


def test_first_message_should_disclose_ai_and_recording_without_revealing_the_debt() -> None:
    assert "AI assistant" in FIRST_MESSAGE
    assert "recorded line" in FIRST_MESSAGE
    assert AGENCY_LEGAL_NAME not in FIRST_MESSAGE
    assert "debt" not in FIRST_MESSAGE.lower()


def test_verification_node_should_have_no_knowledge_base_and_no_extra_tools() -> None:
    node = workflow(RESOURCES)["nodes"][VERIFICATION]

    assert node["additional_knowledge_base"] == []
    assert node["additional_tool_ids"] == []
    assert conversation_config(RESOURCES)["agent"]["prompt"]["knowledge_base"] == []


def test_payment_strategies_should_add_the_faq_the_payment_status_tool_and_skip_turn() -> None:
    nodes = workflow(RESOURCES)["nodes"]

    for node_id in (REBUILD_COMMITMENT, QUICK_SETTLEMENT):
        node = nodes[node_id]
        assert [kb["id"] for kb in node["additional_knowledge_base"]] == [RESOURCES.kb_folder_id]
        assert node["additional_tool_ids"] == [RESOURCES.payment_status_tool_id]
        assert "skip_turn" in node["conversation_config"]["agent"]["prompt"]["built_in_tools"]
        assert node["entry_behavior"] == "generate_immediately"


def test_hardship_and_hold_nodes_should_not_get_payment_tools() -> None:
    nodes = workflow(RESOURCES)["nodes"]

    assert nodes[HARDSHIP_SUPPORT]["additional_tool_ids"] == []
    assert nodes[COMPLIANCE_HOLD]["additional_tool_ids"] == []
    assert nodes[COMPLIANCE_HOLD]["additional_knowledge_base"] == []


def test_every_referenced_dynamic_variable_should_have_a_placeholder() -> None:
    payloads = [
        agent_payload(RESOURCES),
        mcp_server_create_config(url="https://example.test/mcp", secret_id="secret_1"),
        payment_status_tool(status_base_url="https://example.test/sessions", secret_id="secret_1"),
    ]

    referenced = set().union(*(_dynamic_variable_refs(payload) for payload in payloads))
    custom = {name for name in referenced if not name.startswith("system__")}

    assert custom <= DYNAMIC_VARIABLE_PLACEHOLDERS.keys()
    assert set(CALL_VARIABLES) <= DYNAMIC_VARIABLE_PLACEHOLDERS.keys()


def test_payment_session_id_should_be_hidden_from_the_llm() -> None:
    arrangement = next(o for o in MCP_TOOL_OVERRIDES if o["tool_name"] == "create_payment_arrangement")

    assert arrangement["assignments"] == [
        {
            "source": "response",
            "dynamic_variable": PAYMENT_SESSION_ID,
            "value_path": "structuredContent.payment_session_id",
            "sanitize": True,
        }
    ]


def test_mcp_context_should_come_from_call_variables_not_from_the_llm() -> None:
    assert MCP_REQUEST_META["conversation_id"] == {"variable_name": "system__conversation_id"}
    assert MCP_REQUEST_META["account_id"] == {"variable_name": "account_id"}


def test_payment_status_tool_should_read_the_session_from_a_dynamic_variable() -> None:
    status = payment_status_tool(status_base_url="https://example.test/sessions", secret_id="secret_1")

    assert status["api_schema"]["url"] == "https://example.test/sessions/{session_id}"
    assert status["api_schema"]["path_params_schema"]["session_id"]["dynamic_variable"] == PAYMENT_SESSION_ID
    assert status["api_schema"]["request_headers"]["Authorization"] == {"secret_id": "secret_1"}


def test_custom_guardrails_should_block_before_speaking_when_they_retry() -> None:
    configs = platform_settings()["guardrails"]["custom"]["config"]["configs"]

    retrying = [c for c in configs if c["trigger_action"]["type"] == "retry"]

    assert retrying
    assert all(c["execution_mode"] == "blocking" for c in retrying)


def test_data_collection_should_record_which_strategy_the_agent_chose_and_why() -> None:
    assert set(DATA_COLLECTION["strategy_chosen"]["enum"]) >= set(STRATEGY_NODES)
    assert "strategy_reason" in DATA_COLLECTION


def test_client_events_should_include_tool_activity() -> None:
    events = conversation_config(RESOURCES)["conversation"]["client_events"]

    assert {"audio", "agent_tool_response", "agent_tool_response_full_payload", "mcp_tool_call"} <= set(events)


def test_prompts_should_describe_every_tool_the_agent_can_call() -> None:
    tool_names = [o["tool_name"] for o in MCP_TOOL_OVERRIDES] + [PAYMENT_STATUS_TOOL]

    missing = [name for name in [*tool_names, "skip_turn", "end_call"] if name not in BASE_PROMPT]

    assert missing == []
    assert "show_payment_card" not in BASE_PROMPT
    assert "verify_identity" in VERIFICATION_PROMPT
    assert "create_payment_arrangement" in REBUILD_COMMITMENT_PROMPT
