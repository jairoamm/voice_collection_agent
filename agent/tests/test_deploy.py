from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock
from urllib.parse import parse_qs, urlparse

from elevenlabs.core.api_error import ApiError

from vela_agent.deploy import ensure_kb_folder, ensure_mcp_enabled, ensure_tool, talk_to_url
from vela_agent.state import DeployState

CONFIG = {"type": "client", "name": "show_payment_card", "description": "test"}


def _not_found() -> ApiError:
    return ApiError(status_code=404, headers={}, body={"detail": "not found"})


def test_ensure_tool_should_create_the_tool_when_no_id_is_stored() -> None:
    client = MagicMock()
    client.conversational_ai.tools.create.return_value = SimpleNamespace(id="tool_new")

    tool_id = ensure_tool(client, None, CONFIG)

    assert tool_id == "tool_new"
    client.conversational_ai.tools.create.assert_called_once_with(request={"tool_config": CONFIG})
    client.conversational_ai.tools.update.assert_not_called()


def test_ensure_tool_should_update_in_place_when_the_stored_tool_exists() -> None:
    client = MagicMock()

    tool_id = ensure_tool(client, "tool_1", CONFIG)

    assert tool_id == "tool_1"
    client.conversational_ai.tools.update.assert_called_once_with("tool_1", request={"tool_config": CONFIG})
    client.conversational_ai.tools.create.assert_not_called()


def test_ensure_tool_should_recreate_the_tool_when_it_was_deleted_in_elevenlabs() -> None:
    client = MagicMock()
    client.conversational_ai.tools.update.side_effect = _not_found()
    client.conversational_ai.tools.create.return_value = SimpleNamespace(id="tool_recreated")

    assert ensure_tool(client, "tool_gone", CONFIG) == "tool_recreated"


def test_ensure_kb_folder_should_reuse_the_stored_folder_when_it_exists() -> None:
    client = MagicMock()

    assert ensure_kb_folder(client, DeployState(kb_folder_id="folder_1")) == "folder_1"
    client.conversational_ai.knowledge_base.documents.create_folder.assert_not_called()


def test_ensure_mcp_enabled_should_not_change_settings_when_mcp_is_already_enabled() -> None:
    client = MagicMock()
    client.conversational_ai.settings.get.return_value = SimpleNamespace(can_use_mcp_servers=True)

    ensure_mcp_enabled(client)

    client.conversational_ai.settings.update.assert_not_called()


def test_talk_to_url_should_carry_the_demo_customer_variables_and_phone_channel() -> None:
    query = parse_qs(urlparse(talk_to_url("agent_1")).query)

    assert query["agent_id"] == ["agent_1"]
    assert query["var_account_id"] == ["VR-1001"]
    assert query["var_customer_full_name"] == ["Daniel Reyes"]
    assert query["var_channel"] == ["phone"]


def test_deploy_state_should_round_trip_through_its_json_file(tmp_path: Path) -> None:
    path = tmp_path / "state.json"
    state = DeployState(agent_id="agent_1", test_ids={"golden_path": "test_1"})

    state.save(path)

    assert DeployState.load(path) == state
