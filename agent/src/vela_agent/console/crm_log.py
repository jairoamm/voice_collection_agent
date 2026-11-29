"""The CRM call log in DynamoDB (pk CRM#<account id>, sk CALL#<started at>#<conversation id>).

The post-call webhook writes one record per call. The console reads it to show that the call reached the CRM, and
clears it with `vela-demo --reset`, so every rehearsal starts from the same queue.
"""

from collections.abc import Iterable
from typing import Any

import boto3
from boto3.dynamodb.conditions import Key


class DynamoCrmLog:
    def __init__(self, table_name: str, region: str) -> None:
        self._table = boto3.resource("dynamodb", region_name=region).Table(table_name)

    def _records(self, account_id: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        query: dict[str, Any] = {
            "KeyConditionExpression": Key("pk").eq(f"CRM#{account_id}") & Key("sk").begins_with("CALL#")
        }
        while True:
            page = self._table.query(**query)
            items.extend(page.get("Items", []))
            if "LastEvaluatedKey" not in page:
                return items
            query["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    def find(self, account_id: str, conversation_id: str) -> dict[str, Any] | None:
        """What the post-call webhook recorded for this call, once it has arrived."""
        record = next((i for i in self._records(account_id) if i.get("conversationId") == conversation_id), None)
        if record is None:
            return None
        return {"outcome": record.get("outcome"), "recordedAt": record.get("recordedAt")}

    def count(self, account_ids: Iterable[str]) -> int:
        return sum(len(self._records(account_id)) for account_id in account_ids)

    def clear(self, account_ids: Iterable[str]) -> int:
        """Deletes every recorded call of these accounts. Returns how many were deleted."""
        deleted = 0
        with self._table.batch_writer() as batch:
            for account_id in account_ids:
                for item in self._records(account_id):
                    batch.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
                    deleted += 1
        return deleted
