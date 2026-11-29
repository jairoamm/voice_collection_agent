"""Names, voice, models and compliance-critical wording shared by the agent configuration and its tests."""

from typing import Final

AGENCY_LEGAL_NAME: Final = "Vela Recovery"
# Neutral name used before right-party verification: it must not reveal to a third party that the call is about a debt.
AGENCY_NEUTRAL_NAME: Final = "Vela"
AGENCY_TIME_ZONE: Final = "America/New_York"
# 555-01xx numbers are reserved for fictional use.
CALLBACK_NUMBER: Final = "1-800-555-0199"

AGENT_NAME: Final = "Sofia - Vela Recovery collections"
AGENT_TAGS: Final = ("collections", "mcp", "take-home")
MCP_SERVER_NAME: Final = "vela-collections"
KB_FOLDER_NAME: Final = "Vela Recovery customer FAQ"
# ElevenLabs workspace secret holding the bearer token that our API Gateway expects.
WORKSPACE_SECRET_NAME: Final = "vela_collections_api_token"

# Premade voice: female, American English. A library voice id can be swapped in here.
VOICE_ID: Final = "EXAVITQu4vr4xnSDxMaL"
VOICE_NAME: Final = "Sarah - Mature, Reassuring, Confident"
TTS_MODEL: Final = "eleven_v4_turbo"
LLM: Final = "glm-52"
ANALYSIS_LLM: Final = "gemini-3.5-flash"

# AI and recording disclosure up front, with the neutral agency name.
FIRST_MESSAGE: Final = (
    f"Hi, this is Sofia, an AI assistant calling from {AGENCY_NEUTRAL_NAME} on a recorded line. "
    "May I please speak with {{customer_full_name}}?"
)

# Debt collector disclosure ("mini-Miranda"). A say node speaks it word for word; the LLM never paraphrases it.
MINI_MIRANDA: Final = (
    "{{customer_first_name}}, before we continue, I'm required to let you know that "
    f"{AGENCY_LEGAL_NAME} is a debt collector. This is an attempt to collect a debt, "
    "and any information obtained will be used for that purpose."
)

# Human handoff destinations. Fictional: 555-01xx numbers and the .example domain are reserved for documentation.
SPECIALIST_DESK_NUMBER: Final = "+18005550188"
CONTACT_CENTER_SIP_URI: Final = "sip:specialists@contact-center.vela.example"

# Dynamic variables the client sends when a call starts.
CALL_VARIABLES: Final = ("account_id", "customer_full_name", "customer_first_name", "channel")

# Dynamic variables written by tool assignments during the call.
IDENTITY_VERIFIED: Final = "identity_verified"
COLLECTION_ON_HOLD: Final = "collection_on_hold"
PAYMENT_SESSION_ID: Final = "payment_session_id"

# Initial values of the assigned variables. Every client must send them when a call starts, because the platform
# requires every variable a tool references (here payment_session_id in check_payment_status) to exist up front.
INITIAL_CALL_STATE: Final[dict[str, str | bool]] = {
    IDENTITY_VERIFIED: False,
    COLLECTION_ON_HOLD: False,
    PAYMENT_SESSION_ID: "none",
}

# Defaults for dashboard tests and simulations; real calls send their own values.
DYNAMIC_VARIABLE_PLACEHOLDERS: Final[dict[str, str | bool]] = {
    "account_id": "VR-1001",
    "customer_full_name": "Daniel Reyes",
    "customer_first_name": "Daniel",
    "channel": "phone",
    IDENTITY_VERIFIED: False,
    COLLECTION_ON_HOLD: False,
    PAYMENT_SESSION_ID: "none",
}
