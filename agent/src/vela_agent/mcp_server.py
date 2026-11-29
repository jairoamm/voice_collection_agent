"""Registration of our own MCP server ("vela-collections", served by API Gateway and Lambda) in ElevenLabs.

The call context travels in the MCP `_meta` field, filled from dynamic variables, so the LLM never chooses
which account a tool acts on.
"""

from typing import Any, Final

from vela_agent.constants import COLLECTION_ON_HOLD, IDENTITY_VERIFIED, MCP_SERVER_NAME, PAYMENT_SESSION_ID

# Assignments read the MCP result object. Machine-only fields live in structuredContent; the LLM reads the text content.
STATE: Final = "structuredContent"

MCP_REQUEST_META: Final[dict[str, dict[str, str]]] = {
    "conversation_id": {"variable_name": "system__conversation_id"},
    "account_id": {"variable_name": "account_id"},
    "channel": {"variable_name": "channel"},
}


def _assign(variable: str, path: str, *, sanitize: bool = False) -> dict[str, Any]:
    return {"source": "response", "dynamic_variable": variable, "value_path": path, "sanitize": sanitize}


MCP_TOOL_OVERRIDES: Final[list[dict[str, Any]]] = [
    {
        "tool_name": "verify_identity",
        "pre_tool_speech": "force",
        "interruption_mode": "disable_during_tool",
        # Drive the workflow: verification -> disclosure, and the legal-hold branch (a rule, not an LLM choice).
        "assignments": [
            _assign(IDENTITY_VERIFIED, f"{STATE}.verified"),
            _assign(COLLECTION_ON_HOLD, f"{STATE}.collection_on_hold"),
        ],
    },
    {
        "tool_name": "create_payment_arrangement",
        "pre_tool_speech": "force",
        "interruption_mode": "disable_during_tool",
        "tool_call_sound": "typing",
        "tool_call_sound_behavior": "always",
        # The payment session id goes to the status webhook, never to the LLM. The link itself is only in the email.
        "assignments": [_assign(PAYMENT_SESSION_ID, f"{STATE}.payment_session_id", sanitize=True)],
    },
    {"tool_name": "escalate_to_specialist", "pre_tool_speech": "auto", "interruption_mode": "disable_during_tool"},
    {"tool_name": "search_client_playbook", "pre_tool_speech": "auto"},
]


def mcp_server_settings(secret_id: str) -> dict[str, Any]:
    """Settings that can be changed in place with mcp_servers.update()."""
    return {
        "approval_policy": "auto_approve_all",
        "secret_token": {"secret_id": secret_id},
        "request_headers": {},
        "request_meta": MCP_REQUEST_META,
        "pre_tool_speech": "auto",
        "interruption_mode": "allow",
        "execution_mode": "immediate",
        "response_timeout_secs": 15,
    }


def mcp_server_create_config(*, url: str, secret_id: str) -> dict[str, Any]:
    """Full configuration for mcp_servers.create(). URL, name and transport are fixed at creation."""
    return {
        "name": MCP_SERVER_NAME,
        "description": (
            "Vela Recovery collections systems: identity verification, collection strategy, payment arrangements, "
            "specialist escalation and the creditor playbook (Amazon Bedrock Knowledge Bases)."
        ),
        "url": url,
        "transport": "STREAMABLE_HTTP",
        **mcp_server_settings(secret_id),
        "tool_config_overrides": MCP_TOOL_OVERRIDES,
    }
