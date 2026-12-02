"""Timeout diagnostics for the real heartbeat shell, exercised only in CI."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

from heartbeat_decision_fixture import stage_heartbeat_sources


CHILD_PROCESS_TIMEOUT_SECONDS = 8
SESSION = "fixture-session"
try:
    os.getloadavg()
except OSError:
    LOAD_PATTERN = r"(?:\d+(?:\.\d+)?|unavailable)"
else:
    LOAD_PATTERN = r"\d+(?:\.\d+)?"
TIMEOUT_DETAIL = re.compile(
    rf"budget=1s elapsed=(\d+)s load={LOAD_PATTERN}"
)


class HeartbeatTimeoutProcessTest(unittest.TestCase):
    def run_heartbeat(self, mode):
        with tempfile.TemporaryDirectory() as root:
            checkout = Path(root)
            hooks = checkout / "orchestrator" / "hooks"
            binary = checkout / "bin"
            shell_temp = checkout / "tmp"
            hooks.mkdir(parents=True)
            binary.mkdir()
            shell_temp.mkdir()
            stage_heartbeat_sources(hooks)

            fake = binary / "bottega"
            notices = json.dumps(
                [
                    {
                        "noticeId": "condition:1",
                        "kind": "worker-gate-tooling-change",
                        "subject": "run:01990000-0000-7000-8000-000000000002",
                        "label": "run 1",
                        "detail": "inspect the run deliberately.",
                        "ownerSession": SESSION,
                    }
                ],
                separators=(",", ":"),
            )
            fake.write_text(
                f"""#!/bin/sh
case "$*" in
  "question inbox --all --active --json") printf '[]\n' ;;
  "machine monitor --notices --json"|"machine monitor --notices --json --skip-board-refresh")
    if [ "$FIXTURE_MODE" = "monitor-timeout" ]; then
      printf '%s\n' "$$" >"$FIXTURE_SLEEP_PID"
      exec sleep 30
    fi
    if [ "$FIXTURE_MODE" = "ack-timeout" ]; then
      printf '%s\n' '{notices}'
    else
      printf '[]\n'
    fi ;;
  "machine monitor --ack-notices condition:1 --json")
    printf '%s\n' "$$" >"$FIXTURE_SLEEP_PID"
    exec sleep 30 ;;
  *) exit 0 ;;
esac
""",
                encoding="utf-8",
            )
            fake.chmod(0o755)

            real_mktemp = shutil.which("mktemp")
            self.assertIsNotNone(real_mktemp, "fixture requires mktemp")
            mktemp = binary / "mktemp"
            mktemp.write_text(
                f'''#!/bin/sh
exec {real_mktemp} -p "$MKTEMP_DIR" "$@"
''',
                encoding="utf-8",
            )
            mktemp.chmod(0o755)

            sleep_pid = checkout / "sleep.pid"
            completed = subprocess.run(
                ["bash", str(hooks / "orch-heartbeat.sh"), SESSION, "0.01", "1"],
                cwd=checkout,
                env={
                    **os.environ,
                    "PATH": f"{binary}{os.pathsep}{os.environ['PATH']}",
                    "MKTEMP_DIR": str(shell_temp),
                    "BOTTEGA_MAIN_CHECKOUT": str(checkout),
                    "BOTTEGA_ORCHESTRATOR_DB": str(checkout / "absent.db"),
                    "FIXTURE_MODE": mode,
                    "FIXTURE_SLEEP_PID": str(sleep_pid),
                    "NOTICE_TIMEOUT_SECONDS": "1",
                },
                capture_output=True,
                text=True,
                timeout=CHILD_PROCESS_TIMEOUT_SECONDS,
                check=True,
            )

            if sleep_pid.exists():
                pid = int(sleep_pid.read_text(encoding="utf-8"))
                with self.assertRaises(ProcessLookupError):
                    os.kill(pid, 0)
            return completed.stdout

    def assert_timeout_detail(self, output, call):
        degraded = next(line for line in output.splitlines() if "DEGRADED" in line)
        self.assertIn(f"call={call}", degraded)
        detail = TIMEOUT_DETAIL.search(degraded)
        self.assertIsNotNone(detail, degraded)
        self.assertGreaterEqual(int(detail.group(1)), 1)

    def test_monitor_notices_timeout_names_call_budget_elapsed_and_load(self):
        output = self.run_heartbeat("monitor-timeout")

        self.assert_timeout_detail(output, "monitor notices")

    def test_notice_acknowledgement_timeout_names_call_budget_elapsed_and_load(self):
        output = self.run_heartbeat("ack-timeout")

        self.assert_timeout_detail(output, "notice acknowledgement")

    def test_successful_notices_call_has_no_timeout_detail(self):
        output = self.run_heartbeat("success")

        self.assertNotIn("call=", output)


if __name__ == "__main__":
    unittest.main()
