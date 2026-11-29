"""Local configuration: the repository's .env, the CDK stack outputs and the integration secret in AWS.

AWS credentials come from the shell (run `source ~/.aws/ab2` first). Secret values are never logged.
"""

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Final

import boto3
from dotenv import load_dotenv

REPO_ROOT: Final = Path(__file__).resolve().parents[3]
STACK_NAME: Final = "VelaCollectionsBackendStack"
STACK_OUTPUTS_FILE: Final = REPO_ROOT / "infra" / "cdk-outputs.json"


class ConfigError(RuntimeError):
    """A local prerequisite is missing; the message says how to fix it."""


@dataclass(frozen=True)
class StackOutputs:
    mcp_url: str
    payments_status_base_url: str
    table_name: str
    secret_arn: str
    #: Present once the stack includes the contact strategy (the collector console's call queue).
    contact_strategy_function: str | None = None
    #: Present once the stack includes the post-call webhook route.
    post_call_webhook_url: str | None = None

    @property
    def region(self) -> str:
        # arn:aws:secretsmanager:<region>:<account>:secret:<name>
        return self.secret_arn.split(":")[3]


def load_stack_outputs() -> StackOutputs:
    if not STACK_OUTPUTS_FILE.exists():
        raise ConfigError("infra/cdk-outputs.json not found. Deploy the backend first: npm run infra:deploy")
    outputs = json.loads(STACK_OUTPUTS_FILE.read_text(encoding="utf-8")).get(STACK_NAME, {})
    keys = {"McpUrl", "PaymentsStatusBaseUrl", "TableName", "SecretArn"}
    missing = sorted(keys - outputs.keys())
    if missing:
        raise ConfigError(f"Stack outputs missing from infra/cdk-outputs.json: {', '.join(missing)}")
    return StackOutputs(
        mcp_url=outputs["McpUrl"],
        payments_status_base_url=outputs["PaymentsStatusBaseUrl"],
        table_name=outputs["TableName"],
        secret_arn=outputs["SecretArn"],
        contact_strategy_function=outputs.get("ContactStrategyFunctionName"),
        post_call_webhook_url=outputs.get("PostCallWebhookUrl"),
    )


def elevenlabs_api_key() -> str:
    """Reads ELEVENLABS_API_KEY from the environment or the repository's .env (values in the environment win)."""
    load_dotenv(REPO_ROOT / ".env", override=False)
    key = os.environ.get("ELEVENLABS_API_KEY", "").strip()
    if not key.startswith("sk_"):
        raise ConfigError("ELEVENLABS_API_KEY is missing or invalid in .env (it must start with sk_).")
    return key


class IntegrationSecret:
    """The JSON secret created by the CDK stack: apiToken plus optional integration keys."""

    def __init__(self, outputs: StackOutputs) -> None:
        self._arn = outputs.secret_arn
        self._client = boto3.client("secretsmanager", region_name=outputs.region)

    def read(self) -> dict[str, str]:
        value = self._client.get_secret_value(SecretId=self._arn)["SecretString"]
        parsed = json.loads(value)
        if not isinstance(parsed, dict):
            raise ConfigError("The integration secret is not a JSON object.")
        return {str(k): str(v) for k, v in parsed.items()}

    def api_token(self) -> str:
        token = self.read().get("apiToken", "")
        if len(token) < 32:
            raise ConfigError("The integration secret has no valid apiToken. Redeploy the backend stack.")
        return token

    def merge(self, values: dict[str, str]) -> list[str]:
        """Writes the given keys, keeping the rest. Returns the names of the keys that changed."""
        current = self.read()
        changed = [key for key, value in values.items() if value and current.get(key) != value]
        if changed:
            current.update({key: values[key] for key in changed})
            self._client.put_secret_value(SecretId=self._arn, SecretString=json.dumps(current))
        return changed
