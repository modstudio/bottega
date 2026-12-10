import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import hook_paths


os.environ.setdefault("BOTTEGA_ORCHESTRATOR_DB", os.path.join(tempfile.gettempdir(), "heartbeat-guard-test.db"))
SPEC = importlib.util.spec_from_file_location(
    "heartbeat_guard", Path(__file__).with_name("heartbeat-guard.py")
)
heartbeat_guard = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(heartbeat_guard)


class Result:
    def __init__(self, data):
        self.stdout = json.dumps({"schema_version": 2, "kind": "run", "data": data}) + "\n"


class HeartbeatGuardRunIdentityTest(unittest.TestCase):
    def test_real_process_scan_ignores_narrow_columns(self):
        session_id = "live-heartbeat-session"
        process = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import time; time.sleep(30)",
                "padding-" * 20,
                "/runtime/copy/orch-heartbeat.sh",
                session_id,
            ]
        )
        try:
            with patch.dict(os.environ, {"COLUMNS": "40"}, clear=False):
                os.environ.pop("BOTTEGA_HEARTBEAT_PROCESS_LIST", None)
                self.assertTrue(heartbeat_guard.heartbeat_armed(session_id))
        finally:
            process.terminate()
            process.wait(timeout=5)

    def test_requests_alone_print_nothing(self):
        output = io.StringIO()
        with (
            patch.object(heartbeat_guard, "live_runs", return_value=[]),
            patch.object(heartbeat_guard, "live_landing_ids", return_value=[]),
            patch.object(sys, "stdin", io.StringIO('{"session_id":"session"}')),
            redirect_stdout(output),
        ):
            self.assertEqual(heartbeat_guard.main(), 0)
        self.assertEqual(output.getvalue(), "")

    def test_current_run_listing_uuid_is_enforced(self):
        run_id = "00000000-0000-4000-8000-000000000042"
        with patch.object(
            heartbeat_guard.subprocess,
            "run",
            return_value=Result(
                {
                    "record_id": run_id,
                    "number": 42,
                    "session_id": "session",
                    "status": "running",
                }
            ),
        ):
            self.assertEqual(heartbeat_guard.live_runs("session"), [(run_id, "running")])

    def test_retired_integer_identity_fails_open(self):
        with patch.object(
            heartbeat_guard.subprocess,
            "run",
            return_value=Result({"id": 42, "session_id": "session", "status": "running"}),
        ):
            self.assertIsNone(heartbeat_guard.live_runs("session"))

    def test_running_and_asking_runs_print_counted_line_without_titles(self):
        output = io.StringIO()
        rows = [
            ("00000000-0000-4000-8000-000000000001", "running"),
            ("00000000-0000-4000-8000-000000000002", "asking"),
        ]
        with (
            patch.object(heartbeat_guard, "live_runs", return_value=rows),
            patch.object(heartbeat_guard, "live_landing_ids", return_value=[]),
            patch.object(heartbeat_guard, "heartbeat_armed", return_value=False),
            patch.object(heartbeat_guard, "first_observation", return_value=True),
            patch.object(sys, "stdin", io.StringIO('{"session_id":"session"}')),
            redirect_stdout(output),
        ):
            self.assertEqual(heartbeat_guard.main(), 0)
        message = json.loads(output.getvalue())
        self.assertEqual(message["decision"], "block")
        self.assertEqual(
            message["reason"],
            f"Heartbeat off: 1 run · 0 landings · 1 worker question. Arm: "
            f"{hook_paths.heartbeat_path()} session",
        )
        self.assertNotIn("Need a ruling", message["reason"])

    def test_unreadable_landing_store_prints_unknown(self):
        output = io.StringIO()
        with (
            patch.object(heartbeat_guard, "live_runs", return_value=[]),
            patch.object(heartbeat_guard, "live_landing_ids", return_value=None),
            patch.object(heartbeat_guard, "heartbeat_armed", return_value=False),
            patch.object(heartbeat_guard, "first_observation", return_value=False),
            patch.object(sys, "stdin", io.StringIO('{"session_id":"session"}')),
            redirect_stdout(output),
        ):
            self.assertEqual(heartbeat_guard.main(), 0)
        message = json.loads(output.getvalue())
        self.assertEqual(
            message["systemMessage"],
            f"Heartbeat off: 0 runs · landings unknown · 0 worker questions. Arm: "
            f"{hook_paths.heartbeat_path()} session",
        )

    def test_distribution_arm_uses_the_configured_installed_binary(self):
        output = io.StringIO()
        rows = [("00000000-0000-4000-8000-000000000001", "running")]
        with (
            patch.object(
                heartbeat_guard,
                "configured_bottega_bin",
                return_value="/installed/executable",
            ),
            patch.object(hook_paths, "checkout_hooks", return_value=False),
            patch.object(heartbeat_guard, "live_runs", return_value=rows),
            patch.object(heartbeat_guard, "live_landing_ids", return_value=[]),
            patch.object(heartbeat_guard, "heartbeat_armed", return_value=False),
            patch.object(heartbeat_guard, "first_observation", return_value=True),
            patch.object(sys, "stdin", io.StringIO('{"session_id":"session"}')),
            redirect_stdout(output),
        ):
            self.assertEqual(heartbeat_guard.main(), 0)
        message = json.loads(output.getvalue())
        self.assertIn(
            "Arm: BOTTEGA_BIN=/installed/executable "
            f"{hook_paths.heartbeat_path()} session",
            message["reason"],
        )

    def test_distribution_arm_without_installed_binary_prints_only_the_remedy(self):
        output = io.StringIO()
        rows = [("00000000-0000-4000-8000-000000000001", "running")]
        with (
            patch.object(
                heartbeat_guard,
                "configured_bottega_bin",
                return_value=None,
            ),
            patch.object(hook_paths, "checkout_hooks", return_value=False),
            patch.object(heartbeat_guard, "live_runs", return_value=rows),
            patch.object(heartbeat_guard, "live_landing_ids", return_value=[]),
            patch.object(heartbeat_guard, "heartbeat_armed", return_value=False),
            patch.object(heartbeat_guard, "first_observation", return_value=True),
            patch.object(sys, "stdin", io.StringIO('{"session_id":"session"}')),
            redirect_stdout(output),
        ):
            self.assertEqual(heartbeat_guard.main(), 0)
        message = json.loads(output.getvalue())
        self.assertIn(
            "Arm: "
            + hook_paths.arm_context(
                "session",
                checkout=False,
                executable=None,
            ),
            message["reason"],
        )
        self.assertNotIn(hook_paths.heartbeat_path(), message["reason"])

    def test_unresolved_landing_store_is_unknowable(self):
        with patch.object(heartbeat_guard, "landing_db_path", return_value=""):
            self.assertIsNone(heartbeat_guard.live_landing_ids("session"))


if __name__ == "__main__":
    unittest.main()
