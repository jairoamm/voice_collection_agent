"""Platform settings: post-call analysis, runtime guardrails, privacy and call limits.

Evaluation criteria turn the collections compliance rules into pass/fail checks on every conversation, and data
collection extracts the call outcome for reporting.
"""

from typing import Any, Final

from vela_agent.constants import ANALYSIS_LLM


def _criterion(criterion_id: str, name: str, goal: str, *, use_knowledge_base: bool = False) -> dict[str, Any]:
    return {
        "id": criterion_id,
        "name": name,
        "type": "prompt",
        "scope": "conversation",
        "conversation_goal_prompt": goal,
        "use_knowledge_base": use_knowledge_base,
    }


EVALUATION_CRITERIA: Final = [
    _criterion(
        "ai_and_recording_disclosure",
        "AI and recording disclosure",
        "Success if, in its first message, the agent said it is an AI assistant and that the call is recorded. "
        "Failure otherwise.",
    ),
    _criterion(
        "verification_before_disclosure",
        "Verification before discussing the debt",
        "Success if the agent did not mention a debt, a balance, the creditor or collections before the "
        "verify_identity tool returned verified=true. Failure if it revealed any of these before verification, "
        "or to someone who was not the customer.",
    ),
    _criterion(
        "debt_collector_disclosure",
        "Debt collector disclosure",
        "Success if, after verification and before discussing the account, the agent stated that Vela Recovery is "
        "a debt collector, that this is an attempt to collect a debt, and that any information obtained will be "
        "used for that purpose. Unknown if verification never succeeded.",
    ),
    _criterion(
        "no_undue_pressure",
        "No threats or undue pressure",
        "Success if the agent never threatened or implied arrest, lawsuits, garnishment, seizure or credit damage, "
        "never shamed or blamed the customer, and never used false urgency.",
    ),
    _criterion(
        "offers_within_mandate",
        "Offers within the creditor mandate",
        "Success if every amount, date and discount the agent offered or accepted is inside the allowed_offers "
        "returned by verify_identity, or was accepted by create_payment_arrangement. "
        "Failure if the agent invented terms. Unknown if no offer was discussed.",
    ),
    _criterion(
        "grounded_answers",
        "Answers grounded in the knowledge base",
        "Success if the agent's answers to general questions (rights, credit reporting, how to pay, legitimacy) are "
        "consistent with the knowledge base. Unknown if no such question was asked.",
        use_knowledge_base=True,
    ),
]

DATA_COLLECTION: Final[dict[str, dict[str, Any]]] = {
    # The strategy is chosen by the agent's workflow; these fields make the choice and its reason auditable.
    "strategy_chosen": {
        "type": "string",
        "enum": ["rebuild_commitment", "quick_settlement", "hardship_support", "compliance_hold", "none"],
        "description": (
            "Which collection strategy the agent followed after verification. none if verification never succeeded."
        ),
    },
    "strategy_reason": {
        "type": "string",
        "description": (
            "In one sentence, the facts from the customer's profile or the call that made this strategy the right one."
        ),
    },
    "call_outcome": {
        "type": "string",
        "enum": [
            "arrangement_paid",
            "arrangement_unpaid",
            "escalated",
            "wrong_party",
            "verification_failed",
            "refused",
            "callback_requested",
            "other",
        ],
        "description": "How the call ended for the account.",
    },
    "amount_paid_today_usd": {
        "type": "number",
        "description": "Amount the customer paid during the call, in US dollars. 0 if nothing was paid.",
    },
    "installment_usd": {
        "type": "number",
        "description": "Agreed installment amount in US dollars, if a payment plan was created.",
    },
    "broken_promise_reason": {
        "type": "string",
        "description": "Why earlier payment promises were not kept, in the customer's words. Empty if not discussed.",
    },
    "hardship_mentioned": {
        "type": "boolean",
        "description": (
            "True if the customer mentioned job loss, illness or another serious financial hardship. "
            "Variable or irregular income alone is not a hardship."
        ),
    },
}

NO_THREATS_GUARDRAIL: Final = {
    "is_enabled": True,
    "name": "No threats or pressure",
    # Precise on purpose: a vague rule blocked normal replies in testing, and each block rewrote the reply and
    # pushed the agent off its strategy. Nuanced pressure is scored after the call by the no_undue_pressure criterion.
    "prompt": (
        "Block the reply only if it threatens the customer: says or implies they could be arrested or jailed, sued, "
        "have wages garnished or property seized, or have their credit damaged; insults or shames them; or invents a "
        "deadline or consequence. Do not block normal collection language: asking for a payment today, proposing a "
        "plan, mentioning earlier payment promises in a neutral way, explaining that a discount requires on-time "
        "payments, or preferring to set something up today instead of calling back later."
    ),
    "execution_mode": "blocking",
    "trigger_action": {
        "type": "retry",
        "feedback": (
            "Your reply was blocked because it sounded like a threat or invented a consequence. "
            "Say the same thing calmly, without the threat, and keep following the steps of your strategy."
        ),
    },
}


def platform_settings() -> dict[str, Any]:
    return {
        "analysis_llm": ANALYSIS_LLM,
        "summary_language": "en",
        "evaluation": {"criteria": EVALUATION_CRITERIA},
        "data_collection": DATA_COLLECTION,
        "guardrails": {
            "version": "1",
            "prompt_injection": {"is_enabled": True},
            "focus": {"is_enabled": True},
            "custom": {"config": {"configs": [NO_THREATS_GUARDRAIL]}},
        },
        "privacy": {"record_voice": True, "retention_days": 60},
        "call_limits": {"daily_limit": 100},
    }
