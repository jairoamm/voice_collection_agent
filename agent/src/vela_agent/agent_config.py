"""Sofia's agent configuration: conversation settings and the workflow.

    start_node -> verification -> [identity_verified] -> disclosure (say, literal)
        -> compliance_hold     [collection_on_hold == true]      rule: legal stops are not a judgment call
        -> hardship_support    [LLM: hardship on file or described]
        -> rebuild_commitment  [LLM: broken payment promises]
        -> quick_settlement    otherwise
    rebuild_commitment / quick_settlement -> hardship_support [LLM: hardship described mid-call]

The backend states the customer's facts and the creditor's limits; the workflow's LLM conditions choose the
collection strategy, and each specialist node carries its own playbook. Whatever the agent negotiates is
validated again by the backend.

Every step can hand the call to a person with transfer_to_number (phone calls only; see handoff.py).

The workflow is written in the API wire format because the SDK's Workflow builder has no say node yet.
Its graph is still validated with Workflow.from_json(...).build() in the tests.
"""

from dataclasses import dataclass
from typing import Any, Final

from vela_agent.analysis import platform_settings
from vela_agent.constants import (
    AGENCY_TIME_ZONE,
    AGENT_NAME,
    AGENT_TAGS,
    COLLECTION_ON_HOLD,
    DYNAMIC_VARIABLE_PLACEHOLDERS,
    FIRST_MESSAGE,
    IDENTITY_VERIFIED,
    KB_FOLDER_NAME,
    LLM,
    MINI_MIRANDA,
    TTS_MODEL,
    VOICE_ID,
)
from vela_agent.handoff import TRANSFER_TO_SPECIALIST
from vela_agent.prompts import (
    BASE_PROMPT,
    COMPLIANCE_HOLD_PROMPT,
    HARDSHIP_SUPPORT_PROMPT,
    QUICK_SETTLEMENT_PROMPT,
    REBUILD_COMMITMENT_PROMPT,
    VERIFICATION_PROMPT,
)
from vela_agent.webhooks import webhook_override

START: Final = "start_node"
VERIFICATION: Final = "verification"
DISCLOSURE: Final = "disclosure"
COMPLIANCE_HOLD: Final = "compliance_hold"
HARDSHIP_SUPPORT: Final = "hardship_support"
REBUILD_COMMITMENT: Final = "rebuild_commitment"
QUICK_SETTLEMENT: Final = "quick_settlement"
STRATEGY_NODES: Final = (COMPLIANCE_HOLD, HARDSHIP_SUPPORT, REBUILD_COMMITMENT, QUICK_SETTLEMENT)


@dataclass(frozen=True)
class AttachedTest:
    test_id: str
    #: Run the test on this workflow node instead of from the start of the call.
    workflow_node_id: str | None = None

    def as_api(self) -> dict[str, str]:
        node = {"workflow_node_id": self.workflow_node_id} if self.workflow_node_id else {}
        return {"test_id": self.test_id, **node}


@dataclass(frozen=True)
class AgentResources:
    """Ids of the ElevenLabs resources the agent references."""

    mcp_server_id: str
    kb_folder_id: str
    payment_status_tool_id: str
    attached_tests: tuple[AttachedTest, ...] = ()
    #: Workspace webhook that writes each call's outcome to the CRM.
    post_call_webhook_id: str | None = None


def _system_tool(name: str, **params: Any) -> dict[str, Any]:
    # An empty description keeps ElevenLabs' default description for the system tool.
    return {"type": "system", "name": name, "description": "", "params": {"system_tool_type": name, **params}}


# ElevenLabs' defaults, plus tool activity, so a client (the collector console) can show which tools ran, what they
# returned and which workflow node the call moved to.
CLIENT_EVENTS: Final = (
    "audio",
    "interruption",
    "agent_response",
    "user_transcript",
    "agent_response_correction",
    "agent_tool_request",
    "agent_tool_response",
    "agent_tool_response_full_payload",
    "mcp_tool_call",
)

END_CALL: Final = _system_tool("end_call")
# After skip_turn, wait up to 45 seconds (e.g. while the customer pays) before a short check-in.
SKIP_TURN: Final = _system_tool("skip_turn", wait_timeout_secs=45)
# Available in every step; ElevenLabs offers it only on phone calls (see handoff.py).
BASE_SYSTEM_TOOLS: Final = {"end_call": END_CALL, "transfer_to_number": TRANSFER_TO_SPECIALIST}


def conversation_config(resources: AgentResources) -> dict[str, Any]:
    return {
        "agent": {
            "first_message": FIRST_MESSAGE,
            "language": "en",
            "disable_first_message_interruptions": True,
            "dynamic_variables": {"dynamic_variable_placeholders": DYNAMIC_VARIABLE_PLACEHOLDERS},
            "prompt": {
                "prompt": BASE_PROMPT,
                "llm": LLM,
                "reasoning_effort": "none",
                "temperature": 0.2,
                "timezone": AGENCY_TIME_ZONE,
                "backup_llm_config": {"preference": "default"},
                "mcp_server_ids": [resources.mcp_server_id],
                "tool_ids": [],
                "built_in_tools": dict(BASE_SYSTEM_TOOLS),
                # The FAQ is added only after verification, in the strategy nodes; see workflow().
                "knowledge_base": [],
                "rag": {
                    "enabled": True,
                    "embedding_model": "e5_mistral_7b_instruct",
                    "max_vector_distance": 0.6,
                    "max_documents_length": 50_000,
                    "max_retrieved_rag_chunks_count": 20,
                },
            },
        },
        "tts": {
            "model_id": TTS_MODEL,
            "voice_id": VOICE_ID,
            "stability": 0.6,
            "similarity_boost": 0.8,
            "speed": 1.0,
            "expressive_mode": True,
            "text_normalisation_type": "elevenlabs",
        },
        "asr": {"keywords": ["Vela", "Northbank", "Sofia"]},
        "turn": {
            "turn_timeout": 8,
            "silence_end_call_timeout": 90,
            "turn_eagerness": "patient",
            "spelling_patience": "auto",
            "soft_timeout_config": {"timeout_seconds": 3, "message": "One moment."},
        },
        "conversation": {"max_duration_seconds": 480, "client_events": list(CLIENT_EVENTS)},
    }


def _is_true(variable: str, label: str) -> dict[str, Any]:
    return {
        "type": "expression",
        "label": label,
        "expression": {
            "type": "eq_operator",
            "left": {"type": "dynamic_variable", "name": variable},
            "right": {"type": "boolean_literal", "value": True},
        },
    }


def _llm(condition: str, label: str) -> dict[str, Any]:
    return {"type": "llm", "label": label, "condition": condition}


UNCONDITIONAL: Final = {"type": "unconditional"}
NOT_HARDSHIP: Final = (
    "Being hesitant, busy, short on money this week, having income that varies, or asking to be called later "
    "is not a hardship."
)
HARDSHIP_IN_CALL: Final = (
    "The customer has described a serious hardship such as losing their job, an illness or a family emergency, "
    f"and says they cannot pay anything. {NOT_HARDSHIP}"
)

# (source, target, condition), in evaluation order for each source node.
EDGES: Final[list[tuple[str, str, dict[str, Any]]]] = [
    (START, VERIFICATION, UNCONDITIONAL),
    (VERIFICATION, DISCLOSURE, _is_true(IDENTITY_VERIFIED, "Identity verified")),
    (DISCLOSURE, COMPLIANCE_HOLD, _is_true(COLLECTION_ON_HOLD, "Collection on hold (legal rule)")),
    (
        DISCLOSURE,
        HARDSHIP_SUPPORT,
        _llm(
            "verify_identity returned hardship_reported true, or the customer has described a serious hardship such as "
            f"losing their job, an illness or a family emergency. {NOT_HARDSHIP}",
            "Hardship on file or described",
        ),
    ),
    (
        DISCLOSURE,
        REBUILD_COMMITMENT,
        _llm(
            "verify_identity shows one or more broken payment promises (broken_promises_last_30_days is 1 or more) "
            "and no hardship.",
            "Broken payment promises",
        ),
    ),
    (DISCLOSURE, QUICK_SETTLEMENT, {**UNCONDITIONAL, "label": "Otherwise: early contact, no broken promises"}),
    (REBUILD_COMMITMENT, HARDSHIP_SUPPORT, _llm(HARDSHIP_IN_CALL, "Hardship described in the call")),
    (QUICK_SETTLEMENT, HARDSHIP_SUPPORT, _llm(HARDSHIP_IN_CALL, "Hardship described in the call")),
]


def _specialist(
    label: str,
    prompt: str,
    position: tuple[int, int],
    resources: AgentResources,
    *,
    payments: bool,
    knowledge_base: bool = True,
) -> dict[str, Any]:
    agent_prompt: dict[str, Any] = {"reasoning_effort": "low" if payments else "none"}
    if payments:
        agent_prompt["built_in_tools"] = {**BASE_SYSTEM_TOOLS, "skip_turn": SKIP_TURN}
    return {
        "type": "override_agent",
        "label": label,
        "position": {"x": position[0], "y": position[1]},
        "entry_behavior": "generate_immediately",
        "additional_prompt": prompt,
        "additional_knowledge_base": (
            [{"type": "folder", "name": KB_FOLDER_NAME, "id": resources.kb_folder_id, "usage_mode": "auto"}]
            if knowledge_base
            else []
        ),
        "additional_tool_ids": [resources.payment_status_tool_id] if payments else [],
        "conversation_config": {"agent": {"prompt": agent_prompt}},
    }


def workflow(resources: AgentResources) -> dict[str, Any]:
    edges = {
        f"{source}__{target}": {"source": source, "target": target, "forward_condition": condition}
        for source, target, condition in EDGES
    }
    nodes: dict[str, dict[str, Any]] = {
        START: {"type": "start", "position": {"x": 0, "y": 0}},
        VERIFICATION: {
            "type": "override_agent",
            "label": "Identity verification",
            "position": {"x": 280, "y": 0},
            "additional_prompt": VERIFICATION_PROMPT,
            # Nothing about the account can leak before verification: no knowledge base, no extra tools.
            "additional_knowledge_base": [],
            "additional_tool_ids": [],
        },
        DISCLOSURE: {
            "type": "say",
            "label": "Debt collector disclosure",
            "position": {"x": 560, "y": 0},
            "message": {"type": "literal", "text": MINI_MIRANDA},
            "wait_for_speech_completion": True,
            "wait_for_user_response": False,
        },
        COMPLIANCE_HOLD: _specialist(
            "Compliance hold", COMPLIANCE_HOLD_PROMPT, (880, -360), resources, payments=False, knowledge_base=False
        ),
        REBUILD_COMMITMENT: _specialist(
            "Strategy: rebuild commitment", REBUILD_COMMITMENT_PROMPT, (880, -120), resources, payments=True
        ),
        QUICK_SETTLEMENT: _specialist(
            "Strategy: quick settlement", QUICK_SETTLEMENT_PROMPT, (880, 120), resources, payments=True
        ),
        HARDSHIP_SUPPORT: _specialist(
            "Strategy: hardship support", HARDSHIP_SUPPORT_PROMPT, (1200, 0), resources, payments=False
        ),
    }
    for node_id, node in nodes.items():
        node["edge_order"] = [edge_id for edge_id, edge in edges.items() if edge["source"] == node_id]
    return {"prevent_subagent_loops": True, "nodes": nodes, "edges": edges}


def agent_payload(resources: AgentResources) -> dict[str, Any]:
    """Keyword arguments for agents.create() and agents.update()."""
    return {
        "name": AGENT_NAME,
        "tags": list(AGENT_TAGS),
        "conversation_config": conversation_config(resources),
        "platform_settings": {
            **platform_settings(),
            # Attached tests show in the agent's Tests tab and can run before every change.
            "testing": {"attached_tests": [test.as_api() for test in resources.attached_tests]},
            **(
                {"workspace_overrides": webhook_override(resources.post_call_webhook_id)}
                if resources.post_call_webhook_id
                else {}
            ),
        },
        "workflow": workflow(resources),
    }
