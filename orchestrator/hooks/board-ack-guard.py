#!/usr/bin/env python3
"""Stop hook: hold briefly only for board messages requiring acknowledgement."""
from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from board_hook_common import (
    BOARD_CONTEXT_LINE,
    marker_path,
    pending,
    read_marker,
    store_path,
    write_marker,
)
from registered_scope import should_hook_act
from hook_emission import record_emission


def stop_state(session: str) -> tuple[str, int | None]:
    """The session's Stop state, or a None count when the marker cannot be read."""
    path = marker_path("stop", session)
    value = read_marker(path)
    if not isinstance(value, dict):
        return path, None
    count = value.get("blocks", 0)
    if not isinstance(count, int) or count < 0:
        count = 0
    return path, count


def notice_summary(notices, stopping: bool = False) -> str:
    count = len(notices)
    state = "is stopping with" if stopping else "has"
    noun = "notice" if count == 1 else "notices"
    commands = "\n".join(f"bottega board ack {item['id']}" for item in notices)
    lead = (
        f"This architect session {state} {count} unacknowledged board {noun}. "
        "Acknowledge with:\n"
        f"{commands}"
    )
    return lead + "\n\n" + BOARD_CONTEXT_LINE + "\n\n" + "\n\n".join(
        item["text"] for item in notices
    )


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if not should_hook_act(payload):
            return 0
        if os.environ.get("BOTTEGA_RUN_ID"):
            return 0
        session = payload.get("session_id") or os.environ.get("CLAUDE_CODE_SESSION_ID")
        if (
            not isinstance(session, str)
            or not session
            or not os.path.exists(store_path())
        ):
            return 0
        _delivery, _overflow, notices, _warning, stopped = pending(
            session, exclude_acknowledgements=True
        )
        if stopped:
            return 0
        path, count = stop_state(session)
        if count is None:
            return 0
        limit = int(os.environ["BOARD_ACK_STOP_BLOCKS"])
        acknowledgement_block = bool(notices) and count < limit
        next_count = count + 1 if acknowledgement_block else count
        if not notices:
            next_count = 0
        if not write_marker(
            path,
            {"blocks": next_count},
        ):
            return 0

        if acknowledgement_block:
            reason = notice_summary(notices)
            value = {"decision": "block", "reason": reason}
            record_emission(payload, "blockReason", reason)
            sys.stdout.write(json.dumps(value) + "\n")
        elif notices:
            warning = notice_summary(notices, True)
            value = {"systemMessage": warning}
            record_emission(payload, "systemMessage", warning)
            sys.stdout.write(json.dumps(value) + "\n")
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
