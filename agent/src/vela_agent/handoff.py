"""Human handoff: the transfer_to_number system tool, with one transfer rule configured per telephony provider.

- Trigger: only an explicit request for a person. Being upset, hesitant or refusing to pay is not a request; the
  strategy nodes keep helping, and escalate_to_specialist covers the cases that need a callback instead.
- Twilio: warm conference transfer. The specialist hears Sofia's briefing (agent_message) before joining the call.
- SIP trunk (the contact center): SIP REFER with the account id in the UUI and in a SIP header, so the contact
  center's CTI opens the customer's record. ElevenLabs adds X-Conversation-ID on its own.

ElevenLabs offers the rules only on phone calls, for the call's provider. Browser calls (the collector console and
the talk-to page) never see the tool, so there Sofia falls back to a specialist callback with escalate_to_specialist.
Two tool-call tests, run as Twilio calls, check that the transfer fires on the request and only then.
"""

from typing import Any, Final

from vela_agent.constants import CONTACT_CENTER_SIP_URI, SPECIALIST_DESK_NUMBER

HANDOFF_CONDITION: Final = (
    "The customer explicitly asks to speak with a person: a human, a real person, a live agent, a representative or a "
    "supervisor. Being upset, hesitant, refusing to pay or asking a hard question is not a request for a person."
)

SPECIALIST_DESK: Final = {"type": "phone", "destination": SPECIALIST_DESK_NUMBER}

TRANSFER_RULES: Final[list[dict[str, Any]]] = [
    {
        "condition": HANDOFF_CONDITION,
        "provider_configs": [
            {
                "type": "twilio",
                "config": {"type": "twilio_warm_conference_transfer", "transfer_destination": SPECIALIST_DESK},
            },
            {
                "type": "sip_trunk",
                "config": {
                    "type": "sip_cold_refer_transfer",
                    "transfer_destination": {"type": "sip_uri", "destination": CONTACT_CENTER_SIP_URI},
                    "custom_sip_headers": [
                        {"type": "dynamic", "key": "X-Account-ID", "value": "account_id"},
                        {"type": "static", "key": "X-Handoff-Reason", "value": "customer-request"},
                    ],
                    # Short identifiers only: UUI is limited to 256 bytes after variables are substituted.
                    "uui": {"data": "account_id={{account_id}}"},
                },
            },
        ],
    }
]

TRANSFER_TO_SPECIALIST: Final[dict[str, Any]] = {
    "type": "system",
    "name": "transfer_to_number",
    "description": (
        "Transfers this phone call to Vela's specialist desk, where a human collector continues the call. "
        "Use it only when the customer explicitly asks to speak with a person."
    ),
    "params": {
        "system_tool_type": "transfer_to_number",
        # Required by the API and empty when transfer_rules is set.
        "transfers": [],
        "transfer_rules": TRANSFER_RULES,
        "enable_client_message": True,
    },
}
