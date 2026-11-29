"""Simulated checkout sessions, stored by the backend in DynamoDB (pk = PAYMENT#<session id>, sk = STATE)."""

import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any, Final, Protocol

import boto3
from botocore.exceptions import ClientError

SESSION_ID: Final = re.compile(r"^cs_mock_[A-Za-z0-9_-]{10,200}$")


@dataclass(frozen=True)
class PaymentSession:
    session_id: str
    amount_cents: int
    description: str
    status: str
    link_expires_at: datetime
    paid_at: datetime | None = None

    def is_expired(self, now: datetime) -> bool:
        return self.status == "pending" and self.link_expires_at < now


class PaymentRepository(Protocol):
    def get(self, session_id: str) -> PaymentSession | None: ...

    def mark_paid(self, session_id: str, now: datetime) -> PaymentSession | None:
        """Marks a pending session as paid. Returns None if it does not exist or is no longer pending."""
        ...


def _parse_time(value: Any) -> datetime:
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _link_expiry(item: dict[str, Any]) -> datetime:
    if item.get("linkExpiresAt"):
        return _parse_time(item["linkExpiresAt"])
    # Sessions written before the field existed: links lasted a day.
    return _parse_time(item["createdAt"]) + timedelta(days=1)


def _from_item(item: dict[str, Any]) -> PaymentSession:
    amount = item["amountCents"]
    return PaymentSession(
        session_id=str(item["sessionId"]),
        amount_cents=int(amount if isinstance(amount, int | Decimal) else Decimal(str(amount))),
        description=str(item.get("description", "")),
        status=str(item["status"]),
        link_expires_at=_link_expiry(item),
        paid_at=_parse_time(item["paidAt"]) if item.get("paidAt") else None,
    )


class DynamoPaymentRepository:
    def __init__(self, table_name: str, region: str) -> None:
        self._table = boto3.resource("dynamodb", region_name=region).Table(table_name)

    @staticmethod
    def _key(session_id: str) -> dict[str, str]:
        return {"pk": f"PAYMENT#{session_id}", "sk": "STATE"}

    def get(self, session_id: str) -> PaymentSession | None:
        item = self._table.get_item(Key=self._key(session_id)).get("Item")
        return _from_item(item) if item else None

    def mark_paid(self, session_id: str, now: datetime) -> PaymentSession | None:
        try:
            result = self._table.update_item(
                Key=self._key(session_id),
                UpdateExpression="SET #s = :paid, paidAt = :now",
                ConditionExpression="attribute_exists(pk) AND #s = :pending",
                ExpressionAttributeNames={"#s": "status"},
                ExpressionAttributeValues={
                    ":paid": "paid",
                    ":pending": "pending",
                    ":now": now.astimezone(UTC).isoformat(),
                },
                ReturnValues="ALL_NEW",
            )
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
                return None
            raise
        return _from_item(result["Attributes"])
