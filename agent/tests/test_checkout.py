from dataclasses import replace
from datetime import UTC, datetime, timedelta

from fastapi.testclient import TestClient

from vela_agent.checkout.app import HOST, create_app
from vela_agent.checkout.payments import PaymentSession

NOW = datetime(2026, 11, 11, 15, 0, tzinfo=UTC)
SESSION = "cs_mock_zHG2kjrAF7NtJNv8QVuAlg"


class MemoryRepository:
    def __init__(self, *sessions: PaymentSession) -> None:
        self.sessions = {s.session_id: s for s in sessions}
        self.paid_calls = 0

    def get(self, session_id: str) -> PaymentSession | None:
        return self.sessions.get(session_id)

    def mark_paid(self, session_id: str, now: datetime) -> PaymentSession | None:
        current = self.sessions.get(session_id)
        if current is None or current.status != "pending":
            return None
        self.paid_calls += 1
        self.sessions[session_id] = replace(current, status="paid", paid_at=now)
        return self.sessions[session_id]


def _pending(expires_in: timedelta = timedelta(hours=24)) -> PaymentSession:
    return PaymentSession(
        session_id=SESSION,
        amount_cents=4_000,
        description="Northbank credit card ending 4417 · arrangement PA-538281",
        status="pending",
        link_expires_at=NOW + expires_in,
    )


def _client(repository: MemoryRepository) -> TestClient:
    return TestClient(create_app(repository, now=lambda: NOW), follow_redirects=False)


def test_checkout_should_listen_on_loopback_only() -> None:
    assert HOST == "127.0.0.1"


def test_checkout_page_should_show_the_amount_due_today_and_a_pay_button() -> None:
    response = _client(MemoryRepository(_pending())).get(f"/pay/{SESSION}")

    assert response.status_code == 200
    assert "$40.00" in response.text
    assert f"action='/pay/{SESSION}'" in response.text
    assert "No card is charged" in response.text
    assert "frame-ancestors 'none'" in response.headers["content-security-policy"]


def test_paying_should_mark_the_session_paid_once_and_redirect_to_the_receipt() -> None:
    repository = MemoryRepository(_pending())
    client = _client(repository)

    first = client.post(f"/pay/{SESSION}")
    second = client.post(f"/pay/{SESSION}")

    assert first.status_code == 303
    assert first.headers["location"] == f"/pay/{SESSION}"
    assert second.status_code == 303
    assert repository.paid_calls == 1
    assert "Payment received" in client.get(f"/pay/{SESSION}").text


def test_expired_links_should_not_accept_payments() -> None:
    repository = MemoryRepository(_pending(expires_in=timedelta(minutes=-1)))
    client = _client(repository)

    assert client.get(f"/pay/{SESSION}").status_code == 410
    client.post(f"/pay/{SESSION}")
    assert repository.paid_calls == 0


def test_unknown_or_malformed_session_ids_should_return_not_found() -> None:
    client = _client(MemoryRepository(_pending()))

    assert client.get("/pay/cs_mock_doesnotexist123").status_code == 404
    assert client.get("/pay/not-a-session").status_code == 404
    assert client.post("/pay/not-a-session").status_code == 404
