"""Simulated checkout: the page the payment link in the agreement email opens.

It is served by the local demo server (`uv run vela-demo`, see vela_agent.console.app) on 127.0.0.1 only, so
nothing is reachable from other machines. Paying marks the payment as paid in DynamoDB, where the
check_payment_status tool reads it. In production this page is Stripe Checkout.
"""

import logging
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Final

from fastapi import APIRouter, FastAPI
from fastapi.responses import HTMLResponse, RedirectResponse

from vela_agent.checkout.pages import checkout_page, message_page, paid_page
from vela_agent.checkout.payments import SESSION_ID, PaymentRepository

HOST: Final = "127.0.0.1"  # Loopback only. Never change this to 0.0.0.0.
PORT: Final = 4173
# Checkout pages run no scripts and load nothing from elsewhere.
SECURITY_HEADERS: Final = {
    "Content-Security-Policy": (
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"
    ),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
}

log = logging.getLogger("vela.checkout")


def _html(body: str, status_code: int = 200) -> HTMLResponse:
    return HTMLResponse(body, status_code=status_code, headers=SECURITY_HEADERS)


def checkout_router(
    repository: PaymentRepository, now: Callable[[], datetime] = lambda: datetime.now(UTC)
) -> APIRouter:
    router = APIRouter()
    not_found = message_page("Payment link not found", "This payment link is not valid. Check the link in your email.")

    @router.get("/pay/{session_id}", response_class=HTMLResponse)
    def show(session_id: str) -> HTMLResponse:
        payment = repository.get(session_id) if SESSION_ID.match(session_id) else None
        if payment is None:
            return _html(not_found, 404)
        if payment.status == "paid":
            return _html(paid_page(payment))
        if payment.is_expired(now()):
            return _html(
                message_page("This payment link has expired", "Call us at 1-800-555-0199 for a new link."), 410
            )
        return _html(checkout_page(payment))

    @router.post("/pay/{session_id}", response_model=None)
    def pay(session_id: str) -> HTMLResponse | RedirectResponse:
        payment = repository.get(session_id) if SESSION_ID.match(session_id) else None
        if payment is None:
            return _html(not_found, 404)
        if payment.status == "pending" and not payment.is_expired(now()):
            updated = repository.mark_paid(session_id, now())
            if updated is not None:
                log.info("Simulated payment completed for %s", session_id)
        # Post/redirect/get: a refresh never submits twice, and the page shows the stored status.
        return RedirectResponse(f"/pay/{session_id}", status_code=303)

    return router


def create_app(repository: PaymentRepository, now: Callable[[], datetime] = lambda: datetime.now(UTC)) -> FastAPI:
    """The checkout on its own (used by its tests). The demo server mounts the same router next to the console."""
    app = FastAPI(title="Vela Recovery demo checkout", docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/", response_class=HTMLResponse)
    def index() -> HTMLResponse:
        return _html(message_page("Vela Recovery", "Open the secure payment link from your agreement email."))

    app.include_router(checkout_router(repository, now))
    return app
