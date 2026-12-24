#!/usr/bin/env python3
"""Refuse a tracker task create or update whose title or description breaks the task shape."""

import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from editor_tool_judge import run_editor_tool_judge
from registered_scope import should_hook_act

JUDGE_TIMEOUT_SECONDS = 8


def tool_called(payload):
    return payload.get("tool_name")


def should_check(payload, tool):
    return should_hook_act(payload) and isinstance(tool, str) and tool.startswith("mcp__")


def refusal(findings):
    return "\n\n".join(findings)


def main():
    return run_editor_tool_judge(
        guard_name="task-shape-guard",
        subject="task",
        subcommand=["gate", "task-shape", "judge"],
        timeout_seconds=JUDGE_TIMEOUT_SECONDS,
        precheck=should_check,
        denial_reason=refusal,
        backstop="the task shape measure is the backstop",
        target=tool_called,
    )


if __name__ == "__main__":
    raise SystemExit(main())
