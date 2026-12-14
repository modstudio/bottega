#!/usr/bin/env python3
"""SessionStart hook: open or reuse the session's explore workflow, never blocking."""

import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
from hook_paths import bottega_bin
from registered_scope import should_hook_act
from hook_emission import record_emission

CLI_TIMEOUT_SECONDS = 10
PLATFORM_SLUG = os.path.basename(bottega_bin())


def claude_harness_pid(start_pid=None, proc_root="/proc"):
    """Return the nearest Claude Code process in the hook's real ancestor chain."""
    if not Path(proc_root).is_dir():
        return os.getppid()
    pid = os.getppid() if start_pid is None else start_pid
    visited = set()
    while pid > 1 and pid not in visited:
        visited.add(pid)
        process = Path(proc_root) / str(pid)
        try:
            command = (process / "cmdline").read_bytes().split(b"\0", 1)[0]
            executable = os.path.basename(os.fsdecode(command))
            status = (process / "status").read_text()
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            return None
        if executable == "claude":
            return pid
        parent = next(
            (
                line.split(":", 1)[1].strip()
                for line in status.splitlines()
                if line.startswith("PPid:")
            ),
            None,
        )
        if parent is None:
            return None
        try:
            pid = int(parent)
        except ValueError:
            return None
    return None


def emit(payload, text):
    text = " ".join(text.split())
    record_emission(payload, "additionalContext", text)
    sys.stdout.write(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "SessionStart",
                    "additionalContext": text,
                }
            }
        )
        + "\n"
    )


def main():
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict) or not should_hook_act(payload):
            return 0
        if os.environ.get("BOTTEGA_RUN_ID"):
            return 0
        cwd = payload.get("cwd")
        session = payload.get("session_id") or os.environ.get("CLAUDE_CODE_SESSION_ID")
        if not isinstance(cwd, str) or not cwd:
            emit(payload,
                "session start could not establish the hook cwd; cleared by: "
                "start the session in a registered checkout"
            )
            return 0
        if not isinstance(session, str) or not session:
            emit(payload,
                "session start could not establish the current harness session id; cleared by: "
                "start a new supported harness session"
            )
            return 0
        environment = os.environ.copy()
        environment["CLAUDE_CODE_SESSION_ID"] = session
        source = payload.get("source") or "startup"
        harness_pid = claude_harness_pid()
        command = [bottega_bin(), "session", "start"]
        if harness_pid is not None:
            command.extend(["--harness-pid", str(harness_pid)])
        command.extend(["--source", source])
        result = subprocess.run(
            command,
            cwd=cwd,
            env=environment,
            capture_output=True,
            text=True,
            timeout=CLI_TIMEOUT_SECONDS,
            check=False,
        )
        line = (result.stdout or "").strip()
        if not line:
            condition = (result.stderr or "").strip() or f"command exited {result.returncode}"
            line = (
                f"session start could not establish an explore cursor: {condition}; cleared by: "
                f"clear the reported condition and run {PLATFORM_SLUG} session start again"
            )
        if harness_pid is None:
            line = (
                f"{line}; harness session publication skipped: no Claude process was found "
                "among the SessionStart hook ancestors; cleared by: start a new Claude "
                "session or run /clear"
            )
        emit(payload, line)
    except Exception as error:
        emit(payload,
            f"session start could not establish an explore cursor: {error}; cleared by: "
            f"clear the reported condition and run {PLATFORM_SLUG} session start again"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
