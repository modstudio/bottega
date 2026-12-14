import importlib.util
import os
import sqlite3
import tempfile
import types
import unittest
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch


PATH = Path(__file__).with_name("board-interrupt.py")
SPEC = importlib.util.spec_from_file_location("board_interrupt", PATH)
board_interrupt = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(board_interrupt)


@contextmanager
def orchestrator_store(path):
    previous = os.environ.get("BOTTEGA_ORCHESTRATOR_DB")
    os.environ["BOTTEGA_ORCHESTRATOR_DB"] = path
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop("BOTTEGA_ORCHESTRATOR_DB", None)
        else:
            os.environ["BOTTEGA_ORCHESTRATOR_DB"] = previous


class BoardInterruptPresenceTest(unittest.TestCase):
    def test_delivery_context_carries_one_boundary_line_for_one_or_several_messages(self):
        for count in (1, 3):
            with self.subTest(count=count):
                context = board_interrupt.delivery_context(
                    [{"text": f"message {index}"} for index in range(count)]
                )
                self.assertEqual(context.count(board_interrupt.BOARD_CONTEXT_LINE), 1)

    def test_presence_refreshes_when_missing_or_stale_but_not_when_fresh(self):
        now = datetime(2026, 10, 13, 12, 0, tzinfo=timezone.utc).timestamp()
        cases = (
            ("missing", None, True),
            ("fresh", now - 20, False),
            ("stale", now - 6 * 60, True),
            ("unparsable", "not-an-instant", True),
        )
        for name, last_seen, expected_refresh in cases:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as folder:
                path = os.path.join(folder, "orchestrator.db")
                connection = sqlite3.connect(path)
                connection.execute(
                    "CREATE TABLE presence(session_id TEXT PRIMARY KEY,last_seen TEXT NOT NULL)"
                )
                if last_seen is not None:
                    stamp = (
                        last_seen
                        if isinstance(last_seen, str)
                        else datetime.fromtimestamp(last_seen, timezone.utc).isoformat()
                    )
                    connection.execute(
                        "INSERT INTO presence VALUES (?,?)",
                        ("architect-session", stamp),
                    )
                connection.commit()
                connection.close()
                with (
                    orchestrator_store(path),
                    patch.object(board_interrupt, "marker_path", return_value="marker"),
                    patch.object(board_interrupt, "read_marker", return_value=None),
                    patch.object(board_interrupt, "write_marker"),
                    patch.object(
                        board_interrupt,
                        "session_began_at",
                        return_value="2026-10-13T10:00:00.000Z",
                    ),
                    patch.object(board_interrupt.subprocess, "run") as run,
                ):
                    board_interrupt.refresh_presence(
                        "architect-session", now, 15, "transcript.jsonl"
                    )
                self.assertEqual(run.called, expected_refresh)

    def test_birth_time_from_stat_becomes_an_iso_instant(self):
        stamp = datetime(2026, 10, 13, 12, 0, 0, 123000, tzinfo=timezone.utc)
        began = board_interrupt.session_began_at_from_stat(
            types.SimpleNamespace(st_birthtime=stamp.timestamp())
        )
        self.assertEqual(began, "2026-10-13T12:00:00.123Z")

    def test_missing_birth_time_falls_back_to_the_first_transcript_timestamp(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "transcript.jsonl")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write('{"type":"user","timestamp":"2026-10-13T12:00:00.000Z"}\n')
                handle.write('{"type":"assistant","timestamp":"2026-10-13T12:01:00.000Z"}\n')
            self.assertEqual(
                board_interrupt.session_began_at_from_transcript(path),
                "2026-10-13T12:00:00.000Z",
            )
            self.assertIsNone(
                board_interrupt.session_began_at_from_stat(types.SimpleNamespace())
            )

    def test_skip_reason_when_no_transcript_or_start(self):
        self.assertEqual(board_interrupt.presence_skip_reason(None), "no transcript_path")
        self.assertEqual(board_interrupt.presence_skip_reason(""), "no transcript_path")
        with tempfile.TemporaryDirectory() as folder:
            missing = os.path.join(folder, "missing.jsonl")
            self.assertEqual(
                board_interrupt.presence_skip_reason(missing),
                "no session start from transcript",
            )
            empty = os.path.join(folder, "empty.jsonl")
            Path(empty).write_text("", encoding="utf-8")
            os.utime(empty, (0, 0))
            began = board_interrupt.session_began_at_from_transcript(empty)
            self.assertIsNone(began)

    def test_cheap_state_includes_a_pending_withdrawal_until_it_is_delivered(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "orchestrator.db")
            connection = sqlite3.connect(path)
            connection.executescript(
                """
                CREATE TABLE board_message(record_id TEXT,number INTEGER,kind TEXT,
                  ack_required INTEGER,withdrawn_at TEXT,expires_at TEXT,
                  author_session TEXT,thread_root_record_id TEXT,withdrawn_reason TEXT,
                  title TEXT,created_at TEXT);
                CREATE TABLE board_receipt(message_record_id TEXT,reader_session TEXT,
                  delivered_at TEXT,acknowledged_at TEXT,audience_at_posting INTEGER);
                CREATE TABLE hosted_board_message_cache(id TEXT,kind TEXT,payload TEXT);
                CREATE TABLE hosted_board_receipt_cache(message_id TEXT,reader_session TEXT,
                  delivered_at TEXT,acknowledged_at TEXT,audience_at_posting INTEGER);
                CREATE TABLE board_withdrawal_delivery(record_id TEXT PRIMARY KEY,
                  reader_session TEXT,message_record_id TEXT,source TEXT,
                  delivered_at TEXT,UNIQUE(reader_session,message_record_id));
                CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT);
                INSERT INTO schema_meta VALUES
                  ('board_hosted_refresh_at','2026-10-30T12:00:00.000Z');
                INSERT INTO board_message VALUES
                  ('message-id',7,'notice',0,datetime('now','-1 minute'),
                   '2026-10-31T12:00:00.000Z','author',NULL,'author',
                   'Load gate: HOLD',datetime('now','-10 minutes'));
                INSERT INTO board_receipt VALUES
                  ('message-id','reader',datetime('now','-5 minutes'),NULL,1);
                INSERT INTO hosted_board_message_cache VALUES
                  ('hosted-withdrawn','notice',json_object(
                    'threadRootId',NULL,
                    'withdrawnAt',datetime('now','-4 minutes'),
                    'authorSession','hosted-author',
                    'title','Hosted gate: HOLD',
                    'createdAt',datetime('now','-10 minutes'),
                    'expiresAt',datetime('now','+1 day'),
                    'ackRequired',0));
                INSERT INTO hosted_board_receipt_cache VALUES
                  ('hosted-withdrawn','reader',datetime('now','-5 minutes'),NULL,1);
                """
            )
            connection.commit()
            try:
                with orchestrator_store(path):
                    candidates, _ = board_interrupt.cheap_state("reader", 300)
                    self.assertNotIn("withdrawn:7", candidates)
                    connection.execute(
                        "UPDATE board_message SET withdrawn_at=datetime('now','-4 minutes') "
                        "WHERE record_id='message-id'"
                    )
                    connection.commit()
                    candidates, _ = board_interrupt.cheap_state("reader", 300)
                    self.assertIn("withdrawn:7", candidates)
                    self.assertIn("withdrawn:hosted-withdrawn", candidates)
                    connection.execute(
                        "INSERT INTO board_message VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                        (
                            "replacement-id",
                            8,
                            "notice",
                            0,
                            None,
                            "2026-10-31T12:00:00.000Z",
                            "author",
                            None,
                            "author",
                            "Load gate: HOLD",
                            datetime.now(timezone.utc).isoformat(),
                        ),
                    )
                    connection.commit()
                    candidates, _ = board_interrupt.cheap_state("reader", 300)
                    self.assertIn("withdrawn:7", candidates)
                    connection.execute(
                        "INSERT INTO board_receipt VALUES (?,?,?,?,?)",
                        ("replacement-id", "reader", None, None, 1),
                    )
                    connection.commit()
                    candidates, _ = board_interrupt.cheap_state("reader", 300)
                    self.assertNotIn("withdrawn:7", candidates)
                    connection.execute(
                        "INSERT INTO hosted_board_message_cache VALUES (?,?,json_object("
                        "'threadRootId',NULL,'withdrawnAt',NULL,'authorSession',?,"
                        "'title',?,'createdAt',datetime('now'),'expiresAt',"
                        "datetime('now','+1 day'),'ackRequired',0))",
                        (
                            "hosted-replacement",
                            "notice",
                            "hosted-author",
                            "Hosted gate: HOLD",
                        ),
                    )
                    connection.commit()
                    candidates, _ = board_interrupt.cheap_state("reader", 300)
                    self.assertIn("withdrawn:hosted-withdrawn", candidates)
                    connection.execute(
                        "INSERT INTO hosted_board_receipt_cache VALUES (?,?,?,?,?)",
                        ("hosted-replacement", "reader", None, None, 1),
                    )
                    connection.commit()
                    candidates, _ = board_interrupt.cheap_state("reader", 300)
                    self.assertNotIn("withdrawn:hosted-withdrawn", candidates)
                    connection.execute(
                        "INSERT INTO board_withdrawal_delivery VALUES (?,?,?,?,?)",
                        (
                            "delivery-id",
                            "reader",
                            "message-id",
                            "local",
                            "2026-10-30T11:01:00.000Z",
                        ),
                    )
                    connection.commit()
                    candidates, _ = board_interrupt.cheap_state("reader", 300)
                    self.assertNotIn("withdrawn:7", candidates)
            finally:
                connection.close()

    def test_cheap_state_keeps_ordinary_candidates_without_withdrawal_table(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "orchestrator.db")
            connection = sqlite3.connect(path)
            connection.executescript(
                """
                CREATE TABLE board_message(record_id TEXT,number INTEGER,kind TEXT,
                  ack_required INTEGER,withdrawn_at TEXT,expires_at TEXT,
                  author_session TEXT,thread_root_record_id TEXT);
                CREATE TABLE board_receipt(message_record_id TEXT,reader_session TEXT,
                  delivered_at TEXT,acknowledged_at TEXT);
                CREATE TABLE hosted_board_message_cache(id TEXT,kind TEXT,payload TEXT);
                CREATE TABLE hosted_board_receipt_cache(message_id TEXT,reader_session TEXT,
                  delivered_at TEXT,acknowledged_at TEXT);
                CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT);
                INSERT INTO schema_meta VALUES
                  ('board_hosted_refresh_at','2026-10-30T12:00:00.000Z');
                INSERT INTO board_message VALUES
                  ('local-live',8,'notice',0,NULL,'2099-10-31T12:00:00.000Z',
                   'author',NULL),
                  ('local-withdrawn',9,'notice',0,'2026-10-30T11:00:00.000Z',
                   '2099-10-31T12:00:00.000Z','author',NULL);
                INSERT INTO board_receipt VALUES
                  ('local-withdrawn','reader','2026-10-30T10:00:00.000Z',NULL);
                INSERT INTO hosted_board_message_cache VALUES
                  ('hosted-live','notice',
                   '{"withdrawnAt":null,"expiresAt":"2099-10-31T12:00:00.000Z",' ||
                   '"authorSession":"author","ackRequired":false,"threadRootId":null}'),
                  ('hosted-withdrawn','notice',
                   '{"withdrawnAt":"2026-10-30T11:00:00.000Z",' ||
                   '"expiresAt":"2099-10-31T12:00:00.000Z",' ||
                   '"authorSession":"author","ackRequired":false,"threadRootId":null}');
                INSERT INTO hosted_board_receipt_cache VALUES
                  ('hosted-withdrawn','reader','2026-10-30T10:00:00.000Z',NULL);
                """
            )
            connection.commit()
            try:
                with orchestrator_store(path):
                    candidates, _ = board_interrupt.cheap_state("reader", 300)
                    self.assertIn("8", candidates)
                    self.assertIn("hosted-live", candidates)
                    self.assertFalse(any(item.startswith("withdrawn:") for item in candidates))
            finally:
                connection.close()


if __name__ == "__main__":
    unittest.main()
