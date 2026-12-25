#!/usr/bin/env python3
"""PostToolUse hook: detached work without a watcher disappears from view.

Detached runs and board requests need a watcher. Unless the session arms the heartbeat
under Monitor, waiting work and replies look exactly like an abandoned session to the
operator. The command creating that obligation puts the runnable command back in the
model's context through this hook.
"""
from __future__ import annotations  # bool | None must parse on macOS system python 3.9

import json
import os
import shlex
import sys

sys.path.insert(0, os.path.dirname(__file__))
from registered_scope import should_hook_act
from hook_emission import record_emission
from hook_paths import arm_context, configured_bottega_bin, heartbeat_armed

DETACHED_DISPATCHES = {
    ("bottega", "run", "start"): ("run start", 3),
    ("bottega", "board", "ask"): ("board ask", 3),
}


def detached_dispatch(command: object):
    """Return the detached dispatch spelling, or None for a blocking command."""
    if not isinstance(command, str):
        return None
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|")
        lexer.whitespace_split = True
        words = list(lexer)
    except ValueError:
        return None
    for index, word in enumerate(words):
        executable = os.path.basename(word)
        match = next(
            (
                value
                for prefix, value in DETACHED_DISPATCHES.items()
                if executable == prefix[0]
                and tuple(words[index + 1 : index + len(prefix)]) == prefix[1:]
            ),
            None,
        )
        if match is None:
            if executable != "bottega" or tuple(words[index + 1 : index + 3]) != (
                "board",
                "post",
            ):
                continue
            kind, width = "board post", 3
        else:
            kind, width = match
        args = []
        for arg in words[index + width :]:
            if arg in (";", "&", "|", "&&", "||"):
                break
            args.append(arg)
        if kind == "run start":
            if "--follow" not in args:
                return kind
            continue
        if kind == "board ask":
            return kind
        if kind == "board post":
            purpose = None
            args = []
            for arg in words[index + width :]:
                if arg in (";", "&", "|", "&&", "||"):
                    break
                args.append(arg)
            for arg_index, arg in enumerate(args):
                if arg.startswith("--purpose="):
                    purpose = arg.partition("=")[2]
                elif arg == "--purpose" and arg_index + 1 < len(args):
                    purpose = args[arg_index + 1]
            if purpose == "request":
                return "board post request"
            if purpose is None and (
                "--ack-required" in args or "--ack-required=true" in args
            ):
                return "board post request"
    return None


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if not should_hook_act(payload):
            return 0
        sid = payload.get("session_id") or os.environ.get("CLAUDE_CODE_SESSION_ID")
        command = payload.get("tool_input", {}).get("command")
        kind = detached_dispatch(command)
        if not isinstance(sid, str) or not sid or kind is None:
            return 0
        armed = heartbeat_armed(sid)
        if armed is not False:
            return 0
        context = arm_context(sid, executable=configured_bottega_bin())
        record_emission(payload, "additionalContext", context)
        sys.stdout.write(json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "additionalContext": context,
            }
        }) + "\n")
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
