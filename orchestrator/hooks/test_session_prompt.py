"""First prompt, warm marker, expiry, retry, and worker bypass."""
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location(
    "session_prompt", Path(__file__).with_name("session-prompt.py")
)
prompt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prompt)


class SessionPromptHook(unittest.TestCase):
    def run_hook(self, root, worker=""):
        payload = {"cwd": root, "session_id": "prompt-owner"}
        output = io.StringIO()
        with (
            mock.patch.object(sys, "stdin", io.StringIO(json.dumps(payload))),
            mock.patch.object(sys, "stdout", output),
            mock.patch.dict(os.environ, {
                "BOTTEGA_STATE_HOME": root, "BOTTEGA_RUN_ID": worker,
                "BOTTEGA_GLOBAL_USE": "on",
            }),
        ):
            prompt.main()
        return output.getvalue()

    def test_first_prompt_reaches_session_start_and_current_marker_avoids_the_cli(self):
        with tempfile.TemporaryDirectory() as root:
            marker = Path(root) / "orchestrator" / "session-prompt"
            marker.mkdir(parents=True)
            marker = marker / hashlib.sha256(b"prompt-owner").hexdigest()

            def publish(*_args, **_kwargs):
                marker.touch()
                return subprocess.CompletedProcess([], 0, "Flow 7 work.", "")

            with mock.patch.object(prompt.subprocess, "run", side_effect=publish) as cli:
                self.assertIn("Flow 7 work.", self.run_hook(root))
                self.assertEqual(self.run_hook(root), "")
                cli.assert_called_once()
                when = time.time() - prompt.MARKER_LIFETIME_SECONDS - 1
                os.utime(marker, (when, when))
                self.assertIn("Flow 7 work.", self.run_hook(root))
                self.assertEqual(cli.call_count, 2)

    def test_failed_open_retries_on_the_next_prompt_and_workers_skip(self):
        with tempfile.TemporaryDirectory() as root:
            with mock.patch.object(prompt.subprocess, "run", side_effect=[
                subprocess.TimeoutExpired("session start", 5),
                subprocess.CompletedProcess([], 0, "Flow 8 work.", ""),
            ]) as cli:
                self.assertEqual(self.run_hook(root, worker="run-id"), "")
                cli.assert_not_called()
                self.assertIn("session start --source user-prompt", self.run_hook(root))
                self.assertIn("Flow 8 work.", self.run_hook(root))
                self.assertEqual(cli.call_count, 2)
