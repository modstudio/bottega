#!/usr/bin/env python3
"""PostToolUse hook: inject due board delivery without changing Stop policy."""
from __future__ import annotations

import calendar
import json
import os
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
from registered_scope import should_hook_act
from hook_emission import record_emission

from board_hook_common import (
    BOARD_CONTEXT_LINE,
    board_bin,
    marker_path,
    mark_delivered,
    new_emission_id,
    pending,
    read_marker,
    store_path,
    write_marker,
)

BOARD_PRESENCE_CALL_TIMEOUT_SECONDS = 1
# At most the machine-sleep check cadence, so one refresh lands between checks while
# remaining far below machine.sleep.idle_minutes.
PRESENCE_STALE_SECONDS = 5 * 60
WITHDRAWAL_SUPERSESSION_GRACE_DAYS = 0.0020833333333333333


def delivery_context(notices, overflow=None) -> str:
    context = "\n\n".join(
        [BOARD_CONTEXT_LINE, *(item["text"] for item in notices)]
    )
    if overflow:
        context += "\n\n" + overflow
    return context


def iso_utc_from_unix(seconds: float) -> str:
    stamp = datetime.fromtimestamp(seconds, timezone.utc)
    return stamp.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def iso_utc_from_text(value: str) -> str | None:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace(
        "+00:00", "Z"
    )


def session_began_at_from_stat(stat_result) -> str | None:
    birth = getattr(stat_result, "st_birthtime", None)
    if isinstance(birth, (int, float)) and birth > 0:
        return iso_utc_from_unix(birth)
    return None


def session_began_at_from_transcript(path: str) -> str | None:
    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    return None
                stamp = entry.get("timestamp") if isinstance(entry, dict) else None
                return iso_utc_from_text(stamp) if isinstance(stamp, str) else None
    except OSError:
        return None
    return None


def session_began_at(path: str | None) -> str | None:
    if not isinstance(path, str) or not path:
        return None
    try:
        stat_result = os.stat(path)
    except OSError:
        return None
    return session_began_at_from_stat(stat_result) or session_began_at_from_transcript(path)


def presence_skip_reason(transcript_path: str | None) -> str | None:
    if not isinstance(transcript_path, str) or not transcript_path:
        return "no transcript_path"
    if session_began_at(transcript_path) is None:
        return "no session start from transcript"
    return None


def presence_needs_refresh(session: str, now: float) -> bool:
    path = store_path()
    if not os.path.exists(path):
        return False
    try:
        connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=0.05)
        try:
            row = connection.execute(
                "SELECT last_seen FROM presence WHERE session_id=? LIMIT 1",
                (session,),
            ).fetchone()
            if row is None:
                return True
            if not isinstance(row[0], str):
                return True
            normalized = iso_utc_from_text(row[0])
            if normalized is None:
                return True
            last_seen = datetime.fromisoformat(normalized.replace("Z", "+00:00"))
            return now - last_seen.timestamp() >= PRESENCE_STALE_SECONDS
        finally:
            connection.close()
    except Exception:
        return False


def refresh_presence(
    session: str, now: float, interval: float, transcript_path: str | None
) -> None:
    if not presence_needs_refresh(session, now):
        return
    path = marker_path("presence", session)
    marker = read_marker(path)
    last = 0.0
    if isinstance(marker, dict):
        ran_at = marker.get("ran_at", 0)
        if isinstance(ran_at, (int, float)):
            last = float(ran_at)
    if now - last < interval:
        return
    began_at = session_began_at(transcript_path)
    if began_at is None:
        write_marker(
            path,
            {
                "ran_at": now,
                "skip": presence_skip_reason(transcript_path)
                or "no session start from transcript",
            },
        )
        return
    write_marker(path, {"ran_at": now})
    try:
        subprocess.run(
            [board_bin(), "board", "presence", "--began-at", began_at],
            capture_output=True,
            timeout=BOARD_PRESENCE_CALL_TIMEOUT_SECONDS,
            check=False,
            env={**os.environ, "CLAUDE_CODE_SESSION_ID": session},
        )
    except Exception:
        pass


def cheap_state(session: str, refresh_seconds: int) -> tuple[set[str], bool]:
    """Broad prefilter for board-push-service.ts, the eligibility owner.

    This may accept a notice that the TypeScript recipients logic rejects, but
    must never reject one that the owner accepts.
    """
    path = store_path()
    if not os.path.exists(path):
        return set(), False
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=0.05)
    try:
        local = connection.execute(
            """SELECT CAST(m.number AS TEXT) FROM board_message m
               WHERE m.withdrawn_at IS NULL
                 AND (m.kind='reply' OR julianday(m.expires_at)>julianday('now'))
                 AND (m.author_session IS NULL OR m.author_session<>?)
                 AND (NOT EXISTS (SELECT 1 FROM board_receipt r WHERE r.message_record_id=m.record_id
                   AND r.reader_session=? AND r.delivered_at IS NOT NULL)
                   OR (m.kind='notice' AND m.ack_required=1 AND NOT EXISTS
                     (SELECT 1 FROM board_receipt r WHERE r.message_record_id=m.record_id
                      AND r.reader_session=? AND r.acknowledged_at IS NOT NULL)))""",
            (session, session, session),
        ).fetchall()
        hosted = connection.execute(
            """SELECT m.id FROM hosted_board_message_cache m
               WHERE json_extract(m.payload,'$.withdrawnAt') IS NULL
                 AND (m.kind='reply' OR julianday(json_extract(m.payload,'$.expiresAt'))>julianday('now'))
                 AND (json_extract(m.payload,'$.authorSession') IS NULL
                      OR json_extract(m.payload,'$.authorSession')<>?)
                 AND (NOT EXISTS (SELECT 1 FROM hosted_board_receipt_cache r
                   WHERE r.message_id=m.id AND r.reader_session=? AND r.delivered_at IS NOT NULL)
                   OR (m.kind='notice' AND json_extract(m.payload,'$.ackRequired')=1
                     AND NOT EXISTS (SELECT 1 FROM hosted_board_receipt_cache r
                       WHERE r.message_id=m.id AND r.reader_session=?
                         AND r.acknowledged_at IS NOT NULL)))""",
            (session, session, session),
        ).fetchall()
        has_withdrawal_delivery = connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' "
            "AND name='board_withdrawal_delivery'"
        ).fetchone()
        has_withdrawn_reason = connection.execute(
            "SELECT 1 FROM pragma_table_info('board_message') "
            "WHERE name='withdrawn_reason'"
        ).fetchone()
        local_withdrawals = (
            connection.execute(
                """SELECT 'withdrawn:' || CAST(m.number AS TEXT) FROM board_message m
               JOIN board_receipt r ON r.message_record_id=m.record_id
                AND r.reader_session=?
               WHERE m.thread_root_record_id IS NULL
                 AND m.withdrawn_at IS NOT NULL
                 AND julianday('now')-julianday(m.withdrawn_at)>=?
                 AND m.withdrawn_reason='author'
                 AND r.delivered_at IS NOT NULL
                 AND julianday(r.delivered_at)<julianday(m.withdrawn_at)
                 AND (m.author_session IS NULL OR m.author_session<>?)
                 AND NOT EXISTS (SELECT 1 FROM board_message later
                   WHERE later.thread_root_record_id IS NULL
                     AND later.author_session IS m.author_session
                     AND julianday(later.created_at)>julianday(m.created_at)
                     AND instr(m.title, ':')>0
                     AND trim(substr(later.title, 1,
                       CASE WHEN instr(later.title, ':')>0
                         THEN instr(later.title, ':')-1 ELSE length(later.title) END))
                       =trim(substr(m.title, 1, instr(m.title, ':')-1))
                     AND EXISTS (SELECT 1 FROM board_receipt later_receipt
                       WHERE later_receipt.message_record_id=later.record_id
                         AND later_receipt.reader_session=?
                         AND later_receipt.audience_at_posting=1))
                 AND NOT EXISTS (SELECT 1 FROM board_withdrawal_delivery d
                   WHERE d.reader_session=? AND d.message_record_id=m.record_id)""",
                (
                    session,
                    WITHDRAWAL_SUPERSESSION_GRACE_DAYS,
                    session,
                    session,
                    session,
                ),
            ).fetchall()
            if has_withdrawal_delivery and has_withdrawn_reason
            else []
        )
        hosted_withdrawals = (
            connection.execute(
                """SELECT 'withdrawn:' || m.id FROM hosted_board_message_cache m
               JOIN hosted_board_receipt_cache r ON r.message_id=m.id
                AND r.reader_session=?
               WHERE json_extract(m.payload,'$.threadRootId') IS NULL
                 AND json_extract(m.payload,'$.withdrawnAt') IS NOT NULL
                 AND julianday('now')-julianday(json_extract(m.payload,'$.withdrawnAt'))>=?
                 AND r.delivered_at IS NOT NULL
                 AND julianday(r.delivered_at)<julianday(json_extract(m.payload,'$.withdrawnAt'))
                 AND (json_extract(m.payload,'$.authorSession') IS NULL
                      OR json_extract(m.payload,'$.authorSession')<>?)
                 AND NOT EXISTS (SELECT 1 FROM hosted_board_message_cache later
                   WHERE json_extract(later.payload,'$.threadRootId') IS NULL
                     AND json_extract(later.payload,'$.authorSession')
                       IS json_extract(m.payload,'$.authorSession')
                     AND julianday(json_extract(later.payload,'$.createdAt'))
                       >julianday(json_extract(m.payload,'$.createdAt'))
                     AND instr(json_extract(m.payload,'$.title'), ':')>0
                     AND trim(substr(json_extract(later.payload,'$.title'), 1,
                       CASE WHEN instr(json_extract(later.payload,'$.title'), ':')>0
                         THEN instr(json_extract(later.payload,'$.title'), ':')-1
                         ELSE length(json_extract(later.payload,'$.title')) END))
                       =trim(substr(json_extract(m.payload,'$.title'), 1,
                         instr(json_extract(m.payload,'$.title'), ':')-1))
                     AND EXISTS (SELECT 1 FROM hosted_board_receipt_cache later_receipt
                       WHERE later_receipt.message_id=later.id
                         AND later_receipt.reader_session=?
                         AND later_receipt.audience_at_posting=1))
                 AND NOT EXISTS (SELECT 1 FROM board_withdrawal_delivery d
                   WHERE d.reader_session=? AND d.message_record_id=m.id)""",
                (
                    session,
                    WITHDRAWAL_SUPERSESSION_GRACE_DAYS,
                    session,
                    session,
                    session,
                ),
            ).fetchall()
            if has_withdrawal_delivery
            else []
        )
        row = connection.execute(
            "SELECT value FROM schema_meta WHERE key='board_hosted_refresh_at'"
        ).fetchone()
        refreshed = 0.0
        if row:
            refreshed = calendar.timegm(
                time.strptime(str(row[0])[:19], "%Y-%m-%dT%H:%M:%S")
            )
        candidates = {
            str(item[0])
            for item in [*local, *hosted, *local_withdrawals, *hosted_withdrawals]
        }
        return candidates, time.time() - refreshed >= refresh_seconds
    finally:
        connection.close()


def parse_marker(value):
    if value is None:
        return None
    ids = value.get("candidate_ids", [])
    ran_at = value.get("ran_at", 0)
    failure_at = value.get("failure_at", 0)
    injected_at = value.get("injected_at", {})
    valid_ids = isinstance(ids, list) and all(isinstance(item, str) for item in ids)
    valid_times = isinstance(ran_at, (int, float)) and isinstance(
        failure_at, (int, float)
    )
    valid_injected = isinstance(injected_at, dict) and all(
        isinstance(key, str) and isinstance(at, (int, float))
        for key, at in injected_at.items()
    )
    if not valid_ids or not valid_times or not valid_injected:
        return None
    return {
        "candidate_ids": set(ids),
        "ran_at": float(ran_at),
        "failure_at": float(failure_at),
        "injected_at": {key: float(at) for key, at in injected_at.items()},
    }


def should_run_slow_path(
    candidates: set[str],
    hosted_stale: bool,
    marker,
    refresh_seconds: int,
    remind_seconds: int,
    retry_seconds: int,
    now: float,
) -> bool:
    if marker is None:
        return True
    if marker["failure_at"] and now - marker["failure_at"] < retry_seconds:
        return False
    previous = marker["candidate_ids"]
    ran_at = marker["ran_at"]
    return bool(
        candidates - previous
        or (candidates and now - ran_at >= remind_seconds)
        or (hosted_stale and now - ran_at >= refresh_seconds)
    )


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if not should_hook_act(payload):
            return 0
        if os.environ.get("BOTTEGA_RUN_ID"):
            return 0
        session = payload.get("session_id") or os.environ.get("CLAUDE_CODE_SESSION_ID")
        refresh = int(os.environ["BOARD_PUSH_REFRESH_SECONDS"])
        remind = int(os.environ["BOARD_PUSH_REMIND_SECONDS"])
        retry = int(os.environ["BOARD_PUSH_RETRY_SECONDS"])
        presence_refresh = int(os.environ["BOARD_PRESENCE_REFRESH_SECONDS"])
        if not isinstance(session, str) or not session:
            return 0
        now = time.time()
        refresh_presence(session, now, presence_refresh, payload.get("transcript_path"))
        candidates, hosted_stale = cheap_state(session, refresh)
        path = marker_path("interrupt", session)
        marker = parse_marker(read_marker(path))
        if not should_run_slow_path(
            candidates,
            hosted_stale,
            marker,
            refresh,
            remind,
            retry,
            now,
        ):
            return 0
        injected_at = {} if marker is None else marker["injected_at"]
        recently_injected = sorted(
            message_id
            for message_id, injected in injected_at.items()
            if now - injected < remind
        )
        try:
            notices, overflow, _pending_acknowledgements, _warning, stopped = pending(
                session, recently_injected
            )
            if stopped:
                raise RuntimeError(_warning or "hosted board delivery stopped")
        except Exception:
            previous = marker or {
                "candidate_ids": set(),
                "ran_at": 0,
                "injected_at": {},
            }
            write_marker(
                path,
                {
                    "candidate_ids": sorted(previous["candidate_ids"]),
                    "ran_at": previous["ran_at"],
                    "failure_at": now,
                    "injected_at": previous["injected_at"],
                },
            )
            return 0
        if notices:
            context = delivery_context(notices, overflow)
            output = {
                "hookSpecificOutput": {
                    "hookEventName": "PostToolUse",
                    "additionalContext": context,
                }
            }
            record_emission(payload, "additionalContext", context)
            sys.stdout.write(json.dumps(output) + "\n")
            sys.stdout.flush()
            mark_delivered(
                session, [item["id"] for item in notices], "after-tool-call",
                new_emission_id()
            )
            for notice in notices:
                injected_at[notice["id"]] = now
        recorded_candidates = candidates
        if overflow:
            recorded_candidates = candidates.intersection(
                item["id"] for item in notices
            )
        write_marker(
            path,
            {
                "candidate_ids": sorted(recorded_candidates),
                "ran_at": now,
                "failure_at": 0,
                "injected_at": injected_at,
            },
        )
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
