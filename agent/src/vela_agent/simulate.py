"""Runs Sofia's agent tests (simulations and single-reply checks) and prints what happened in each one.

    source ~/.aws/ab2 && cd agent && uv run vela-simulate golden_path      # one test
    source ~/.aws/ab2 && cd agent && uv run vela-simulate quick            # every single-reply check (cheap)
    source ~/.aws/ab2 && cd agent && uv run vela-simulate handoff          # the human handoff tool-call tests
    source ~/.aws/ab2 && cd agent && uv run vela-simulate all              # every test

For each run: the transcript with the workflow node of every turn, each tool call and the dynamic variables it
set, any guardrail that fired, the result of every success condition, and the credits it used.
Full results go to agent/.simulations/.
The tests call the real backend, so the golden path also emails the agreement to the demo inbox.
"""

import json
import logging
import sys
import time
from datetime import UTC, datetime
from typing import Any, Final

from elevenlabs import ElevenLabs
from elevenlabs.core.api_error import ApiError

from vela_agent.agent_tests import RESPONSE_TESTS, TESTS, TESTS_BY_KEY, TOOL_CALL_TESTS
from vela_agent.environment import REPO_ROOT, ConfigError, elevenlabs_api_key
from vela_agent.state import DeployState

log = logging.getLogger("vela.simulate")
OUTPUT_DIR: Final = REPO_ROOT / "agent" / ".simulations"
POLL_SECONDS: Final = 5
TIMEOUT_SECONDS: Final = 600


def _short(value: object, limit: int = 220) -> str:
    text = " ".join(str(value).split())
    return text if len(text) <= limit else f"{text[:limit]}..."


def print_run(run: dict[str, Any]) -> None:
    print(f"\n=== {run.get('test_name')}: {str(run.get('status')).upper()} · credits used: {run.get('credits_used')}")
    for turn in run.get("agent_responses") or []:
        node = (turn.get("agent_metadata") or {}).get("workflow_node_id") or "-"
        if turn.get("message"):
            print(f"[{turn.get('role', '?'):<5} | {node:<18}] {_short(turn['message'], 400)}")
        for call in turn.get("tool_calls") or []:
            print(f"    -> {call.get('tool_name')} {_short(call.get('params_as_json', ''), 160)}")
        for result in turn.get("tool_results") or []:
            error = " ERROR" if result.get("is_error") else ""
            print(f"    <- {result.get('tool_name')}{error} {_short(result.get('result_value', ''))}")
            updates = result.get("dynamic_variable_updates") or []
            if updates:
                print("       sets " + ", ".join(f"{u.get('variable_name')}={u.get('new_value')}" for u in updates))
    guardrails = run.get("triggered_guardrails") or []
    print(f"--- Guardrails triggered: {len(guardrails)}")
    for guardrail in guardrails:
        print(f"    {_short(guardrail, 300)}")
    condition = run.get("condition_result") or {}
    rationale = condition.get("rationale") or {}
    print(f"--- Result: {condition.get('result')}")
    for message in rationale.get("messages") or []:
        print(f"    {_short(message, 300)}")
    if rationale.get("summary"):
        print(f"    Summary: {_short(rationale['summary'], 400)}")


GROUPS: Final[dict[str, tuple[str, ...]]] = {
    "all": tuple(test.key for test in TESTS),
    "quick": tuple(test.key for test in (*RESPONSE_TESTS, *TOOL_CALL_TESTS)),
    "handoff": tuple(test.key for test in TOOL_CALL_TESTS),
}


def select_tests(names: list[str]) -> list[str]:
    """Test keys for the given names: test keys or the groups all and quick, without duplicates."""
    wanted: list[str] = []
    for name in names:
        keys = GROUPS.get(name, (name,))
        unknown = [key for key in keys if key not in TESTS_BY_KEY]
        if unknown:
            choices = ", ".join([*GROUPS, *TESTS_BY_KEY])
            raise ValueError(f"Unknown test {', '.join(unknown)}. Choose from: {choices}")
        wanted.extend(key for key in keys if key not in wanted)
    return wanted


def run_request(key: str, test_id: str) -> dict[str, str]:
    """Single-reply checks run on their workflow node; simulations start from the beginning of the call."""
    node = TESTS_BY_KEY[key].workflow_node_id
    return {"test_id": test_id, **({"workflow_node_id": node} if node else {})}


def run_tests(client: ElevenLabs, agent_id: str, tests: list[dict[str, str]]) -> dict[str, Any]:
    invocation = client.conversational_ai.agents.run_tests(agent_id, tests=tests)
    deadline = time.monotonic() + TIMEOUT_SECONDS
    while True:
        current = client.conversational_ai.tests.invocations.get(invocation.id).model_dump(mode="json")
        statuses = [run.get("status") for run in current.get("test_runs") or []]
        if statuses and all(status != "pending" for status in statuses):
            return current
        if time.monotonic() > deadline:
            raise TimeoutError(f"Tests still running after {TIMEOUT_SECONDS} seconds (invocation {invocation.id}).")
        time.sleep(POLL_SECONDS)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    names = sys.argv[1:] or ["golden_path"]
    try:
        wanted = select_tests(names)
    except ValueError as error:
        log.error("%s", error)
        sys.exit(2)
    try:
        api_key = elevenlabs_api_key()
        state = DeployState.load()
        if not state.agent_id or not state.test_ids:
            raise ConfigError("No agent or tests in .elevenlabs-state.json. Run vela-deploy first.")
        requested = [run_request(key, state.test_ids[key]) for key in wanted if key in state.test_ids]
        log.info("Running %s on %s...", ", ".join(wanted), state.agent_id)
        result = run_tests(ElevenLabs(api_key=api_key, timeout=120), state.agent_id, requested)
    except (ConfigError, TimeoutError) as error:
        log.error("%s", error)
        sys.exit(1)
    except ApiError as error:
        log.error("ElevenLabs API error %s: %s", error.status_code, error.body)
        sys.exit(1)

    runs = result.get("test_runs") or []
    for run in runs:
        print_run(run)
    total = sum(run.get("credits_used") or 0 for run in runs)
    passed = sum(1 for run in runs if run.get("status") == "passed")
    print(f"\n{passed}/{len(runs)} passed · {total} credits")
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    path = OUTPUT_DIR / f"{datetime.now(UTC):%Y%m%dT%H%M%S}-{'-'.join(names)}.json"
    path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(f"Saved {path.relative_to(REPO_ROOT)}")


if __name__ == "__main__":
    main()
