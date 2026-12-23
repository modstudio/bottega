import importlib.util
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


HOOKS = Path(__file__).parent
FIXTURES = HOOKS.parent.parent / "shared"


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HOOKS / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


heartbeat_decision = load("heartbeat_decision_adapter_test", "heartbeat-decision.py")
board_observation = load("heartbeat_board_observation_test", "heartbeat-board-observation.py")


class HeartbeatBoardObservationTest(unittest.TestCase):
    def setUp(self):
        self.store = tempfile.NamedTemporaryFile(suffix=".db")
        connection = sqlite3.connect(self.store.name)
        connection.executescript(
            """
            CREATE TABLE board_message (
              record_id TEXT PRIMARY KEY, number INTEGER, kind TEXT, purpose TEXT,
              author_session TEXT, title TEXT, expires_at TEXT, withdrawn_at TEXT,
              thread_root_record_id TEXT, created_at TEXT
            );
            CREATE TABLE board_receipt (
              message_record_id TEXT, reader_session TEXT, delivered_at TEXT
            );
            CREATE TABLE board_message_tag (
              message_record_id TEXT, kind TEXT, value TEXT, origin TEXT
            );
            CREATE TABLE hosted_board_message_cache (
              id TEXT PRIMARY KEY, kind TEXT, thread_root_id TEXT, payload TEXT
            );
            CREATE TABLE hosted_board_receipt_cache (
              message_id TEXT, reader_session TEXT, delivered_at TEXT
            );
            CREATE TABLE hosted_board_message_tag_cache (
              message_id TEXT, kind TEXT, value TEXT, origin TEXT
            );
            CREATE TABLE session_board_hold (
              record_id TEXT, session_id TEXT, message_record_id TEXT,
              created_at TEXT, released_at TEXT, release_reason TEXT
            );
            """
        )
        connection.execute(
            "INSERT INTO board_message VALUES (?,?,?,?,?,?,?,?,?,?)",
            (
                "root-1", 12, "notice", "request", "asking-session", "Need a ruling",
                "2099-01-15T09:00:00.000Z", None, None, "2026-10-30T00:00:00.000Z",
            ),
        )
        connection.commit()
        connection.close()

    def tearDown(self):
        self.store.close()

    def observe(self):
        return board_observation.observe_board_requests(
            self.store.name,
            "asking-session",
            heartbeat_decision.redact_secret_shaped,
        )

    def open(self):
        rows = self.observe()
        return heartbeat_decision.open_board_requests(
            rows["roots"], rows["replies"], "asking-session", 1_800_000_000,
            lambda _key: None,
        )

    def reply(self, record_id, author, delivered):
        connection = sqlite3.connect(self.store.name)
        connection.execute(
            "INSERT INTO board_message VALUES (?,?,?,?,?,?,?,?,?,?)",
            (record_id, 13, "reply", None, author, None, None, None, "root-1", "2027-01-15T07:00:00.000Z"),
        )
        connection.execute(
            "INSERT INTO board_receipt VALUES (?,?,?)",
            (record_id, "asking-session", delivered),
        )
        connection.commit()
        connection.close()

    def store_for(self, state):
        """Return the board store path that realizes one fixture input state."""
        if state == "absent":
            return self.store.name + ".absent"
        if state == "unreadable":
            unreadable = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
            unreadable.write(b"this is not a sqlite database" * 20)
            unreadable.close()
            self.addCleanup(os.unlink, unreadable.name)
            return unreadable.name
        if state == "present-empty":
            connection = sqlite3.connect(self.store.name)
            connection.execute("DELETE FROM board_message")
            connection.commit()
            connection.close()
        return self.store.name

    def test_shared_missing_input_fixtures(self):
        cases = json.loads((FIXTURES / "proof-board-missing-input.json").read_text())
        for case in cases:
            with self.subTest(case["name"]):
                rows = board_observation.observe_board_requests(
                    self.store_for(case["input"]),
                    "asking-session",
                    heartbeat_decision.redact_secret_shaped,
                )
                self.assertEqual(rows["observation"], case["observation"])
                self.assertEqual(len(rows["roots"]), case["roots"])
                self.tearDown()
                self.setUp()

    def run_script(self, script, *args, stdin=None):
        return subprocess.run(
            [sys.executable, str(HOOKS / script), *args],
            input=stdin, capture_output=True, text=True, timeout=30,
        )

    def test_unreadable_store_prints_unknown_not_zero_requests(self):
        unreadable = self.store_for("unreadable")
        observed = self.run_script(
            "heartbeat-board-observation.py", unreadable, "asking-session"
        )
        self.assertEqual(observed.returncode, 0, observed.stderr)
        rows = json.loads(observed.stdout)
        self.assertEqual(rows["observation"], "unknown")
        self.assertIn("DatabaseError", rows["reason"])
        decided = self.run_script(
            "heartbeat-decision.py", "requests", "asking-session", "fixture-project",
            stdin=observed.stdout,
        )
        self.assertEqual(decided.returncode, 0, decided.stderr)
        self.assertTrue(decided.stdout.startswith("UNKNOWN\t"), decided.stdout)
        self.assertNotIn("STATE", decided.stdout)

    def test_store_path_that_cannot_be_statted_is_unknown_not_absent(self):
        if os.geteuid() == 0:
            self.skipTest("root can stat through a mode 000 directory")
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory, True)
        store = os.path.join(directory, "board.db")
        open(store, "w").close()
        os.chmod(directory, 0)
        self.addCleanup(os.chmod, directory, 0o700)
        observed = self.run_script("heartbeat-board-observation.py", store, "asking-session")
        self.assertEqual(json.loads(observed.stdout)["observation"], "unknown")

    def test_payload_that_is_not_an_object_is_unknown_not_a_crash(self):
        connection = sqlite3.connect(self.store.name)
        connection.execute(
            "INSERT INTO hosted_board_message_cache VALUES (?,?,?,?)",
            ("hosted-null", "request", None, "null"),
        )
        connection.commit()
        connection.close()
        observed = self.run_script(
            "heartbeat-board-observation.py", self.store.name, "asking-session"
        )
        self.assertEqual(observed.returncode, 0, observed.stderr)
        self.assertEqual(json.loads(observed.stdout)["observation"], "unknown")

    def test_projection_and_policy_release_only_for_delivered_external_reply(self):
        projected = self.observe()
        self.assertEqual(projected["roots"][0]["title"], "Need a ruling")
        self.assertEqual([row["id"] for row in self.open()], ["root-1"])

        self.reply("self-reply", "asking-session", "2027-01-15T08:00:00.000Z")
        self.assertEqual([row["id"] for row in self.open()], ["root-1"])

        self.reply("undelivered-reply", "answering-session", None)
        self.assertEqual([row["id"] for row in self.open()], ["root-1"])

        self.reply("delivered-reply", "answering-session", "2027-01-15T08:00:00.000Z")
        self.assertEqual(self.open(), [])

    def test_local_root_projects_task_tags(self):
        connection = sqlite3.connect(self.store.name)
        connection.executemany(
            "INSERT INTO board_message_tag VALUES (?,?,?,?)",
            [
                ("root-1", "task", "DEV-2", "sender"),
                ("root-1", "topic", "heartbeat", "sender"),
                ("root-1", "task", "DEV-1", "inferred"),
            ],
        )
        connection.commit()
        connection.close()
        self.assertEqual(self.observe()["roots"][0]["task_keys"], ["DEV-2"])

    def test_inferred_task_tag_does_not_suppress_open_request(self):
        connection = sqlite3.connect(self.store.name)
        connection.execute(
            "INSERT INTO board_message_tag VALUES (?,?,?,?)",
            ("root-1", "task", "DEV-1", "inferred"),
        )
        connection.commit()
        connection.close()

        projected = self.observe()
        self.assertEqual(projected["roots"][0]["task_keys"], [])
        self.assertEqual(
            heartbeat_decision.open_board_requests(
                projected["roots"], projected["replies"], "asking-session",
                1_800_000_000, lambda _key: True,
            ),
            projected["roots"],
        )

    def test_withdrawn_held_notice_projects_and_releases(self):
        connection = sqlite3.connect(self.store.name)
        connection.execute(
            "INSERT INTO session_board_hold VALUES (?,?,?,?,?,?)",
            (
                "hold-1", "asking-session", "root-1",
                "2026-10-30T01:00:00.000Z", None, None,
            ),
        )
        connection.execute(
            "UPDATE board_message SET withdrawn_at=? WHERE record_id='root-1'",
            ("2026-10-30T02:00:00.000Z",),
        )
        connection.commit()
        connection.close()

        projected = self.observe()
        self.assertEqual(
            projected["holds"],
            [{
                "message_id": "root-1", "session_id": "asking-session",
                "created_at": "2026-10-30T01:00:00.000Z", "title": "Need a ruling",
            }],
        )
        open_holds, releases = heartbeat_decision.resolve_board_holds(
            projected["roots"], projected["replies"], projected["holds"], 1_800_000_000
        )
        self.assertEqual(open_holds, [])
        self.assertEqual(releases[0].reason, "withdrawn")

    def test_store_without_hold_table_still_projects_roots_and_replies(self):
        connection = sqlite3.connect(self.store.name)
        connection.execute("DROP TABLE session_board_hold")
        connection.commit()
        connection.close()
        self.reply("delivered-reply", "answering-session", "2027-01-15T08:00:00.000Z")

        projected = self.observe()
        self.assertEqual([root["id"] for root in projected["roots"]], ["root-1"])
        self.assertEqual([reply["root_id"] for reply in projected["replies"]], ["root-1"])
        self.assertEqual(projected["holds"], [])

    def test_secret_shaped_title_is_redacted(self):
        connection = sqlite3.connect(self.store.name)
        connection.execute("UPDATE board_message SET title=? WHERE record_id='root-1'", ("token=abc",))
        connection.commit()
        connection.close()
        self.assertEqual(
            self.observe()["roots"][0]["title"],
            "[withheld: assignment]",
        )

    def test_hosted_projection_and_delivered_reply_release(self):
        connection = sqlite3.connect(self.store.name)
        root_payload = json.dumps(
            {
                "title": "Hosted ruling",
                "purpose": "request",
                "authorSession": "asking-session",
                "expiresAt": "2099-01-15T09:00:00.000Z",
            }
        )
        fallback_payload = json.dumps(
            {
                "title": "Origin fallback",
                "purpose": "information",
                "origin": {"session": "origin-session"},
                "expiresAt": "2099-01-15T09:00:00.000Z",
            }
        )
        reply_payload = json.dumps({"authorSession": "answering-session"})
        connection.execute(
            "INSERT INTO hosted_board_message_cache VALUES (?,?,?,?)",
            ("hosted-root", "notice", None, root_payload),
        )
        connection.execute(
            "INSERT INTO hosted_board_message_cache VALUES (?,?,?,?)",
            ("fallback-root", "notice", None, fallback_payload),
        )
        connection.execute(
            "INSERT INTO hosted_board_message_cache VALUES (?,?,?,?)",
            ("hosted-reply", "reply", "hosted-root", reply_payload),
        )
        connection.executemany(
            "INSERT INTO hosted_board_message_tag_cache VALUES (?,?,?,?)",
            [
                ("hosted-root", "task", "DEV-9", "sender"),
                ("hosted-root", "task", "DEV-8", "inferred"),
            ],
        )
        connection.commit()
        connection.close()

        projected = self.observe()
        hosted_root = next(row for row in projected["roots"] if row["id"] == "hosted-root")
        fallback_root = next(row for row in projected["roots"] if row["id"] == "fallback-root")
        self.assertEqual(hosted_root["author_session"], "asking-session")
        self.assertEqual(hosted_root["task_keys"], ["DEV-9"])
        self.assertEqual(fallback_root["author_session"], "origin-session")
        self.assertIn("hosted-root", [row["id"] for row in self.open()])

        connection = sqlite3.connect(self.store.name)
        connection.execute(
            "INSERT INTO hosted_board_receipt_cache VALUES (?,?,?)",
            ("hosted-reply", "asking-session", "2027-01-15T08:00:00.000Z"),
        )
        connection.commit()
        connection.close()
        self.assertNotIn("hosted-root", [row["id"] for row in self.open()])

    def test_assignment_shaped_secret_titles_are_redacted(self):
        for title, expected in (
            ("token=xyz", "[withheld: assignment]"),
            ("rotate key=abc123", "rotate [withheld: assignment]"),
            ("password=value", "[withheld: assignment]"),
        ):
            with self.subTest(title=title):
                connection = sqlite3.connect(self.store.name)
                connection.execute(
                    "UPDATE board_message SET title=? WHERE record_id='root-1'", (title,)
                )
                connection.commit()
                connection.close()
                self.assertEqual(
                    self.observe()["roots"][0]["title"],
                    expected,
                )

        connection = sqlite3.connect(self.store.name)
        connection.execute(
            "UPDATE board_message SET title='api_key: abc' WHERE record_id='root-1'"
        )
        connection.commit()
        connection.close()
        self.assertEqual(
            self.observe()["roots"][0]["title"],
            "[withheld: assignment]",
        )

        connection = sqlite3.connect(self.store.name)
        connection.execute(
            "UPDATE board_message SET title='keyboard layout' WHERE record_id='root-1'"
        )
        connection.commit()
        connection.close()
        self.assertEqual(self.observe()["roots"][0]["title"], "keyboard layout")


if __name__ == "__main__":
    unittest.main()
