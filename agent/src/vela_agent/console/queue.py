"""The call queue, read from Vela's contact strategy Lambda with the operator's IAM credentials.

The function has no HTTP route: invoking it needs lambda:InvokeFunction in this AWS account, so the console adds
nothing reachable from the internet.
"""

import json
from collections.abc import Callable
from datetime import UTC, datetime, time
from typing import Any, Final, Protocol
from zoneinfo import ZoneInfo

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from vela_agent.constants import AGENCY_TIME_ZONE

Queue = dict[str, Any]
QueueEntry = dict[str, Any]

READY: Final = "ready"


class QueueUnavailable(RuntimeError):
    """The contact strategy could not build the queue; the message says why."""


class QueueClient(Protocol):
    def fetch(self) -> Queue: ...


def queue_clock(queue_time: time | None, now: Callable[[], datetime] = lambda: datetime.now(UTC)) -> datetime | None:
    """Today at `queue_time` in the agency's time zone, or None for the real time.

    For rehearsals outside calling hours: the queue's legal checks then run as of that time of day. Calls, tools
    and payments always use the real clock.
    """
    if queue_time is None:
        return None
    local_now = now().astimezone(ZoneInfo(AGENCY_TIME_ZONE))
    return local_now.replace(hour=queue_time.hour, minute=queue_time.minute, second=0, microsecond=0).astimezone(UTC)


class LambdaQueueClient:
    def __init__(self, function_name: str, region: str, as_of: Callable[[], datetime | None] = lambda: None) -> None:
        self._function_name = function_name
        self._as_of = as_of
        self._client = boto3.client("lambda", region_name=region)

    def fetch(self) -> Queue:
        as_of = self._as_of()
        payload = {"asOf": as_of.isoformat()} if as_of else {}
        try:
            response = self._client.invoke(FunctionName=self._function_name, Payload=json.dumps(payload).encode())
            body = json.loads(response["Payload"].read() or b"{}")
        except (BotoCoreError, ClientError) as error:
            raise QueueUnavailable(f"Could not reach the contact strategy: {error}") from error
        if response.get("FunctionError"):
            raise QueueUnavailable(f"The contact strategy failed: {body.get('errorMessage', 'unknown error')}")
        if isinstance(body.get("error"), dict):
            raise QueueUnavailable(f"The contact strategy rejected the request: {body['error'].get('message')}")
        queue = body.get("queue")
        if not isinstance(queue, dict) or not isinstance(queue.get("entries"), list):
            raise QueueUnavailable("The contact strategy returned an unexpected response.")
        return queue


def find_entry(queue: Queue, account_id: str) -> QueueEntry | None:
    return next((entry for entry in queue["entries"] if entry.get("accountId") == account_id), None)
