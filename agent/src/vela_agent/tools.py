"""Standalone tool: check_payment_status, a webhook tool.

It is a plain REST call shaped like Stripe's checkout session API. The session id comes from a dynamic
variable set by create_payment_arrangement, so the LLM never handles payment ids. The payment link itself
only travels in the customer's email.
"""

from typing import Any, Final

from vela_agent.constants import PAYMENT_SESSION_ID

PAYMENT_STATUS_TOOL: Final = "check_payment_status"


def payment_status_tool(*, status_base_url: str, secret_id: str) -> dict[str, Any]:
    return {
        "type": "webhook",
        "name": PAYMENT_STATUS_TOOL,
        "description": (
            "Checks whether today's payment went through. Call it when the customer says they have paid. "
            'Returns payment_status ("paid" or "unpaid") and the checkout status.'
        ),
        "pre_tool_speech": "force",
        "response_timeout_secs": 10,
        "tool_error_handling_mode": "summarized",
        "api_schema": {
            "url": f"{status_base_url}/{{session_id}}",
            "method": "GET",
            "path_params_schema": {"session_id": {"type": "string", "dynamic_variable": PAYMENT_SESSION_ID}},
            "request_headers": {"Authorization": {"secret_id": secret_id}},
            # Amounts come back in cents, Stripe style. Keep them away from the LLM to avoid misreading.
            "response_filter": {"mode": "allow", "filters": ["status", "payment_status"]},
        },
    }
