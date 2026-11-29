from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from vela_agent.agent_config import AgentResources, agent_payload
from vela_agent.environment import ConfigError
from vela_agent.webhooks import SECRET_KEY, WEBHOOK_NAME, ensure_post_call_webhook, webhook_override

URL = "https://api.example.test/v1/webhooks/elevenlabs"


class FakeSecret:
    def __init__(self, values: dict[str, str] | None = None) -> None:
        self.values = dict(values or {})

    def read(self) -> dict[str, str]:
        return dict(self.values)

    def merge(self, values: dict[str, str]) -> list[str]:
        self.values.update(values)
        return list(values)


def _webhook(webhook_id: str, url: str = URL, name: str = WEBHOOK_NAME) -> SimpleNamespace:
    return SimpleNamespace(webhook_id=webhook_id, webhook_url=url, name=name)


def _client(*existing: SimpleNamespace, secret: str | None = "wsec_new") -> MagicMock:
    client = MagicMock()
    client.webhooks.list.return_value = SimpleNamespace(webhooks=list(existing))
    client.webhooks.create.return_value = SimpleNamespace(webhook_id="wh_new", webhook_secret=secret)
    return client


def test_should_create_an_hmac_webhook_and_store_its_secret_in_aws() -> None:
    client, secret = _client(), FakeSecret()

    assert ensure_post_call_webhook(client, None, secret, URL) == "wh_new"

    client.webhooks.create.assert_called_once_with(
        settings={"auth_type": "hmac", "name": WEBHOOK_NAME, "webhook_url": URL}
    )
    assert secret.values[SECRET_KEY] == "wsec_new"
    client.webhooks.update.assert_called_once_with("wh_new", is_disabled=False, name=WEBHOOK_NAME, retry_enabled=True)


def test_should_keep_the_existing_webhook_when_its_secret_is_in_aws() -> None:
    client, secret = _client(_webhook("wh_1")), FakeSecret({SECRET_KEY: "wsec_old"})

    assert ensure_post_call_webhook(client, "wh_1", secret, URL) == "wh_1"

    client.webhooks.create.assert_not_called()
    client.webhooks.delete.assert_not_called()
    assert secret.values[SECRET_KEY] == "wsec_old"


def test_should_replace_the_webhook_when_the_secret_was_lost_or_the_url_changed() -> None:
    lost = _client(_webhook("wh_1"))
    assert ensure_post_call_webhook(lost, "wh_1", FakeSecret(), URL) == "wh_new"
    lost.webhooks.delete.assert_called_once_with("wh_1")

    moved = _client(_webhook("wh_1", url="https://old.example.test/hook"))
    assert ensure_post_call_webhook(moved, "wh_1", FakeSecret({SECRET_KEY: "wsec_old"}), URL) == "wh_new"
    moved.webhooks.delete.assert_called_once_with("wh_1")


def test_should_remove_copies_left_by_a_failed_deploy_and_leave_other_webhooks_alone() -> None:
    client = _client(_webhook("wh_orphan"), _webhook("wh_other", name="Someone else's webhook"))

    ensure_post_call_webhook(client, None, FakeSecret(), URL)

    client.webhooks.delete.assert_called_once_with("wh_orphan")


def test_should_fail_when_elevenlabs_returns_no_secret() -> None:
    with pytest.raises(ConfigError, match="signing secret"):
        ensure_post_call_webhook(_client(secret=None), None, FakeSecret(), URL)


def test_agent_should_send_only_analysis_and_metadata_to_the_webhook() -> None:
    override = webhook_override("wh_1")["webhooks"]

    assert override == {
        "post_call_webhook_id": "wh_1",
        "events": ["transcript"],
        "transcript_format": "json",
        "exclude_transcript": True,
    }


def test_agent_payload_should_point_to_the_webhook_only_once_it_exists() -> None:
    base = {"mcp_server_id": "mcp_1", "kb_folder_id": "kb_1", "payment_status_tool_id": "tool_1"}

    without = agent_payload(AgentResources(**base))["platform_settings"]
    with_webhook = agent_payload(AgentResources(**base, post_call_webhook_id="wh_1"))["platform_settings"]

    assert "workspace_overrides" not in without
    assert with_webhook["workspace_overrides"]["webhooks"]["post_call_webhook_id"] == "wh_1"
