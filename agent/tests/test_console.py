import json
from dataclasses import replace
from datetime import UTC, datetime, time, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from elevenlabs.core.api_error import ApiError
from fastapi.testclient import TestClient

from vela_agent.checkout.payments import PaymentSession
from vela_agent.console import app as console_app
from vela_agent.console.app import create_demo_app
from vela_agent.console.calls import summarize_conversation, summarize_session, workflow_path
from vela_agent.console.queue import LambdaQueueClient, QueueUnavailable, queue_clock
from vela_agent.constants import INITIAL_CALL_STATE

BASE_URL = "http://127.0.0.1:4173"
CONVERSATION = "conv_0601m798khftfj3b6rw15wgd9c2b"
PAYMENT = "cs_mock_zHG2kjrAF7NtJNv8QVuAlg"
NOW = datetime(2026, 11, 13, 15, 30, tzinfo=UTC)


def _entry(account_id: str, status: str, **extra: Any) -> dict[str, Any]:
    first, last = {"VR-1001": ("Daniel", "Reyes"), "VR-1004": ("James", "Whitfield")}[account_id]
    return {
        "accountId": account_id,
        "status": status,
        "rank": 1 if status == "ready" else None,
        "customer": {"fullName": f"{first} {last}", "firstName": first},
        "blockedReason": None,
        "nextAttempt": None,
        **extra,
    }


QUEUE = {
    "asOfLabel": "Friday, November 13 · 10:30 AM ET",
    "creditor": "Northbank",
    "entries": [
        _entry("VR-1001", "ready"),
        _entry(
            "VR-1004",
            "do_not_call",
            blockedReason="Open dispute: no collection calls until the debt is verified",
            nextAttempt=None,
        ),
    ],
}


class FakeQueue:
    def __init__(self, queue: dict[str, Any] | None = None, error: str | None = None) -> None:
        self.queue, self.error = queue, error

    def fetch(self) -> dict[str, Any]:
        if self.error:
            raise QueueUnavailable(self.error)
        assert self.queue is not None
        return self.queue


class FakeCalls:
    def __init__(self, conversation: dict[str, Any] | None = None, fail_token: bool = False) -> None:
        self.conversation_data, self.fail_token = conversation, fail_token
        self.participants: list[str] = []

    def conversation_token(self, participant_name: str) -> str:
        if self.fail_token:
            raise ApiError(status_code=429, body={"detail": "rate limited"})
        self.participants.append(participant_name)
        return "lk_token_123"

    def conversation(self, conversation_id: str) -> dict[str, Any] | None:
        return self.conversation_data


class FakeRecords:
    def __init__(self, records: dict[str, Any] | None = None) -> None:
        self.records = records
        self.requests: list[tuple[str, str | None]] = []

    def get(self, conversation_id: str, account_id: str | None = None) -> dict[str, Any] | None:
        self.requests.append((conversation_id, account_id))
        return self.records


class MemoryPayments:
    def __init__(self, *sessions: PaymentSession) -> None:
        self.sessions = {s.session_id: s for s in sessions}

    def get(self, session_id: str) -> PaymentSession | None:
        return self.sessions.get(session_id)

    def mark_paid(self, session_id: str, now: datetime) -> PaymentSession | None:
        current = self.sessions.get(session_id)
        if current is None or current.status != "pending":
            return None
        self.sessions[session_id] = replace(current, status="paid", paid_at=now)
        return self.sessions[session_id]


def _pending_payment() -> PaymentSession:
    return PaymentSession(
        session_id=PAYMENT,
        amount_cents=4_000,
        description="Northbank credit card ending 4417 · arrangement PA-538281",
        status="pending",
        link_expires_at=datetime.now(UTC) + timedelta(hours=24),
    )


def _client(
    queue: FakeQueue | None = None,
    calls: FakeCalls | None = None,
    records: FakeRecords | None = None,
    payments: MemoryPayments | None = None,
) -> TestClient:
    app = create_demo_app(
        queue=queue or FakeQueue(QUEUE),
        calls=calls or FakeCalls(),
        records=records or FakeRecords(),
        payments=payments or MemoryPayments(),
        agent_id="agent_test",
    )
    return TestClient(app, base_url=BASE_URL, follow_redirects=False)


def _post_call(client: TestClient, account_id: str, **headers: str) -> Any:
    return client.post("/api/calls", json={"accountId": account_id}, headers=headers)


def test_console_page_should_only_allow_scripts_from_itself_and_connections_to_elevenlabs() -> None:
    response = _client().get("/")

    assert response.status_code == 200
    csp = response.headers["content-security-policy"]
    assert "script-src 'self'" in csp
    assert "connect-src 'self' https://api.elevenlabs.io wss://api.elevenlabs.io" in csp
    assert "frame-ancestors 'none'" in csp
    assert "unsafe-inline" not in csp
    assert response.headers["x-content-type-options"] == "nosniff"


def test_requests_addressed_to_other_host_names_should_be_rejected() -> None:
    response = _client().get("/api/queue", headers={"host": "attacker.example"})

    assert response.status_code == 400


def test_queue_should_come_from_the_contact_strategy_with_the_agent_link() -> None:
    response = _client().get("/api/queue")

    assert response.status_code == 200
    body = response.json()
    assert [e["accountId"] for e in body["queue"]["entries"]] == ["VR-1001", "VR-1004"]
    assert body["agent"]["dashboardUrl"] == "https://elevenlabs.io/app/agents/agents/agent_test"
    assert response.headers["cache-control"] == "no-store"


def test_queue_should_return_a_structured_503_when_the_contact_strategy_fails() -> None:
    response = _client(queue=FakeQueue(error="Could not reach the contact strategy")).get("/api/queue")

    assert response.status_code == 503
    error = response.json()["error"]
    assert error["code"] == "queue_unavailable"
    assert error["requestId"] == response.headers["x-request-id"]


def test_starting_a_call_should_mint_a_token_and_send_the_customer_and_initial_state() -> None:
    calls = FakeCalls()
    response = _post_call(_client(calls=calls), "VR-1001")

    assert response.status_code == 200
    body = response.json()
    assert body["conversationToken"] == "lk_token_123"
    assert body["userId"] == "VR-1001"
    assert body["dynamicVariables"] == {
        "account_id": "VR-1001",
        "customer_full_name": "Daniel Reyes",
        "customer_first_name": "Daniel",
        "channel": "phone",
        **INITIAL_CALL_STATE,
    }
    assert calls.participants == ["collector-console-VR-1001"]
    assert "sk_" not in response.text


def test_starting_a_call_should_be_refused_when_the_legal_checks_block_the_account() -> None:
    calls = FakeCalls()
    response = _post_call(_client(calls=calls), "VR-1004")

    assert response.status_code == 409
    assert response.json()["error"]["message"] == "Open dispute: no collection calls until the debt is verified"
    assert calls.participants == []


def test_starting_a_call_should_reject_unknown_or_malformed_accounts() -> None:
    client = _client()

    assert _post_call(client, "VR-9999").status_code == 404
    assert _post_call(client, "../etc").status_code == 400


def test_starting_a_call_should_return_502_when_elevenlabs_refuses_the_token() -> None:
    response = _post_call(_client(calls=FakeCalls(fail_token=True)), "VR-1001")

    assert response.status_code == 502
    assert response.json()["error"]["code"] == "token_failed"


def test_api_should_reject_requests_from_other_sites() -> None:
    client = _client()

    assert _post_call(client, "VR-1001", origin="https://attacker.example").status_code == 403
    assert _post_call(client, "VR-1001", **{"sec-fetch-site": "cross-site"}).status_code == 403
    assert client.get("/api/queue", headers={"sec-fetch-site": "same-site"}).status_code == 403
    assert _post_call(client, "VR-1001", origin=BASE_URL, **{"sec-fetch-site": "same-origin"}).status_code == 200


def test_api_should_only_accept_json_bodies() -> None:
    response = _client().post(
        "/api/calls", content="accountId=VR-1001", headers={"content-type": "application/x-www-form-urlencoded"}
    )

    assert response.status_code == 415


def test_call_records_should_validate_the_conversation_id() -> None:
    client = _client(records=FakeRecords({"verified": True}))

    assert client.get(f"/api/calls/{CONVERSATION}/records").json() == {"records": {"verified": True}}
    assert client.get("/api/calls/not-a-conversation/records").status_code == 400


def test_call_records_should_pass_the_called_account_for_the_crm_lookup() -> None:
    records = FakeRecords({"crm": {"outcome": "arrangement"}})
    client = _client(records=records)

    assert client.get(f"/api/calls/{CONVERSATION}/records?accountId=VR-1001").status_code == 200
    assert records.requests == [(CONVERSATION, "VR-1001")]
    assert client.get(f"/api/calls/{CONVERSATION}/records?accountId=../x").status_code == 400


def test_call_analysis_should_return_null_until_elevenlabs_has_the_conversation() -> None:
    assert _client().get(f"/api/calls/{CONVERSATION}/analysis").json() == {"conversation": None}


def test_checkout_should_still_be_served_next_to_the_console() -> None:
    client = _client(payments=MemoryPayments(_pending_payment()))

    assert "$40.00" in client.get(f"/pay/{PAYMENT}").text
    assert client.post(f"/pay/{PAYMENT}").status_code == 303
    assert "Payment received" in client.get(f"/pay/{PAYMENT}").text


def test_sdk_bundle_should_be_served_as_javascript(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bundle = tmp_path / "lib.iife.js"
    bundle.write_text("var ElevenLabsClient = {};", encoding="utf-8")
    monkeypatch.setattr(console_app, "SDK_BUNDLE", bundle)

    response = _client().get("/vendor/elevenlabs-client.js")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/javascript")


def test_sdk_worklets_should_be_served_only_from_the_allowed_list(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "dist").mkdir()
    (tmp_path / "worklets").mkdir()
    (tmp_path / "worklets" / "rawAudioProcessor.js").write_text("registerProcessor('raw', class {});", encoding="utf-8")
    monkeypatch.setattr(console_app, "SDK_BUNDLE", tmp_path / "dist" / "lib.iife.js")
    client = _client()

    response = client.get("/vendor/worklets/rawAudioProcessor.js")

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/javascript")
    assert client.get("/vendor/worklets/..%2Fpackage.json").status_code == 404
    assert client.get("/vendor/worklets/scribeAudioProcessor.js").status_code == 404


def test_summarize_session_should_report_the_arrangement_and_the_live_payment_status() -> None:
    item = {
        "verification": {"status": "verified", "failedAttempts": Decimal(0)},
        "collectionPaused": False,
        "escalations": [],
        "arrangement": {
            "confirmationNumber": "PA-538281",
            "planType": "discounted_plan",
            "firstPayment": {"dueDate": "2026-11-13", "amountCents": Decimal(4000)},
            "installments": [{"dueDate": "2026-11-20", "amountCents": Decimal(5000)}] * 18,
            "cadence": "biweekly",
            "totalCents": Decimal(96000),
            "discountPct": Decimal(20),
            "emailedAt": "2026-11-13T15:40:00Z",
        },
        "payment": {"sessionId": PAYMENT, "amountCents": Decimal(4000), "status": "pending"},
    }
    payments = MemoryPayments(_pending_payment())
    payments.mark_paid(PAYMENT, NOW)

    summary = summarize_session(item, payments)

    assert summary["verified"] is True
    assert summary["arrangement"] == {
        "confirmationNumber": "PA-538281",
        "planType": "discounted_plan",
        "firstPayment": "$40.00",
        "installments": 18,
        "installmentAmount": "$50.00",
        "cadence": "biweekly",
        "total": "$960.00",
        "discountPct": 20,
        "emailed": True,
    }
    assert summary["payment"] == {"amount": "$40.00", "status": "paid", "paidAt": NOW.isoformat()}


def test_summarize_conversation_should_report_the_strategy_and_include_analysis_only_when_done() -> None:
    turns = [{"agent_metadata": {"workflow_node_id": node}} for node in ("verification", "verification", "disclosure")]
    turns += [{"agent_metadata": {"workflow_node_id": "rebuild_commitment"}}, {"role": "user"}]
    data = {
        "conversation_id": CONVERSATION,
        "status": "done",
        "metadata": {"call_duration_secs": 312, "termination_reason": "end_call tool was called."},
        "transcript": turns,
        "analysis": {
            "call_successful": "success",
            "call_summary_title": "Discounted payment plan",
            "transcript_summary": "Daniel agreed to a plan.",
            "data_collection_results": {"strategy_chosen": {"value": "rebuild_commitment", "rationale": "..."}},
            "evaluation_criteria_results": {"no_undue_pressure": {"result": "success", "rationale": "Polite."}},
        },
    }

    summary = summarize_conversation(data)

    assert workflow_path(turns) == ["verification", "disclosure", "rebuild_commitment"]
    assert summary["strategy"] == "rebuild_commitment"
    assert summary["analysis"]["dataCollection"] == {"strategy_chosen": "rebuild_commitment"}
    assert summary["analysis"]["evaluation"] == [
        {"id": "no_undue_pressure", "result": "success", "rationale": "Polite."}
    ]
    assert summarize_conversation({**data, "status": "processing"})["analysis"] is None


def test_queue_clock_should_move_only_the_time_of_day_in_eastern_time() -> None:
    assert queue_clock(None) is None
    assert queue_clock(time(10, 30), now=lambda: datetime(2026, 11, 14, 2, 0, tzinfo=UTC)) == datetime(
        2026, 11, 13, 15, 30, tzinfo=UTC
    )


class _Payload:
    def __init__(self, body: dict[str, Any]) -> None:
        self._body = json.dumps(body).encode()

    def read(self) -> bytes:
        return self._body


class _StubLambda:
    def __init__(self, body: dict[str, Any], function_error: str | None = None) -> None:
        self.body, self.function_error, self.payloads = body, function_error, []

    def invoke(self, FunctionName: str, Payload: bytes) -> dict[str, Any]:
        self.payloads.append(json.loads(Payload))
        response: dict[str, Any] = {"StatusCode": 200, "Payload": _Payload(self.body)}
        if self.function_error:
            response["FunctionError"] = self.function_error
        return response


def _lambda_client(stub: _StubLambda, as_of: datetime | None = None) -> LambdaQueueClient:
    client = LambdaQueueClient("fn", "us-east-1", as_of=lambda: as_of)
    client._client = stub  # type: ignore[assignment]
    return client


def test_lambda_queue_client_should_send_the_queue_time_and_return_the_queue() -> None:
    stub = _StubLambda({"queue": QUEUE})

    assert _lambda_client(stub, as_of=NOW).fetch() == QUEUE
    assert stub.payloads == [{"asOf": NOW.isoformat()}]


def test_lambda_queue_client_should_raise_when_the_function_fails_or_rejects_the_request() -> None:
    with pytest.raises(QueueUnavailable, match="boom"):
        _lambda_client(_StubLambda({"errorMessage": "boom"}, function_error="Unhandled")).fetch()
    with pytest.raises(QueueUnavailable, match="asOf must be"):
        _lambda_client(_StubLambda({"error": {"code": "invalid_as_of", "message": "asOf must be ISO"}})).fetch()
