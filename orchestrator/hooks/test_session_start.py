#!/usr/bin/env python3
"""The SessionStart explore hook always passes the verb's result through without blocking."""

import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location(
    "session_start", Path(__file__).with_name("session-start.py")
)
session_start = importlib.util.module_from_spec(spec)
spec.loader.exec_module(session_start)


class SessionStartHook(unittest.TestCase):
    def run_hook(self, payload, result=None, environment=None):
        stdout = io.StringIO()
        controlled_environment = dict(os.environ)
        controlled_environment.pop("BOTTEGA_RUN_ID", None)
        controlled_environment.update(environment or {})
        patches = [
            mock.patch.object(sys, "stdin", io.StringIO(json.dumps(payload))),
            mock.patch.object(sys, "stdout", stdout),
            mock.patch.dict(os.environ, controlled_environment, clear=True),
        ]
        if result is not None:
            patches.append(mock.patch.object(session_start.subprocess, "run", return_value=result))
        with patches[0], patches[1], patches[2]:
            if len(patches) > 3:
                with patches[3]:
                    code = session_start.main()
            else:
                code = session_start.main()
        rendered = stdout.getvalue()
        return code, json.loads(rendered) if rendered else None

    def test_passes_cursor_line_as_session_context(self):
        result = session_start.subprocess.CompletedProcess([], 0, "cursor 7 explore\n", "")
        with mock.patch.object(session_start, "claude_harness_pid", return_value=27721):
            code, output = self.run_hook(
                {"cwd": "/tmp/project", "session_id": "session"}, result
            )
        self.assertEqual(code, 0)
        self.assertEqual(
            output["hookSpecificOutput"]["additionalContext"], "cursor 7 explore"
        )

    def test_passes_harness_pid_and_every_session_start_source(self):
        result = session_start.subprocess.CompletedProcess([], 0, "cursor 7 explore\n", "")
        for source in ("startup", "resume", "clear", "compact"):
            with self.subTest(source=source), mock.patch.object(
                session_start, "claude_harness_pid", return_value=27721
            ), mock.patch.object(
                session_start.subprocess, "run", return_value=result
            ) as run:
                self.run_hook({"cwd": "/tmp/project", "session_id": f"session-{source}", "source": source})
                self.assertEqual(run.call_args.args[0], [
                    session_start.bottega_bin(), "session", "start",
                    "--harness-pid", "27721", "--source", source,
                ])

    def test_finds_claude_harness_in_real_child_process_trees(self):
        with tempfile.TemporaryDirectory() as directory:
            claude = Path(directory) / "claude"
            shutil.copy2(sys.executable, claude)
            probe = Path(directory) / "probe.py"
            module_path = repr(str(Path(session_start.__file__)))
            probe.write_text(
                "import importlib.util, shlex, subprocess, sys\n"
                "spec = importlib.util.spec_from_file_location"
                f"('session_start_probe', {module_path})\n"
                "module = importlib.util.module_from_spec(spec)\n"
                "spec.loader.exec_module(module)\n"
                "mode = sys.argv[1]\n"
                "if mode == 'direct':\n"
                "    subprocess.run([sys.executable, __file__, 'nested'], check=True)\n"
                "elif mode == 'shell':\n"
                "    command = f'{shlex.quote(sys.executable)} {shlex.quote(__file__)} nested'\n"
                "    subprocess.run(['/bin/sh', '-c', command], check=True)\n"
                "else:\n"
                "    print(module.claude_harness_pid())\n"
            )
            for mode in ("direct", "shell"):
                with self.subTest(mode=mode):
                    process = subprocess.Popen(
                        [str(claude), str(probe), mode],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                    )
                    stdout, stderr = process.communicate()
                    self.assertEqual(process.returncode, 0, stderr)
                    self.assertEqual(int(stdout.strip()), process.pid)

    def test_falls_back_to_parent_pid_when_proc_is_unavailable(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(
            session_start.os, "getppid", return_value=27721
        ):
            missing_proc = str(Path(directory) / "no-proc")
            self.assertEqual(
                session_start.claude_harness_pid(proc_root=missing_proc), 27721
            )

    def test_existing_proc_without_claude_ancestor_returns_none(self):
        with tempfile.TemporaryDirectory() as directory:
            proc = Path(directory)
            process = proc / "42"
            process.mkdir()
            (process / "cmdline").write_bytes(b"python\0probe.py\0")
            (process / "status").write_text("Name:\tpython\nPPid:\t1\n")
            self.assertIsNone(session_start.claude_harness_pid(42, proc))

    def test_skips_publication_with_remedy_when_no_claude_ancestor_exists(self):
        result = session_start.subprocess.CompletedProcess([], 0, "cursor 7 explore\n", "")
        with mock.patch.object(
            session_start, "claude_harness_pid", return_value=None
        ), mock.patch.object(session_start.subprocess, "run", return_value=result) as run:
            _, output = self.run_hook({"cwd": "/tmp/project", "session_id": "session"})
        self.assertEqual(
            run.call_args.args[0],
            [session_start.bottega_bin(), "session", "start", "--source", "startup"],
        )
        text = output["hookSpecificOutput"]["additionalContext"]
        self.assertIn("publication skipped", text)
        self.assertIn("start a new Claude session or run /clear", text)

    def test_missing_session_is_a_nonblocking_remedied_line(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            code, output = self.run_hook({"cwd": "/tmp/project"})
        self.assertEqual(code, 0)
        text = output["hookSpecificOutput"]["additionalContext"]
        self.assertIn("could not establish", text)
        self.assertIn("cleared by:", text)

    def test_empty_command_output_is_a_nonblocking_remedied_line(self):
        result = session_start.subprocess.CompletedProcess([], 1, "", "")
        code, output = self.run_hook(
            {"cwd": "/tmp/project", "session_id": "session"}, result
        )
        self.assertEqual(code, 0)
        text = output["hookSpecificOutput"]["additionalContext"]
        self.assertIn("command exited 1", text)
        self.assertIn("cleared by:", text)

    def test_delegated_run_exits_without_output(self):
        with mock.patch.dict(os.environ, {"BOTTEGA_RUN_ID": "run"}, clear=True):
            code, output = self.run_hook(
                {"cwd": "/tmp/project", "session_id": "session"},
                environment={"BOTTEGA_RUN_ID": "run"},
            )
        self.assertEqual(code, 0)
        self.assertIsNone(output)


if __name__ == "__main__":
    unittest.main()
