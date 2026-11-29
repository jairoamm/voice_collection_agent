"""System prompt and per-node prompts, kept as Markdown files so they are easy to review and diff."""

from importlib.resources import files
from typing import Final


def _load(name: str) -> str:
    return files("vela_agent").joinpath("prompts", f"{name}.md").read_text(encoding="utf-8").strip()


BASE_PROMPT: Final = _load("base")
VERIFICATION_PROMPT: Final = _load("verification")
RESOLUTION_COMMON: Final = _load("resolution_common")

# Specialist strategies. Each workflow node gets its own playbook plus the shared resolution rules.
REBUILD_COMMITMENT_PROMPT: Final = f"{_load('rebuild_commitment')}\n\n{RESOLUTION_COMMON}"
QUICK_SETTLEMENT_PROMPT: Final = f"{_load('quick_settlement')}\n\n{RESOLUTION_COMMON}"
HARDSHIP_SUPPORT_PROMPT: Final = _load("hardship_support")
COMPLIANCE_HOLD_PROMPT: Final = _load("compliance_hold")
