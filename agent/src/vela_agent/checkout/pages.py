"""HTML for the simulated checkout. Plain server-rendered pages: no scripts, nothing loaded from elsewhere."""

from html import escape

from vela_agent.checkout.payments import PaymentSession

STYLE = """
body{margin:0;background:#f3f5f9;color:#1a1a1a;
font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
.wrap{max-width:440px;margin:48px auto;padding:0 16px}
.brand{font-weight:700;font-size:20px;color:#1f4fd8;margin-bottom:16px}
.card{background:#fff;border-radius:14px;box-shadow:0 6px 24px rgba(20,40,90,.08);padding:28px}
.muted{color:#5b6475;font-size:14px}
.amount{font-size:40px;font-weight:700;margin:6px 0 2px}
label{display:block;font-size:13px;color:#5b6475;margin:14px 0 6px}
.field{border:1px solid #d6dbe5;border-radius:8px;padding:11px 12px;font-size:15px;background:#f9fafc;color:#5b6475}
.row{display:flex;gap:10px}.row>div{flex:1}
button{width:100%;margin-top:22px;padding:14px;border:0;border-radius:8px;background:#1f4fd8;color:#fff;font-size:16px;font-weight:600;cursor:pointer}
.ok{font-size:44px;color:#14804a}
.banner{margin-top:16px;padding:10px 12px;border-radius:8px;background:#fff7e6;color:#8a5a00;font-size:13px}
"""

DEMO_NOTE = "Simulated checkout for the Vela Recovery demo. No card is charged."


def _usd(cents: int) -> str:
    return f"${cents / 100:,.2f}"


def _page(title: str, body: str) -> str:
    return (
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        f"<title>{escape(title)}</title><style>{STYLE}</style></head>"
        f"<body><div class='wrap'><div class='brand'>Vela Recovery · Secure payment</div>{body}"
        f"<div class='banner'>{escape(DEMO_NOTE)}</div></div></body></html>"
    )


def checkout_page(payment: PaymentSession) -> str:
    amount = _usd(payment.amount_cents)
    return _page(
        f"Pay {amount}",
        "<div class='card'>"
        "<div class='muted'>Amount due today</div>"
        f"<div class='amount'>{escape(amount)}</div>"
        f"<div class='muted'>{escape(payment.description)}</div>"
        "<label>Card number</label><div class='field'>4242 4242 4242 4242</div>"
        "<div class='row'><div><label>Expiry</label><div class='field'>12 / 30</div></div>"
        "<div><label>CVC</label><div class='field'>123</div></div></div>"
        f"<form method='post' action='/pay/{escape(payment.session_id)}'>"
        f"<button type='submit'>Pay {escape(amount)}</button></form>"
        "</div>",
    )


def paid_page(payment: PaymentSession) -> str:
    return _page(
        "Payment received",
        "<div class='card'><div class='ok'>✓</div>"
        f"<div class='amount'>{escape(_usd(payment.amount_cents))}</div>"
        "<p><strong>Payment received.</strong> Thank you. You can go back to your call.</p>"
        f"<div class='muted'>{escape(payment.description)}</div></div>",
    )


def message_page(title: str, message: str) -> str:
    return _page(
        title, f"<div class='card'><p><strong>{escape(title)}</strong></p><p class='muted'>{escape(message)}</p></div>"
    )
