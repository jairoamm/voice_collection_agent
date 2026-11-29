"""Post-call webhook: after every call, ElevenLabs sends the analysis to our backend, which writes it to the CRM.

The webhook is a workspace resource. ElevenLabs generates its HMAC secret once, at creation; the deploy stores it in
the AWS integration secret, where the backend reads it to verify the ElevenLabs-Signature header. Sofia points to
the webhook with a per-agent override, so other agents in the workspace are not affected.
"""

from typing import Any, Final, Protocol

from elevenlabs import ElevenLabs

from vela_agent.environment import ConfigError

WEBHOOK_NAME: Final = "Vela post-call: write the outcome to the CRM"
SECRET_KEY: Final = "elevenLabsWebhookSecret"


class SecretStore(Protocol):
    def read(self) -> dict[str, str]: ...

    def merge(self, values: dict[str, str]) -> list[str]: ...


def webhook_override(webhook_id: str) -> dict[str, Any]:
    """Sofia's workspace_overrides: analysis and metadata only, without the turn-by-turn transcript."""
    return {
        "webhooks": {
            "post_call_webhook_id": webhook_id,
            "events": ["transcript"],
            "transcript_format": "json",
            # The CRM needs the outcome, not the conversation: less personal data leaves ElevenLabs.
            "exclude_transcript": True,
        }
    }


def ensure_post_call_webhook(client: ElevenLabs, webhook_id: str | None, secret: SecretStore, url: str) -> str:
    """Creates the webhook or keeps the existing one. Returns its id."""
    webhooks = client.webhooks
    ours = [w for w in webhooks.list().webhooks if w.webhook_id == webhook_id or w.name == WEBHOOK_NAME]
    current = next((w for w in ours if w.webhook_id == webhook_id), None)
    if current is not None and current.webhook_url == url and secret.read().get(SECRET_KEY):
        webhooks.update(current.webhook_id, is_disabled=False, name=WEBHOOK_NAME, retry_enabled=True)
        return current.webhook_id
    # The URL changed, the secret was lost, or an earlier deploy failed midway. ElevenLabs shows a secret only
    # once, so remove our old copies and create a new webhook.
    for webhook in ours:
        webhooks.delete(webhook.webhook_id)
    created = webhooks.create(settings={"auth_type": "hmac", "name": WEBHOOK_NAME, "webhook_url": url})
    if not created.webhook_secret:
        raise ConfigError("ElevenLabs created the post-call webhook without returning its signing secret.")
    secret.merge({SECRET_KEY: created.webhook_secret})
    # Retries resend failed deliveries for 30 minutes; the backend records each conversation once.
    webhooks.update(created.webhook_id, is_disabled=False, name=WEBHOOK_NAME, retry_enabled=True)
    return created.webhook_id
