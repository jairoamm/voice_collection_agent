"""Deploys Sofia to ElevenLabs with the official Python SDK. Safe to run again: it updates what already exists.

    source ~/.aws/ab2 && cd agent && uv run vela-deploy

Steps:
1. Enable MCP servers for the workspace (this accepts the ElevenLabs MCP Server Terms for the workspace).
2. Store the API Gateway bearer token as an ElevenLabs workspace secret.
3. Create the knowledge base folder for the customer FAQ and give the S3 sync Lambda its id and the API key.
4. Register our MCP server and check that ElevenLabs can list its tools through the IP allowlist.
5. Create the payment status webhook tool.
6. Create the post-call webhook that writes each call's outcome to the CRM, and store its HMAC secret in AWS.
7. Create the agent tests (simulations and single-turn checks, as code).
8. Create or update the agent, including its workflow, attached tests and post-call webhook.
"""

import logging
import sys
from collections.abc import Callable
from typing import Any, Final
from urllib.parse import urlencode

from botocore.exceptions import BotoCoreError, ClientError
from elevenlabs import ElevenLabs
from elevenlabs.core.api_error import ApiError

from vela_agent.agent_config import AgentResources, AttachedTest, agent_payload
from vela_agent.agent_tests import TESTS, TESTS_BY_KEY, build_request
from vela_agent.constants import (
    DYNAMIC_VARIABLE_PLACEHOLDERS,
    INITIAL_CALL_STATE,
    KB_FOLDER_NAME,
    WORKSPACE_SECRET_NAME,
)
from vela_agent.environment import ConfigError, IntegrationSecret, StackOutputs, elevenlabs_api_key, load_stack_outputs
from vela_agent.mcp_server import MCP_TOOL_OVERRIDES, mcp_server_create_config, mcp_server_settings
from vela_agent.state import DeployState
from vela_agent.tools import payment_status_tool
from vela_agent.webhooks import ensure_post_call_webhook

log = logging.getLogger("vela.deploy")

EXPECTED_MCP_TOOLS: Final = frozenset(override["tool_name"] for override in MCP_TOOL_OVERRIDES)
DEMO_CUSTOMER_VARIABLES: Final = ("account_id", "customer_full_name", "customer_first_name")


def _existing[T](fetch: Callable[[], T]) -> T | None:
    """Runs fetch(); returns None if the resource no longer exists in ElevenLabs."""
    try:
        return fetch()
    except ApiError as error:
        if error.status_code == 404:
            return None
        raise


def ensure_mcp_enabled(client: ElevenLabs) -> None:
    if client.conversational_ai.settings.get().can_use_mcp_servers:
        return
    client.conversational_ai.settings.update(can_use_mcp_servers=True)
    log.info("Enabled MCP servers for the workspace.")


def ensure_workspace_secret(client: ElevenLabs, state: DeployState, value: str) -> str:
    secrets = client.conversational_ai.secrets
    secret_id = state.workspace_secret_id
    if secret_id is None:
        listed = secrets.list(search=WORKSPACE_SECRET_NAME).secrets
        secret_id = next((s.secret_id for s in listed if s.name == WORKSPACE_SECRET_NAME), None)
    if secret_id is not None and _existing(lambda: secrets.update(secret_id, name=WORKSPACE_SECRET_NAME, value=value)):
        return secret_id
    return secrets.create(name=WORKSPACE_SECRET_NAME, value=value).secret_id


def ensure_kb_folder(client: ElevenLabs, state: DeployState) -> str:
    documents = client.conversational_ai.knowledge_base.documents
    folder_id = state.kb_folder_id
    if folder_id is not None and _existing(lambda: documents.get(folder_id)):
        return folder_id
    return documents.create_folder(name=KB_FOLDER_NAME).id


def ensure_mcp_server(client: ElevenLabs, state: DeployState, *, url: str, secret_id: str) -> str:
    servers = client.conversational_ai.mcp_servers
    server_id = state.mcp_server_id
    server = _existing(lambda: servers.get(server_id)) if server_id is not None else None
    if server_id is None or server is None:
        return servers.create(config=mcp_server_create_config(url=url, secret_id=secret_id)).id
    if server.config.url != url:
        raise ConfigError(
            f"MCP server {server_id} points to another URL. Delete it in the dashboard, "
            "remove mcp_server_id from .elevenlabs-state.json and run the deploy again."
        )
    servers.update(server_id, **mcp_server_settings(secret_id))
    for override in MCP_TOOL_OVERRIDES:
        _upsert_tool_config(client, server_id, override)
    return server_id


def _upsert_tool_config(client: ElevenLabs, server_id: str, override: dict[str, Any]) -> None:
    tool_configs = client.conversational_ai.mcp_servers.tool_configs
    name = override["tool_name"]
    fields = {key: value for key, value in override.items() if key != "tool_name"}
    if _existing(lambda: tool_configs.update(server_id, name, **fields)) is None:
        tool_configs.create(server_id, tool_name=name, **fields)


def check_mcp_tools(client: ElevenLabs, server_id: str) -> None:
    """ElevenLabs calls tools/list on our server: this proves the allowlist, TLS and the bearer token work."""
    result = client.conversational_ai.mcp_servers.tools.list(server_id)
    if not result.success:
        raise ConfigError(f"ElevenLabs could not list the MCP tools: {result.error_message}")
    names = sorted(tool.name for tool in result.tools)
    missing = sorted(EXPECTED_MCP_TOOLS - set(names))
    if missing:
        raise ConfigError(f"MCP server is missing tools: {', '.join(missing)}")
    log.info("MCP tools visible to ElevenLabs: %s", ", ".join(names))


def ensure_tool(client: ElevenLabs, tool_id: str | None, config: dict[str, Any]) -> str:
    tools = client.conversational_ai.tools
    request = {"tool_config": config}
    if tool_id is not None and _existing(lambda: tools.update(tool_id, request=request)):
        return tool_id
    return tools.create(request=request).id


def _upsert_test(client: ElevenLabs, test_id: str | None, request: dict[str, Any]) -> str:
    tests = client.conversational_ai.tests
    if test_id is not None and _existing(lambda: tests.update(test_id, request=request)):
        return test_id
    return tests.create(request=request).id


def ensure_tests(client: ElevenLabs, state: DeployState, payment_status_tool_id: str) -> dict[str, str]:
    return {
        test.key: _upsert_test(
            client, state.test_ids.get(test.key), build_request(test, payment_status_tool_id=payment_status_tool_id)
        )
        for test in TESTS
    }


def ensure_agent(client: ElevenLabs, state: DeployState, resources: AgentResources) -> str:
    agents = client.conversational_ai.agents
    payload = agent_payload(resources)
    agent_id = state.agent_id
    if agent_id is not None and _existing(lambda: agents.update(agent_id, **payload)):
        return agent_id
    return agents.create(**payload).agent_id


def talk_to_url(agent_id: str) -> str:
    """Public test page with the demo customer's call variables, for reviewers without the local portal."""
    variables = {f"var_{name}": DYNAMIC_VARIABLE_PLACEHOLDERS[name] for name in DEMO_CUSTOMER_VARIABLES}
    state = {
        f"var_{name}": str(value).lower() if isinstance(value, bool) else value
        for name, value in INITIAL_CALL_STATE.items()
    }
    query = {"agent_id": agent_id, **variables, "var_channel": "phone", **state}
    return f"https://elevenlabs.io/app/talk-to?{urlencode(query)}"


def deploy(outputs: StackOutputs, client: ElevenLabs, secret: IntegrationSecret, api_key: str) -> str:
    """Runs every step and returns the agent id."""
    state = DeployState.load()
    try:
        ensure_mcp_enabled(client)
        state.workspace_secret_id = ensure_workspace_secret(client, state, secret.api_token())
        state.kb_folder_id = ensure_kb_folder(client, state)
        changed = secret.merge({"elevenLabsApiKey": api_key, "elevenLabsKbFolderId": state.kb_folder_id})
        if changed:
            log.info("Updated AWS integration secret keys: %s", ", ".join(changed))
        state.mcp_server_id = ensure_mcp_server(client, state, url=outputs.mcp_url, secret_id=state.workspace_secret_id)
        check_mcp_tools(client, state.mcp_server_id)
        state.payment_status_tool_id = ensure_tool(
            client,
            state.payment_status_tool_id,
            payment_status_tool(status_base_url=outputs.payments_status_base_url, secret_id=state.workspace_secret_id),
        )
        if outputs.post_call_webhook_url:
            try:
                state.post_call_webhook_id = ensure_post_call_webhook(
                    client, state.post_call_webhook_id, secret, outputs.post_call_webhook_url
                )
            except ApiError as error:
                if error.status_code not in (401, 403):
                    raise
                # The rest of the agent still deploys; the CRM write-back waits for the permission.
                log.warning(
                    "Post-call webhook skipped: the ElevenLabs API key needs the webhooks_write permission "
                    "(ElevenLabs > Developers > API keys > edit the key). Then run vela-deploy again."
                )
        state.test_ids = ensure_tests(client, state, state.payment_status_tool_id)
        resources = AgentResources(
            mcp_server_id=state.mcp_server_id,
            kb_folder_id=state.kb_folder_id,
            payment_status_tool_id=state.payment_status_tool_id,
            attached_tests=tuple(
                AttachedTest(test_id, TESTS_BY_KEY[key].workflow_node_id)
                for key, test_id in state.test_ids.items()
                if key in TESTS_BY_KEY
            ),
            post_call_webhook_id=state.post_call_webhook_id,
        )
        agent_id = ensure_agent(client, state, resources)
        state.agent_id = agent_id
        # The backend ignores post-call webhooks for other agents in the workspace.
        secret.merge({"elevenLabsAgentId": agent_id})
    finally:
        # Keep the ids of whatever was created, even if a later step failed.
        state.save()
    return agent_id


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        outputs = load_stack_outputs()
        api_key = elevenlabs_api_key()
        agent_id = deploy(outputs, ElevenLabs(api_key=api_key), IntegrationSecret(outputs), api_key)
    except ConfigError as error:
        log.error("%s", error)
        sys.exit(1)
    except (ClientError, BotoCoreError) as error:
        log.error("AWS call failed (credentials expired? run `source ~/.aws/ab2`): %s", error)
        sys.exit(1)
    except ApiError as error:
        log.error("ElevenLabs API error %s: %s", error.status_code, error.body)
        sys.exit(1)
    log.info("Agent: %s", agent_id)
    log.info("Dashboard: https://elevenlabs.io/app/agents/agents/%s", agent_id)
    log.info("Talk-to page: %s", talk_to_url(agent_id))


if __name__ == "__main__":
    main()
