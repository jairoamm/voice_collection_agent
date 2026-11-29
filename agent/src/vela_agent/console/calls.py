"""Calls launched from the collector console.

- ElevenLabsCalls mints one WebRTC conversation token per call, server-side, so the API key never reaches the
  browser, and reads the post-call analysis.
- DynamoCallRecords reads what the MCP tools stored for the call (arrangement and payment), so the console can show
  the payment turn to paid while the customer is still on the line.
"""

import re
from decimal import Decimal
from typing import Any, Final, Protocol

import boto3
from elevenlabs import ElevenLabs
from elevenlabs.core.api_error import ApiError

from vela_agent.agent_config import STRATEGY_NODES
from vela_agent.checkout.payments import PaymentRepository
from vela_agent.console.queue import QueueEntry
from vela_agent.constants import INITIAL_CALL_STATE

CONVERSATION_ID: Final = re.compile(r"^conv_[A-Za-z0-9]{10,64}$")
ACCOUNT_ID: Final = re.compile(r"^VR-\d{4}$")
# The browser plays the customer's phone; in production the dialer sets the channel.
CALL_CHANNEL: Final = "phone"


def call_variables(entry: QueueEntry) -> dict[str, str | bool]:
    """Dynamic variables for one call: who we are calling, plus the initial values of the workflow's state."""
    customer = entry["customer"]
    return {
        "account_id": entry["accountId"],
        "customer_full_name": customer["fullName"],
        "customer_first_name": customer["firstName"],
        "channel": CALL_CHANNEL,
        **INITIAL_CALL_STATE,
    }


def _usd(cents: Any) -> str:
    return f"${int(cents) / 100:,.2f}"


def _int(value: Any) -> int:
    return int(value) if isinstance(value, int | Decimal) else int(Decimal(str(value)))


class ConversationApi(Protocol):
    def conversation_token(self, participant_name: str) -> str: ...

    def conversation(self, conversation_id: str) -> dict[str, Any] | None: ...


class ElevenLabsCalls:
    def __init__(self, client: ElevenLabs, agent_id: str) -> None:
        self._client = client
        self.agent_id = agent_id

    def conversation_token(self, participant_name: str) -> str:
        response = self._client.conversational_ai.conversations.get_webrtc_token(
            agent_id=self.agent_id, participant_name=participant_name
        )
        return response.token

    def conversation(self, conversation_id: str) -> dict[str, Any] | None:
        try:
            return self._client.conversational_ai.conversations.get(conversation_id).model_dump(mode="json")
        except ApiError as error:
            if error.status_code == 404:
                return None
            raise


def workflow_path(transcript: list[dict[str, Any]]) -> list[str]:
    """Workflow nodes the call went through, in order (from each turn's agent metadata)."""
    path: list[str] = []
    for turn in transcript:
        node = (turn.get("agent_metadata") or {}).get("workflow_node_id")
        if isinstance(node, str) and node and (not path or path[-1] != node):
            path.append(node)
    return path


def summarize_conversation(data: dict[str, Any]) -> dict[str, Any]:
    """The parts of ElevenLabs' conversation record the console shows after the call."""
    metadata = data.get("metadata") or {}
    path = workflow_path(data.get("transcript") or [])
    strategies = [node for node in path if node in STRATEGY_NODES]
    analysis = data.get("analysis") if data.get("status") == "done" else None
    summary: dict[str, Any] = {
        "conversationId": data.get("conversation_id"),
        "status": data.get("status"),
        "durationSecs": metadata.get("call_duration_secs"),
        "terminationReason": metadata.get("termination_reason"),
        "workflowPath": path,
        "strategy": strategies[-1] if strategies else None,
        "analysis": None,
    }
    if analysis:
        summary["analysis"] = {
            "callSuccessful": analysis.get("call_successful"),
            "title": analysis.get("call_summary_title"),
            "summary": analysis.get("transcript_summary"),
            "dataCollection": {
                key: result.get("value") for key, result in (analysis.get("data_collection_results") or {}).items()
            },
            "evaluation": [
                {"id": key, "result": result.get("result"), "rationale": result.get("rationale")}
                for key, result in (analysis.get("evaluation_criteria_results") or {}).items()
            ],
        }
    return summary


class CallRecords(Protocol):
    def get(self, conversation_id: str, account_id: str | None = None) -> dict[str, Any] | None: ...


class CrmLog(Protocol):
    def find(self, account_id: str, conversation_id: str) -> dict[str, Any] | None: ...


def summarize_session(item: dict[str, Any], payments: PaymentRepository) -> dict[str, Any]:
    """Call state written by the MCP tools (DynamoDB SESSION#<conversation id>), formatted for the console."""
    arrangement = item.get("arrangement")
    payment_ref = item.get("payment")
    summary: dict[str, Any] = {
        "verified": (item.get("verification") or {}).get("status") == "verified",
        "collectionPaused": bool(item.get("collectionPaused")),
        "hardshipDeclared": bool(item.get("hardshipDeclared")),
        "escalations": [
            {"caseNumber": e.get("caseNumber"), "reason": e.get("reason")} for e in item.get("escalations") or []
        ],
        "arrangement": None,
        "payment": None,
    }
    if isinstance(arrangement, dict):
        installments = arrangement.get("installments") or []
        first = arrangement.get("firstPayment")
        summary["arrangement"] = {
            "confirmationNumber": arrangement.get("confirmationNumber"),
            "planType": arrangement.get("planType"),
            "firstPayment": _usd(first["amountCents"]) if isinstance(first, dict) else None,
            "installments": len(installments),
            "installmentAmount": _usd(installments[0]["amountCents"]) if installments else None,
            "cadence": arrangement.get("cadence"),
            "total": _usd(arrangement.get("totalCents", 0)),
            "discountPct": _int(arrangement.get("discountPct", 0)),
            "emailed": bool(arrangement.get("emailedAt")),
        }
    if isinstance(payment_ref, dict) and payment_ref.get("sessionId"):
        session = payments.get(str(payment_ref["sessionId"]))
        summary["payment"] = {
            "amount": _usd(payment_ref.get("amountCents", 0)),
            "status": session.status if session else str(payment_ref.get("status", "pending")),
            "paidAt": session.paid_at.isoformat() if session and session.paid_at else None,
        }
    return summary


class DynamoCallRecords:
    """Call state (SESSION#<conversation id>) plus, once the post-call webhook arrived, the CRM record of the call."""

    def __init__(self, table_name: str, region: str, payments: PaymentRepository, crm: CrmLog) -> None:
        self._table = boto3.resource("dynamodb", region_name=region).Table(table_name)
        self._payments = payments
        self._crm = crm

    def get(self, conversation_id: str, account_id: str | None = None) -> dict[str, Any] | None:
        item = self._table.get_item(Key={"pk": f"SESSION#{conversation_id}", "sk": "STATE"}).get("Item")
        summary = summarize_session(item, self._payments) if item else None
        account = str(item["accountId"]) if item else account_id
        crm = self._crm.find(account, conversation_id) if account else None
        if summary is None and crm is None:
            return None
        return {**(summary or {}), "crm": crm}
