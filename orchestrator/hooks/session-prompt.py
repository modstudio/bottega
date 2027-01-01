#!/usr/bin/env python3
"""Open the session's explore flow on its first prompt."""
import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path

from hook_paths import bottega_bin, state_root
from registered_scope import should_hook_act, orch_worker_session

CLI_TIMEOUT_SECONDS = 5
# Mirrors SESSION_PROMPT_MARKER.path in src/session/session-prompt-marker.ts.
MARKER_PATH = ("orchestrator", "session-prompt")
# Mirrors SESSION_PROMPT_MARKER.hash in src/session/session-prompt-marker.ts.
MARKER_HASH = "sha256"
# Mirrors SESSION_PROMPT_MARKER.lifetimeSeconds in src/session/session-prompt-marker.ts.
MARKER_LIFETIME_SECONDS = 3600


def emit(line):
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "UserPromptSubmit",
        "additionalContext": " ".join(line.split()),
    }}))


def marker_is_current(session):
    name = hashlib.new(MARKER_HASH, session.encode()).hexdigest()
    marker = Path(state_root()).joinpath(*MARKER_PATH, name)
    try:
        return time.time() - marker.stat().st_mtime < MARKER_LIFETIME_SECONDS
    except FileNotFoundError:
        return False


def main():
    if orch_worker_session():
        return
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            return
        session = payload.get("session_id") or os.environ.get("CLAUDE_CODE_SESSION_ID")
        cwd = payload.get("cwd")
        if not isinstance(session, str) or not session or not isinstance(cwd, str) or not cwd:
            return
        if marker_is_current(session):
            return
        if not should_hook_act(payload):
            return
        result = subprocess.run(
            [bottega_bin(), "session", "start", "--source", "user-prompt"],
            cwd=cwd,
            env={**os.environ, "CLAUDE_CODE_SESSION_ID": session},
            capture_output=True,
            text=True,
            timeout=CLI_TIMEOUT_SECONDS,
            check=True,
        )
        if result.stdout.strip():
            emit(result.stdout)
    except Exception as error:
        remedy = f"{os.path.basename(bottega_bin())} session start --source user-prompt"
        emit(f"First prompt could not establish an explore flow: {error}; run {remedy}.")


if __name__ == "__main__":
    main()
