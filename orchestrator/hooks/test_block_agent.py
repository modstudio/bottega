import importlib.util
import io
import json
import os
import sqlite3
import tempfile
import time
import unittest
import uuid
from contextlib import redirect_stderr
from unittest.mock import patch


PATH = os.path.join(os.path.dirname(__file__), "block-agent.py")


class SpawnIdentityTest(unittest.TestCase):
    def load_hook(self, database):
        previous = os.environ.get("BOTTEGA_ORCHESTRATOR_DB")
        os.environ["BOTTEGA_ORCHESTRATOR_DB"] = database
        try:
            spec = importlib.util.spec_from_file_location("block_agent", PATH)
            block_agent = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(block_agent)
            return block_agent
        finally:
            if previous is None:
                os.environ.pop("BOTTEGA_ORCHESTRATOR_DB", None)
            else:
                os.environ["BOTTEGA_ORCHESTRATOR_DB"] = previous

    def test_logged_spawn_has_version_seven_record_id(self):
        with tempfile.TemporaryDirectory() as folder:
            database = os.path.join(folder, "orchestrator.db")
            connection = sqlite3.connect(database)
            connection.execute(
                """CREATE TABLE spawn (
                  record_id TEXT NOT NULL UNIQUE, at TEXT NOT NULL, session_id TEXT, cwd TEXT,
                  event TEXT, subagent_type TEXT, description TEXT, prompt_bytes INTEGER,
                  decision TEXT NOT NULL, why TEXT NOT NULL
                )"""
            )
            connection.close()
            block_agent = self.load_hook(database)
            block_agent.log("allowed", "test", {}, "PreToolUse", {})
            connection = sqlite3.connect(database)
            record_id = connection.execute("SELECT record_id FROM spawn").fetchone()[0]
            connection.close()
            parsed = uuid.UUID(record_id)
            self.assertEqual(parsed.version, 7)
            self.assertEqual(record_id, str(parsed))

    def test_fallback_uuid_has_version_variant_and_current_timestamp(self):
        with tempfile.TemporaryDirectory() as folder:
            block_agent = self.load_hook(os.path.join(folder, "orchestrator.db"))
            before_ms = int(time.time() * 1000)
            with patch.object(block_agent.uuid, "uuid7", None, create=True):
                minted = block_agent.mint_uuid7()
            after_ms = int(time.time() * 1000)

            self.assertEqual(minted.version, 7)
            self.assertEqual(minted.variant, uuid.RFC_4122)
            timestamp_ms = minted.int >> 80
            self.assertLessEqual(before_ms, timestamp_ms)
            self.assertLessEqual(timestamp_ms, after_ms)

    def test_uuid_failure_takes_the_fail_open_write_failure_path(self):
        with tempfile.TemporaryDirectory() as folder:
            database = os.path.join(folder, "orchestrator.db")
            sqlite3.connect(database).close()
            block_agent = self.load_hook(database)
            stderr = io.StringIO()
            with patch.object(
                block_agent.uuid,
                "uuid7",
                side_effect=RuntimeError("mint failed"),
                create=True,
            ):
                with redirect_stderr(stderr):
                    block_agent.log("allowed", "test", {}, "PreToolUse", {})

            self.assertEqual(
                stderr.getvalue().split(": ", 1)[1],
                "spawn not logged (RuntimeError: mint failed)\n",
            )
            with open(block_agent.FALLBACK_LOG) as fallback:
                row = fallback.read().splitlines()
            self.assertEqual(len(row), 1)
            self.assertTrue(row[0].startswith("\t"))
            self.assertIn("\tallowed\ttest", row[0])

    def test_unresolved_store_reports_to_stderr_without_writing_in_cwd(self):
        with tempfile.TemporaryDirectory() as folder:
            block_agent = self.load_hook(" ")
            stderr = io.StringIO()
            previous = os.getcwd()
            try:
                os.chdir(folder)
                with redirect_stderr(stderr):
                    block_agent.log("denied", "test", {}, "PreToolUse", {})
            finally:
                os.chdir(previous)

            self.assertIn("orchestrator store path unresolved", stderr.getvalue())
            self.assertIn("\tdenied\ttest", stderr.getvalue())
            self.assertEqual(os.listdir(folder), [])

    def test_machine_harness_setting_admits_native_agent_with_distinct_decision(self):
        with tempfile.TemporaryDirectory() as folder:
            block_agent = self.load_hook(os.path.join(folder, "orchestrator.db"))
            payload = {
                "hook_event_name": "PreToolUse",
                "tool_name": "Agent",
                "tool_input": {"description": "implement the change", "prompt": "work"},
            }
            with (
                patch("sys.stdin", io.StringIO(json.dumps(payload))),
                patch.object(block_agent, "harness_delegated_keys", return_value=["delegation.implement"]),
                patch.object(block_agent, "log") as logged,
                patch("sys.stdout", new_callable=io.StringIO) as stdout,
            ):
                self.assertEqual(block_agent.main(), 0)

            self.assertEqual(stdout.getvalue(), "")
            self.assertEqual(logged.call_args.args[0:2], ("harness-delegation", "delegation.implement"))

    def test_machine_config_read_failure_keeps_the_existing_gate(self):
        with tempfile.TemporaryDirectory() as folder:
            block_agent = self.load_hook(os.path.join(folder, "orchestrator.db"))
            with patch.object(block_agent.subprocess, "run", side_effect=OSError("unavailable")):
                self.assertEqual(block_agent.harness_delegated_keys(), [])

    def test_cli_rows_enable_exactly_the_harness_delegation_settings(self):
        with tempfile.TemporaryDirectory() as folder:
            block_agent = self.load_hook(os.path.join(folder, "orchestrator.db"))
            harness_rows = json.dumps([
                {"key": "delegation.implement", "value": "external", "scope": "machine"},
                {"key": "delegation.review", "value": "harness", "scope": "machine"},
                {"key": "autonomy.stage.review", "value": "auto", "scope": "machine"},
            ])
            external_rows = json.dumps([
                {"key": "delegation.implement", "value": "external", "scope": "machine"},
                {"key": "delegation.review", "value": "external", "scope": "machine"},
            ])
            with patch.object(
                block_agent.subprocess,
                "run",
                return_value=block_agent.subprocess.CompletedProcess([], 0, harness_rows, ""),
            ):
                self.assertEqual(block_agent.harness_delegated_keys(), ["delegation.review"])
            with patch.object(
                block_agent.subprocess,
                "run",
                return_value=block_agent.subprocess.CompletedProcess([], 0, external_rows, ""),
            ):
                self.assertEqual(block_agent.harness_delegated_keys(), [])

    def run_denied_candidate(self, block_agent, passes, environ=None):
        payload = {
            "hook_event_name": "PreToolUse",
            "tool_name": "Agent",
            "session_id": "session-1",
            "tool_input": {"description": "implement the change", "prompt": "work"},
        }
        with (
            patch("sys.stdin", io.StringIO(json.dumps(payload))),
            patch.object(block_agent, "harness_delegated_keys", return_value=[]),
            patch.object(block_agent, "override_passes", return_value=passes) as lookup,
            patch.object(block_agent, "log") as logged,
            patch.dict(os.environ, environ or {}),
            patch("sys.stdout", new_callable=io.StringIO) as stdout,
        ):
            self.assertEqual(block_agent.main(), 0)
        return stdout.getvalue(), logged, lookup

    def test_denial_names_the_override_entry_for_the_session(self):
        with tempfile.TemporaryDirectory() as folder:
            block_agent = self.load_hook(os.path.join(folder, "orchestrator.db"))
            out, logged, lookup = self.run_denied_candidate(block_agent, False)
        reason = json.loads(out)["hookSpecificOutput"]["permissionDecisionReason"]
        self.assertIn("override grant --code hook.delegation-blocked", reason)
        self.assertIn("--subject-kind session --subject-id 'session-1'", reason)
        lookup.assert_called_once_with("hook.delegation-blocked", "session", "session-1")
        self.assertEqual(logged.call_args.args[0], "denied")

    def test_a_recorded_override_allows_and_logs_the_entry(self):
        with tempfile.TemporaryDirectory() as folder:
            block_agent = self.load_hook(os.path.join(folder, "orchestrator.db"))
            out, logged, _ = self.run_denied_candidate(block_agent, True)
        self.assertEqual(out, "")
        self.assertEqual(logged.call_args.args[0:2], ("allowed", "override-entry"))

    def test_the_old_environment_bypass_no_longer_allows(self):
        with tempfile.TemporaryDirectory() as folder:
            block_agent = self.load_hook(os.path.join(folder, "orchestrator.db"))
            out, logged, _ = self.run_denied_candidate(
                block_agent, False, {"BOTTEGA_ALLOW_AGENT": "1"}
            )
        self.assertIn("deny", out)
        self.assertEqual(logged.call_args.args[0], "denied")
        with open(PATH) as source:
            self.assertNotIn("os.environ.get(\"BOTTEGA_ALLOW", source.read())

    def test_the_allowlist_and_web_declaration_skip_the_lookup(self):
        with tempfile.TemporaryDirectory() as folder:
            block_agent = self.load_hook(os.path.join(folder, "orchestrator.db"))
            payload = {
                "hook_event_name": "PreToolUse",
                "tool_name": "Agent",
                "tool_input": {"subagent_type": "claude-code-guide", "prompt": "x"},
            }
            with (
                patch("sys.stdin", io.StringIO(json.dumps(payload))),
                patch.object(block_agent, "harness_delegated_keys", return_value=[]),
                patch.object(block_agent, "override_passes") as lookup,
                patch.object(block_agent, "log"),
            ):
                self.assertEqual(block_agent.main(), 0)
            lookup.assert_not_called()


if __name__ == "__main__":
    unittest.main()
