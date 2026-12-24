#!/usr/bin/env python3
"""Pure heartbeat presentation decisions used by the shell adapter.

Tick exits with HEARTBEAT_KEEP_LOOP_EXIT_STATUS while watching must continue and
HEARTBEAT_CLEAR_EXIT_STATUS only for CLEAR. The shell stops watching after three
consecutive CLEAR ticks.
"""
from __future__ import annotations

import os
import sys
import json
import datetime
import subprocess
from enum import Enum, auto
from typing import Callable, NamedTuple

from inbox_question_decision import decide_inbox_questions
from secret_shaped import redact_secret_shaped

NOTICE_REASON_MAX_BYTES = 4096
NOTICE_REASON_MAX_CHARS = 240
HEARTBEAT_KEEP_LOOP_EXIT_STATUS = 0
HEARTBEAT_CLEAR_EXIT_STATUS = 10

class HeartbeatDecision(NamedTuple):
    lines: list[str]
    should_exit: bool


class HoldResolution(NamedTuple):
    message_id: str
    title: str
    reason: str
    superseding_id: str | None


class HeartbeatState(Enum):
    BLOCKED = auto()
    BLOCKED_STALLED = auto()
    STALLED = auto()
    WAITING = auto()
    CLEAR = auto()


def _timestamp(value: str) -> float:
    return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def open_board_requests(
    roots: list[dict], replies: list[dict], author_session: str, now: float,
    task_done: Callable[[str], bool | None],
) -> list[dict]:
    """Return authored request roots still waiting for a delivered external reply."""
    answered = {
        reply.get("root_id")
        for reply in replies
        if reply.get("author_session") != author_session and reply.get("delivered_at")
    }
    open_roots = []
    for root in roots:
        if root.get("author_session") != author_session:
            continue
        if root.get("kind") != "question" and root.get("purpose") != "request":
            continue
        expires_at = root.get("expires_at")
        if (
            not isinstance(expires_at, str)
            or root.get("withdrawn_at") is not None
            or _timestamp(expires_at) <= now
            or root.get("id") in answered
        ):
            continue
        task_keys = root.get("task_keys")
        keys = (
            [key for key in task_keys if isinstance(key, str)]
            if isinstance(task_keys, list)
            else []
        )
        if (
            isinstance(task_keys, list)
            and task_keys
            and len(keys) == len(task_keys)
            and all(task_done(key) is True for key in keys)
        ):
            continue
        open_roots.append(root)
    return sorted(open_roots, key=lambda root: str(root.get("id")))


def heartbeat_off_line(
    run_count: int,
    landing_count: int | None,
    worker_question_count: int,
    arm_command: str,
) -> str:
    """Render the single stop-hook reminder without exposing work identifiers."""
    runs = f"{run_count} run{'s' if run_count != 1 else ''}"
    landings = (
        "landings unknown"
        if landing_count is None
        else f"{landing_count} landing{'s' if landing_count != 1 else ''}"
    )
    questions = (
        f"{worker_question_count} worker question"
        f"{'s' if worker_question_count != 1 else ''}"
    )
    return f"Heartbeat off: {runs} · {landings} · {questions}. Arm: {arm_command}"


def task_done_resolver(bottega: str) -> Callable[[str], bool | None]:
    """Resolve task completion once per key through the task owner's CLI."""
    cache: dict[str, bool | None] = {}

    def task_done(key: str) -> bool | None:
        if key not in cache:
            try:
                result = subprocess.run(
                    [bottega, "task", "show", key, "--json"],
                    capture_output=True,
                    text=True,
                    timeout=2,
                    check=True,
                )
                payload = json.loads(result.stdout)
                task = payload.get("task") if isinstance(payload, dict) else None
                cache[key] = (
                    task.get("status_category") == "done" if isinstance(task, dict) else None
                )
            except Exception:
                cache[key] = None
        return cache[key]

    return task_done


def _superseding_root(held_root: dict, roots: list[dict], now: float) -> dict | None:
    title = str(held_root.get("title") or "")
    held_created_at = held_root.get("created_at")
    if ":" not in title or not isinstance(held_created_at, str):
        return None
    prefix = title.split(":", 1)[0].strip()
    candidates = []
    for candidate in roots:
        candidate_title = candidate.get("title")
        candidate_expires_at = candidate.get("expires_at")
        if (
            candidate.get("id") != held_root.get("id")
            and candidate.get("author_session") == held_root.get("author_session")
            and isinstance(candidate_title, str)
            and candidate_title.split(":", 1)[0].strip() == prefix
            and isinstance(candidate.get("created_at"), str)
            and _timestamp(candidate["created_at"]) > _timestamp(held_created_at)
            and candidate.get("withdrawn_at") is None
            and isinstance(candidate_expires_at, str)
            and _timestamp(candidate_expires_at) > now
        ):
            candidates.append(candidate)
    if not candidates:
        return None
    return min(
        candidates, key=lambda candidate: (_timestamp(candidate["created_at"]), str(candidate["id"]))
    )


def resolve_board_holds(
    roots: list[dict], replies: list[dict], holds: list[dict], now: float
) -> tuple[list[dict], list[HoldResolution]]:
    """Separate live holds from holds whose board message reached a ruled terminal state."""
    roots_by_id = {root.get("id"): root for root in roots}
    unresolved, released = [], []
    for hold in holds:
        message_id = hold.get("message_id")
        root = roots_by_id.get(message_id)
        if root is None:
            released.append(
                HoldResolution(
                    str(message_id), str(hold.get("title") or ""), "no longer on the board", None
                )
            )
            continue
        title = str(root.get("title") or "")
        reason = None
        superseding_id = None
        if root.get("withdrawn_at") is not None:
            reason = "withdrawn"
        else:
            expires_at = root.get("expires_at")
            if isinstance(expires_at, str) and _timestamp(expires_at) <= now:
                reason = "expired"
        hold_created_at = hold.get("created_at")
        if reason is None and isinstance(hold_created_at, str):
            answered = any(
                reply.get("root_id") == message_id
                and isinstance(reply.get("author_session"), str)
                and reply.get("author_session") != hold.get("session_id")
                and isinstance(reply.get("created_at"), str)
                and _timestamp(reply["created_at"]) > _timestamp(hold_created_at)
                for reply in replies
            )
            if answered:
                reason = "replied"
        if reason is None or reason in ("withdrawn", "expired"):
            superseding = _superseding_root(root, roots, now)
            if superseding is not None:
                superseding_title = str(superseding["title"])
                if reason is None:
                    reason = f"superseded by {superseding_title}"
                else:
                    reason = f"{reason}, superseded by {superseding_title}"
                superseding_id = str(superseding["id"])
        if reason is None:
            unresolved.append(hold)
        else:
            released.append(HoldResolution(str(message_id), title, reason, superseding_id))
    return unresolved, released


def heartbeat_decision(
    timestamp: str,
    inbox: list[dict],
    run_count: int,
    landing_count: int,
    stalled_count: int,
    stalled_detail: str,
    waiting_detail: str,
    open_request_count: int = 0,
    open_hold_count: int = 0,
    open_hold_detail: str = "",
) -> HeartbeatDecision:
    product = "bottega"
    lines = []
    inbox_decision = decide_inbox_questions(inbox)
    asking = inbox_decision.worker
    if asking > 0 and stalled_count > 0:
        state = HeartbeatState.BLOCKED_STALLED
    elif asking > 0:
        state = HeartbeatState.BLOCKED
    elif stalled_count > 0:
        state = HeartbeatState.STALLED
    elif (
        run_count > 0
        or landing_count > 0
        or inbox_decision.user > 0
        or open_request_count > 0
        or open_hold_count > 0
    ):
        state = HeartbeatState.WAITING
    else:
        state = HeartbeatState.CLEAR

    if state in (HeartbeatState.BLOCKED, HeartbeatState.BLOCKED_STALLED):
        lines.append(
            f"[{timestamp}] BLOCKED - {asking} worker question(s) for this session: "
            f"run '{product} question inbox'. {run_count} run(s) and {landing_count} landing(s) live."
        )
    if state in (HeartbeatState.STALLED, HeartbeatState.BLOCKED_STALLED):
        lines.append(f"[{timestamp}] STALLED - {stalled_count} run(s): {stalled_detail}")
    elif state == HeartbeatState.WAITING:
        details = [detail for detail in (waiting_detail, open_hold_detail) if detail]
        detail = f": {' | '.join(details)}" if details else ""
        requests = (
            f" and {open_request_count} open request(s)"
            if open_request_count
            else ""
        )
        holds = f" and {open_hold_count} board hold(s)" if open_hold_count else ""
        if inbox_decision.user:
            lines.append(
                f"[{timestamp}] WAITING - {inbox_decision.user} waiting on you: "
                f"run '{product} question inbox'. {run_count} run(s) and "
                f"{landing_count} landing(s){requests}{holds} live{detail}"
            )
        else:
            lines.append(
                f"[{timestamp}] WAITING - {run_count} run(s) and {landing_count} landing(s)"
                f"{requests}{holds}, nothing needed from you{detail}"
            )
    return HeartbeatDecision(lines=lines, should_exit=state == HeartbeatState.CLEAR)


def monitor_failure_reason(data: bytes) -> str:
    had_bytes = bool(data)
    printable = "".join(
        chr(value) for value in data[:NOTICE_REASON_MAX_BYTES] if value == 10 or 32 <= value <= 126
    )
    lines = [line for line in printable.splitlines() if line.split()]
    reason = next(
        (line for line in lines if line.lstrip().startswith("error:")),
        lines[0] if lines else "",
    )[:NOTICE_REASON_MAX_CHARS]
    if reason:
        return redact_secret_shaped(reason)[0]
    return "stderr not printable" if had_bytes else "stderr empty"


if __name__ == "__main__":
    if sys.argv[1:] == ["tick"]:
        inbox = json.load(sys.stdin)
        decision = heartbeat_decision(
            os.environ["HEARTBEAT_TIMESTAMP"],
            inbox,
            int(os.environ["HEARTBEAT_RUNS"]),
            int(os.environ["HEARTBEAT_LANDINGS"]),
            int(os.environ["HEARTBEAT_STALLED"]),
            os.environ["HEARTBEAT_STALLED_DETAIL"],
            os.environ["HEARTBEAT_WAITING_DETAIL"],
            int(os.environ.get("HEARTBEAT_OPEN_REQUESTS", "0")),
            int(os.environ.get("HEARTBEAT_OPEN_HOLDS", "0")),
            os.environ.get("HEARTBEAT_OPEN_HOLD_DETAIL", ""),
        )
        rendered = "\n".join(decision.lines)
        if rendered:
            sys.stdout.write(rendered + "\n")
        raise SystemExit(
            HEARTBEAT_CLEAR_EXIT_STATUS
            if decision.should_exit
            else HEARTBEAT_KEEP_LOOP_EXIT_STATUS
        )
    elif sys.argv[1:] == ["inbox"]:
        decision = decide_inbox_questions(json.load(sys.stdin))
        print(decision.state_key)
    elif sys.argv[1:] and sys.argv[1] == "requests" and len(sys.argv) == 4:
        rows = json.load(sys.stdin)
        if rows.get("observation") == "unknown":
            print("UNKNOWN", rows.get("reason", ""), sep="\t")
            raise SystemExit(0)
        requests = open_board_requests(
            rows["roots"],
            rows["replies"],
            sys.argv[2],
            datetime.datetime.now(datetime.timezone.utc).timestamp(),
            task_done_resolver(sys.argv[3]),
        )
        print(
            "STATE",
            len(requests),
            "",
            ",".join(str(root.get("id")) for root in requests),
            sep="\t",
        )
    elif sys.argv[1:] and sys.argv[1] == "holds" and len(sys.argv) == 2:
        rows = json.load(sys.stdin)
        open_holds, releases = resolve_board_holds(
            rows["roots"], rows["replies"], rows["holds"],
            datetime.datetime.now(datetime.timezone.utc).timestamp(),
        )
        print(
            "STATE", len(open_holds),
            " | ".join(f'board:{hold.get("message_id")} {hold.get("title", "")}' for hold in open_holds),
            ",".join(str(hold.get("message_id")) for hold in open_holds), sep="\t",
        )
        for release in releases:
            print(
                "RELEASE", release.message_id, release.title, release.reason,
                release.superseding_id or "", sep="\t",
            )
    else:
        print(monitor_failure_reason(sys.stdin.buffer.read()))
