"""Local demo server: the collector console and the simulated checkout, on 127.0.0.1 only.

    source ~/.aws/ab2 && cd agent && uv run vela-demo            # http://127.0.0.1:4173
    uv run vela-demo --queue-time 10:30                          # rehearse outside calling hours

The console shows the call queue ranked by Vela's contact strategy, with what the portfolio core and the CRM know
about each customer. The collector picks a customer and starts the call with Sofia; the browser plays the
customer's phone. In production the same click hands the call to the dialer (ElevenLabs batch calls over Twilio
or SIP), and the console sits behind the company's single sign-on.
"""

import argparse
import logging
import sys
import uuid
from datetime import time
from pathlib import Path
from typing import Any, Final

import uvicorn
from elevenlabs import ElevenLabs
from elevenlabs.core.api_error import ApiError
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.middleware.base import RequestResponseEndpoint
from starlette.middleware.trustedhost import TrustedHostMiddleware

from vela_agent.checkout.app import HOST, PORT, checkout_router
from vela_agent.checkout.payments import DynamoPaymentRepository, PaymentRepository
from vela_agent.console.calls import (
    ACCOUNT_ID,
    CONVERSATION_ID,
    CallRecords,
    ConversationApi,
    DynamoCallRecords,
    ElevenLabsCalls,
    call_variables,
    summarize_conversation,
)
from vela_agent.console.crm_log import DynamoCrmLog
from vela_agent.console.queue import READY, LambdaQueueClient, QueueClient, QueueUnavailable, find_entry, queue_clock
from vela_agent.environment import REPO_ROOT, ConfigError, elevenlabs_api_key, load_stack_outputs
from vela_agent.state import DeployState

STATIC_DIR: Final = Path(__file__).parent / "static"
SDK_BUNDLE: Final = REPO_ROOT / "node_modules" / "@elevenlabs" / "client" / "dist" / "lib.iife.js"
SDK_WORKLETS: Final = frozenset({"rawAudioProcessor.js", "audioConcatProcessor.js"})
# DNS-rebinding protection: only requests addressed to the loopback names are served.
ALLOWED_HOSTS: Final = ["127.0.0.1", "localhost"]
ALLOWED_ORIGINS: Final = frozenset({f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"})
ELEVENLABS_ORIGINS: Final = (
    "https://api.elevenlabs.io wss://api.elevenlabs.io https://*.elevenlabs.io wss://*.elevenlabs.io"
)
CONSOLE_HEADERS: Final = {
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
        f"connect-src 'self' {ELEVENLABS_ORIGINS}; media-src 'self' blob:; "
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    ),
    "Permissions-Policy": "microphone=(self), camera=(), geolocation=()",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
}
AGENT_DASHBOARD: Final = "https://elevenlabs.io/app/agents/agents/{agent_id}"

log = logging.getLogger("vela.console")


class CallRequest(BaseModel):
    account_id: str = Field(alias="accountId", max_length=16)


def _error(status: int, code: str, message: str, request: Request, **extra: Any) -> JSONResponse:
    request_id = getattr(request.state, "request_id", "")
    return JSONResponse(
        {"error": {"code": code, "message": message, "requestId": request_id, **extra}}, status_code=status
    )


def create_demo_app(
    *,
    queue: QueueClient,
    calls: ConversationApi,
    records: CallRecords,
    payments: PaymentRepository,
    agent_id: str,
    queue_time_label: str | None = None,
) -> FastAPI:
    app = FastAPI(title="Vela Recovery collector console", docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=ALLOWED_HOSTS)

    @app.middleware("http")
    async def same_origin_api(request: Request, call_next: RequestResponseEndpoint) -> Response:
        request.state.request_id = uuid.uuid4().hex[:12]
        if request.url.path.startswith("/api/"):
            # Only the console page may call the API: no other site open in the browser can trigger calls.
            fetch_site = request.headers.get("sec-fetch-site")
            origin = request.headers.get("origin")
            if (fetch_site is not None and fetch_site not in ("same-origin", "none")) or (
                origin is not None and origin not in ALLOWED_ORIGINS
            ):
                return _error(403, "cross_origin", "The console API only accepts requests from the console.", request)
            content_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
            if request.method == "POST" and content_type != "application/json":
                return _error(415, "unsupported_media_type", "Send a JSON body.", request)
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers["X-Request-Id"] = request.state.request_id
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/", response_class=FileResponse)
    def console() -> FileResponse:
        return FileResponse(STATIC_DIR / "console.html", media_type="text/html", headers=CONSOLE_HEADERS)

    @app.get("/vendor/elevenlabs-client.js", response_model=None)
    def sdk_bundle(request: Request) -> Response:
        if not SDK_BUNDLE.exists():
            return _error(
                500, "sdk_missing", "Run `npm ci` at the repository root to install @elevenlabs/client.", request
            )
        return FileResponse(SDK_BUNDLE, media_type="text/javascript", headers={"Cache-Control": "max-age=3600"})

    @app.get("/vendor/worklets/{name}", response_model=None)
    def sdk_worklet(name: str, request: Request) -> Response:
        # The SDK's audio worklets, from the same installed version as the bundle (no blob: scripts in the CSP).
        if name not in SDK_WORKLETS:
            return _error(404, "not_found", "Unknown worklet.", request)
        path = SDK_BUNDLE.parents[1] / "worklets" / name
        if not path.exists():
            return _error(
                500, "sdk_missing", "Run `npm ci` at the repository root to install @elevenlabs/client.", request
            )
        return FileResponse(path, media_type="text/javascript", headers={"Cache-Control": "max-age=3600"})

    @app.get("/api/queue", response_model=None)
    def get_queue(request: Request) -> Response:
        try:
            current = queue.fetch()
        except QueueUnavailable as error:
            log.error("Queue unavailable: %s", error)
            return _error(503, "queue_unavailable", str(error), request)
        return JSONResponse(
            {
                "queue": current,
                "agent": {"id": agent_id, "dashboardUrl": AGENT_DASHBOARD.format(agent_id=agent_id)},
                "queueTimeOverride": queue_time_label,
            }
        )

    @app.post("/api/calls", response_model=None)
    def start_call(body: CallRequest, request: Request) -> Response:
        account_id = body.account_id.strip().upper()
        if not ACCOUNT_ID.match(account_id):
            return _error(400, "invalid_account_id", "accountId must look like VR-1001.", request)
        try:
            entry = find_entry(queue.fetch(), account_id)
        except QueueUnavailable as error:
            log.error("Queue unavailable: %s", error)
            return _error(503, "queue_unavailable", str(error), request)
        if entry is None:
            return _error(404, "account_not_in_queue", f"{account_id} is not in today's queue.", request)
        if entry.get("status") != READY:
            # The legal checks gate the call here too, not only in the page.
            return _error(
                409,
                "not_callable_now",
                entry.get("blockedReason") or "This account cannot be called now.",
                request,
                nextAttempt=entry.get("nextAttempt"),
            )
        try:
            token = calls.conversation_token(participant_name=f"collector-console-{account_id}")
        except ApiError as error:
            log.error("ElevenLabs token request failed for %s: HTTP %s", account_id, error.status_code)
            return _error(502, "token_failed", "ElevenLabs did not issue a conversation token.", request)
        log.info("Call started from the console for %s", account_id)
        return JSONResponse(
            {"conversationToken": token, "dynamicVariables": call_variables(entry), "userId": account_id}
        )

    @app.get("/api/calls/{conversation_id}/records", response_model=None)
    def call_records(conversation_id: str, request: Request, accountId: str | None = None) -> Response:
        if not CONVERSATION_ID.match(conversation_id):
            return _error(400, "invalid_conversation_id", "Malformed conversation id.", request)
        if accountId is not None and not ACCOUNT_ID.match(accountId):
            return _error(400, "invalid_account_id", "accountId must look like VR-1001.", request)
        return JSONResponse({"records": records.get(conversation_id, accountId)})

    @app.get("/api/calls/{conversation_id}/analysis", response_model=None)
    def call_analysis(conversation_id: str, request: Request) -> Response:
        if not CONVERSATION_ID.match(conversation_id):
            return _error(400, "invalid_conversation_id", "Malformed conversation id.", request)
        try:
            data = calls.conversation(conversation_id)
        except ApiError as error:
            log.error("ElevenLabs conversation read failed: HTTP %s", error.status_code)
            return _error(502, "conversation_unavailable", "Could not read the conversation from ElevenLabs.", request)
        return JSONResponse({"conversation": summarize_conversation(data) if data else None})

    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    app.include_router(checkout_router(payments))
    return app


def _queue_time(value: str) -> time:
    try:
        return time.fromisoformat(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("use HH:MM, e.g. 10:30") from error


def _time_label(value: time) -> str:
    hour = value.hour % 12 or 12
    return f"{hour}:{value.minute:02d} {'AM' if value.hour < 12 else 'PM'} ET"


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="vela-demo", description="Collector console and simulated checkout on http://127.0.0.1:4173"
    )
    parser.add_argument(
        "--queue-time",
        type=_queue_time,
        help="Build the call queue as of this time today, Eastern (HH:MM). For rehearsals outside calling hours.",
    )
    parser.add_argument(
        "--reset",
        action="store_true",
        help="Delete the calls earlier runs wrote to the CRM, so the queue starts from the seed data.",
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        outputs = load_stack_outputs()
        if not outputs.contact_strategy_function:
            raise ConfigError("The stack has no contact strategy yet. Redeploy the backend: npm run infra:deploy")
        agent_id = DeployState.load().agent_id
        if not agent_id:
            raise ConfigError("No agent id in .elevenlabs-state.json. Deploy the agent first: uv run vela-deploy")
        api_key = elevenlabs_api_key()
    except ConfigError as error:
        log.error("%s", error)
        sys.exit(1)

    queue_time: time | None = args.queue_time
    payments = DynamoPaymentRepository(outputs.table_name, outputs.region)
    queue = LambdaQueueClient(outputs.contact_strategy_function, outputs.region, as_of=lambda: queue_clock(queue_time))
    crm = DynamoCrmLog(outputs.table_name, outputs.region)
    try:
        accounts = [entry["accountId"] for entry in queue.fetch()["entries"]]
    except QueueUnavailable as error:
        log.error("%s", error)
        sys.exit(1)
    if args.reset:
        log.info("Cleared %s call(s) that earlier runs wrote to the CRM.", crm.clear(accounts))
    elif recorded := crm.count(accounts):
        log.info("The CRM has %s call(s) from earlier runs. Start with --reset for a clean queue.", recorded)
    app = create_demo_app(
        queue=queue,
        calls=ElevenLabsCalls(ElevenLabs(api_key=api_key), agent_id),
        records=DynamoCallRecords(outputs.table_name, outputs.region, payments, crm),
        payments=payments,
        agent_id=agent_id,
        queue_time_label=_time_label(queue_time) if queue_time else None,
    )
    log.info("Collector console on http://%s:%s (loopback only)", HOST, PORT)
    uvicorn.run(app, host=HOST, port=PORT, log_level="warning")


if __name__ == "__main__":
    main()
