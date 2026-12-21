#!/usr/bin/env python3
"""Project board rows into the plain roots/replies heartbeat policy input."""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys


def _safe_title(value: object, redact_secret_shaped) -> str:
    title = str(value).replace("\t", " ").replace("\r", " ").replace("\n", " ")
    return redact_secret_shaped(title)[0]


REASON_MAX_CHARS = 120


def _observation(rows: dict) -> dict:
    """Name what the rows show: `requests` when any row exists, else `empty`."""
    present = any(rows[key] for key in ("roots", "replies", "holds"))
    return {**rows, "observation": "requests" if present else "empty"}


def _unknown(error: Exception, redact_secret_shaped) -> dict:
    reason = " ".join(f"{type(error).__name__}: {error}".split())[:REASON_MAX_CHARS]
    return {
        "roots": [],
        "replies": [],
        "holds": [],
        "observation": "unknown",
        "reason": redact_secret_shaped(reason)[0],
    }


def observe_board_requests(path: str, session_id: str, redact_secret_shaped) -> dict:
    """Return board rows and an `observation`: empty, requests or unknown.

    A store that does not exist is legitimately empty. A store that exists but
    cannot be read or parsed is unknown, never an empty board.
    """
    try:
        os.stat(path)
    except FileNotFoundError:
        return _observation({"roots": [], "replies": [], "holds": []})
    except OSError as error:
        return _unknown(error, redact_secret_shaped)
    try:
        return _observation(_read_board_rows(path, session_id, redact_secret_shaped))
    except (sqlite3.Error, ValueError, TypeError, AttributeError, OSError) as error:
        return _unknown(error, redact_secret_shaped)


def _read_board_rows(path: str, session_id: str, redact_secret_shaped) -> dict:
    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2)
    try:
        local_receipts = {
            row[0]: row[1]
            for row in connection.execute(
                "SELECT message_record_id,delivered_at FROM board_receipt WHERE reader_session=?",
                (session_id,),
            )
        }
        local_task_keys: dict[str, set[str]] = {}
        for message_id, value in connection.execute(
            "SELECT message_record_id,value FROM board_message_tag "
            "WHERE kind='task' AND origin='sender'"
        ):
            local_task_keys.setdefault(message_id, set()).add(value)
        roots, replies = [], []
        for row in connection.execute(
            "SELECT record_id,kind,purpose,author_session,title,expires_at,withdrawn_at,"
            "thread_root_record_id,created_at "
            "FROM board_message"
        ):
            record_id, kind, purpose, author, title, expires, withdrawn, root_id, created = row
            if root_id is None:
                roots.append(
                    {
                        "id": record_id,
                        "kind": kind,
                        "purpose": purpose,
                        "author_session": author,
                        "title": _safe_title(title, redact_secret_shaped),
                        "expires_at": expires,
                        "withdrawn_at": withdrawn,
                        "created_at": created,
                        "task_keys": sorted(local_task_keys.get(record_id, set())),
                    }
                )
            else:
                replies.append(
                    {
                        "root_id": root_id,
                        "author_session": author,
                        "delivered_at": local_receipts.get(record_id),
                        "created_at": created,
                    }
                )
        hosted_receipts = {
            row[0]: row[1]
            for row in connection.execute(
                "SELECT message_id,delivered_at FROM hosted_board_receipt_cache WHERE reader_session=?",
                (session_id,),
            )
        }
        hosted_task_keys: dict[str, set[str]] = {}
        for message_id, value in connection.execute(
            "SELECT message_id,value FROM hosted_board_message_tag_cache "
            "WHERE kind='task' AND origin='sender'"
        ):
            hosted_task_keys.setdefault(message_id, set()).add(value)
        for message_id, kind, root_id, payload in connection.execute(
            "SELECT id,kind,thread_root_id,payload FROM hosted_board_message_cache"
        ):
            message = json.loads(payload)
            author = message.get("authorSession")
            if author is None and isinstance(message.get("origin"), dict):
                author = message["origin"].get("session")
            if root_id is None:
                roots.append(
                    {
                        "id": message_id,
                        "kind": kind,
                        "purpose": message.get("purpose"),
                        "author_session": author,
                        "title": _safe_title(message.get('title'), redact_secret_shaped),
                        "expires_at": message.get("expiresAt"),
                        "withdrawn_at": message.get("withdrawnAt"),
                        "created_at": message.get("createdAt"),
                        "task_keys": sorted(hosted_task_keys.get(message_id, set())),
                    }
                )
            else:
                replies.append(
                    {
                        "root_id": root_id,
                        "author_session": author,
                        "delivered_at": hosted_receipts.get(message_id),
                        "created_at": message.get("createdAt"),
                    }
                )
        has_hold_table = connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_board_hold'"
        ).fetchone()
        holds = (
            [
                {
                    "message_id": row[0],
                    "session_id": session_id,
                    "created_at": row[1],
                    "title": next(
                        (root["title"] for root in roots if root["id"] == row[0]), ""
                    ),
                }
                for row in connection.execute(
                    "SELECT message_record_id,created_at FROM session_board_hold "
                    "WHERE session_id=? AND released_at IS NULL ORDER BY created_at,record_id",
                    (session_id,),
                )
            ]
            if has_hold_table
            else []
        )
        return {"roots": roots, "replies": replies, "holds": holds}
    finally:
        connection.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("database")
    parser.add_argument("session_id")
    args = parser.parse_args()
    import heartbeat_decision

    print(
        json.dumps(
            observe_board_requests(
                args.database, args.session_id, heartbeat_decision.redact_secret_shaped
            )
        )
    )
    return 0


if __name__ == "__main__":
    # The install asset keeps its hyphenated name; expose an importable alias to
    # the adjacent decision module without duplicating its policy here.
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "heartbeat_decision", os.path.join(os.path.dirname(__file__), "heartbeat-decision.py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    sys.modules["heartbeat_decision"] = module
    raise SystemExit(main())
