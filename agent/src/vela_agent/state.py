"""Ids of the ElevenLabs resources created by the deploy, kept in .elevenlabs-state.json (gitignored).

The file makes the deploy idempotent: the first run creates the resources, later runs update them in place.
"""

import json
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Final

from vela_agent.environment import REPO_ROOT

STATE_FILE: Final = REPO_ROOT / ".elevenlabs-state.json"


@dataclass
class DeployState:
    workspace_secret_id: str | None = None
    kb_folder_id: str | None = None
    mcp_server_id: str | None = None
    payment_status_tool_id: str | None = None
    agent_id: str | None = None
    post_call_webhook_id: str | None = None
    test_ids: dict[str, str] = field(default_factory=dict)

    @classmethod
    def load(cls, path: Path = STATE_FILE) -> "DeployState":
        if not path.exists():
            return cls()
        data = json.loads(path.read_text(encoding="utf-8"))
        known = {name for name in cls.__dataclass_fields__}
        return cls(**{key: value for key, value in data.items() if key in known})

    def save(self, path: Path = STATE_FILE) -> None:
        path.write_text(json.dumps(asdict(self), indent=2) + "\n", encoding="utf-8")
