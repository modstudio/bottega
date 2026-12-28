#!/usr/bin/env python3
"""Gate the SessionStart additionalContext budget without calling bottega."""
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import registered_scope
import hook_paths

spec = importlib.util.spec_from_file_location(
    "session_brief", Path(__file__).with_name("session-brief.py")
)
session_brief = importlib.util.module_from_spec(spec)
spec.loader.exec_module(session_brief)


def stubbed_session_brief_commands(test_case, overrides):
    outputs = {
        ("doc", "resumes"): json.dumps({"open": [], "unreadable": []}),
        ("question", "inbox"): json.dumps({
            "cwd_registered": True,
            "project": "bottega",
            "rows": [],
        }),
        ("workflow", "fix-defect", "--waiting"): json.dumps({
            "cwd_registered": True,
            "project": "bottega",
            "state": {
                "waiting": [],
                "unworked": [],
                "unscored": [],
                "blocked": None,
            },
        }),
        ("agent", "context", "--cwd"): json.dumps({"registered": False}),
        ("board", "read"): json.dumps({
            "notices": [],
            "warning": None,
            "withheldOlderCount": 0,
        }),
        ("machine", "monitor"): "[]",
    }
    outputs.update(overrides)

    def start(_bottega, *args, **_kwargs):
        process = mock.Mock()
        process.args = args
        process.poll.return_value = 0
        return process

    def wait(process, _deadline):
        args = process.args
        for command, output in outputs.items():
            if args[:len(command)] == command:
                return SimpleNamespace(returncode=0, stdout=output, stderr="")
        test_case.fail(f"unexpected subprocess command: {args}")

    return start, wait


class AssembleAdditionalContext(unittest.TestCase):
    def assemble(self, budget, **sections):
        text = session_brief.assemble_additional_context(budget=budget, **sections)
        self.assertLessEqual(len(text), budget)
        return text

    def test_budget_constant_stays_under_the_harness_cap(self):
        self.assertEqual(session_brief.HOOK_CONTEXT_MAX_CHARS, 9000)

    def test_startup_heartbeat_uses_the_shared_checkout_decision(self):
        heartbeat = str(Path(session_brief.__file__).with_name("orch-heartbeat.sh"))
        for checkout, expected in (
            (
                True,
                f"Arm under Monitor from the main checkout: {heartbeat} session-a",
            ),
            (
                False,
                f"Arm under Monitor: BOTTEGA_BIN=/installed/bottega {heartbeat} session-a",
            ),
        ):
            with self.subTest(checkout=checkout):
                stdin = io.StringIO(json.dumps({
                    "cwd": "/tmp",
                    "session_id": "session-a",
                    "source": "startup",
                }))
                stdout = io.StringIO()
                start, wait = stubbed_session_brief_commands(self, {})
                environment = {"HOME": "/tmp", "BOTTEGA_BIN": "/installed/bottega"}
                with mock.patch.dict(session_brief.os.environ, environment, clear=True):
                    with mock.patch.object(session_brief.sys, "stdin", stdin):
                        with mock.patch.object(session_brief.sys, "stdout", stdout):
                            with mock.patch.object(session_brief, "_start", side_effect=start):
                                with mock.patch.object(session_brief, "_wait", side_effect=wait):
                                    with mock.patch.object(
                                        session_brief,
                                        "_start_settings_apply",
                                        return_value=(None, None, None),
                                    ):
                                        with mock.patch.object(session_brief.os, "access", return_value=True):
                                            with mock.patch.object(
                                                hook_paths, "checkout_hooks", return_value=checkout
                                            ):
                                                with mock.patch.object(
                                                    session_brief.subprocess, "run"
                                                ):
                                                    with mock.patch.object(
                                                        session_brief.subprocess, "Popen"
                                                    ):
                                                        code = session_brief.main()

                self.assertEqual(code, 0)
                context = json.loads(stdout.getvalue())["hookSpecificOutput"][
                    "additionalContext"
                ]
                self.assertIn(expected, context)

    def test_session_start_context_cap_is_shared_and_appends_only_the_pointer(self):
        cap = json.loads(
            Path(session_brief.__file__).with_name("session-start-context.json").read_text()
        )["SESSION_START_CONTEXT_MAX_CHARS"]
        under = "x" * cap
        self.assertEqual(session_brief._with_full_context_pointer(under, "session-a"), under)
        over = under + "x"
        self.assertEqual(
            session_brief._with_full_context_pointer(over, "session-a"),
            over + "\nFull context: bottega agent context show --session session-a",
        )

    def test_compact_first_act_is_last_when_context_fits(self):
        text = session_brief._with_compact_first_act("brief", "compact", "session-a")
        self.assertEqual(
            text,
            "brief\n" + session_brief.COMPACT_FIRST_ACT.format(session="session-a"),
        )

    def test_compact_first_act_and_pointer_cover_the_cap_boundary(self):
        cap = session_brief.SESSION_START_CONTEXT_MAX_CHARS
        first_act = session_brief.COMPACT_FIRST_ACT.format(session="session-a")
        pointer = "Full context: bottega agent context show --session session-a"

        for brief_length in range(cap - len(first_act) - 2, cap + 2):
            with self.subTest(brief_length=brief_length):
                brief = "x" * brief_length
                text = session_brief._with_full_context_pointer(
                    session_brief._with_compact_first_act(brief, "compact", "session-a"),
                    "session-a",
                )
                self.assertTrue(len(text) <= cap or pointer in text)
                self.assertEqual(text.startswith(first_act + "\n"), len(text) > cap)

    def test_compact_first_act_is_absent_for_other_session_start_sources(self):
        for source in ("resume", "startup", "clear"):
            with self.subTest(source=source):
                self.assertEqual(
                    session_brief._with_compact_first_act("brief", source, "session-a"), "brief"
                )

    def test_compact_main_records_the_emitted_context_size(self):
        stdin = io.StringIO(json.dumps({
            "cwd": "/tmp",
            "session_id": "session-a",
            "source": "compact",
        }))
        stdout = io.StringIO()

        start, wait = stubbed_session_brief_commands(self, {
            ("agent", "context", "brief"): "compact context brief",
        })

        with mock.patch.dict(session_brief.os.environ, {"HOME": "/tmp"}, clear=True):
            with mock.patch.object(session_brief.sys, "stdin", stdin):
                with mock.patch.object(session_brief.sys, "stdout", stdout):
                    with mock.patch.object(session_brief, "_start", side_effect=start):
                        with mock.patch.object(session_brief, "_wait", side_effect=wait):
                            with mock.patch.object(
                                session_brief,
                                "_start_settings_apply",
                                return_value=(None, None, None),
                            ):
                                with mock.patch.object(session_brief.subprocess, "run"):
                                    with mock.patch.object(
                                        session_brief.subprocess, "Popen"
                                    ) as popen:
                                        code = session_brief.main()

        self.assertEqual(code, 0)
        emitted = json.loads(stdout.getvalue())["hookSpecificOutput"][
            "additionalContext"
        ]
        self.assertIn(
            session_brief.COMPACT_FIRST_ACT.format(session="session-a"), emitted
        )
        command = popen.call_args.args[0]
        chars = command[command.index("--chars") + 1]
        self.assertEqual(chars, str(len(emitted)))

    def test_writing_guide_reaches_registered_sessions_from_every_source_only(self):
        guide = "Writing a task\nTitle (max 80)"
        for source in ("startup", "resume", "clear", "compact"):
            for registered in (True, False):
                with self.subTest(source=source, registered=registered):
                    context_json = {"registered": registered}
                    if registered:
                        context_json.update(text="autonomy", writingGuide=guide)
                    stdin = io.StringIO(json.dumps({
                        "cwd": "/tmp", "session_id": "session-a", "source": source,
                    }))
                    stdout = io.StringIO()
                    start, wait = stubbed_session_brief_commands(self, {
                        ("agent", "context", "--cwd"): json.dumps(context_json),
                        ("agent", "context", "brief"): "context brief",
                    })
                    with mock.patch.dict(session_brief.os.environ, {"HOME": "/tmp"}, clear=True), \
                            mock.patch.object(session_brief.sys, "stdin", stdin), \
                            mock.patch.object(session_brief.sys, "stdout", stdout), \
                            mock.patch.object(session_brief, "_start", side_effect=start), \
                            mock.patch.object(session_brief, "_wait", side_effect=wait), \
                            mock.patch.object(
                                session_brief, "_start_settings_apply",
                                return_value=(None, None, None),
                            ), \
                            mock.patch.object(session_brief.subprocess, "run"), \
                            mock.patch.object(session_brief.subprocess, "Popen"):
                        self.assertEqual(session_brief.main(), 0)
                    context = json.loads(stdout.getvalue())["hookSpecificOutput"][
                        "additionalContext"
                    ]
                    self.assertEqual(context.count(guide), 1 if registered else 0)

    def test_presence_timeout_keeps_the_normal_context(self):
        stdin = io.StringIO(json.dumps({
            "cwd": "/tmp",
            "session_id": "session-a",
            "source": "compact",
        }))
        stdout = io.StringIO()
        start, wait = stubbed_session_brief_commands(self, {
            ("agent", "context", "brief"): "compact context brief",
        })

        with mock.patch.dict(session_brief.os.environ, {"HOME": "/tmp"}, clear=True):
            with mock.patch.object(session_brief.sys, "stdin", stdin):
                with mock.patch.object(session_brief.sys, "stdout", stdout):
                    with mock.patch.object(session_brief, "_start", side_effect=start):
                        with mock.patch.object(session_brief, "_wait", side_effect=wait):
                            with mock.patch.object(
                                session_brief,
                                "_start_settings_apply",
                                return_value=(None, None, None),
                            ):
                                with mock.patch.object(
                                    session_brief.subprocess,
                                    "run",
                                    side_effect=subprocess.TimeoutExpired("presence", 1),
                                ):
                                    with mock.patch.object(session_brief.subprocess, "Popen"):
                                        code = session_brief.main()

        self.assertEqual(code, 0)
        context = json.loads(stdout.getvalue())["hookSpecificOutput"][
            "additionalContext"
        ]
        self.assertIn("compact context brief", context)
        self.assertNotIn("brief failed:", context)

    def test_later_assembly_failure_is_emitted_without_injection_recording(self):
        stdin = io.StringIO(json.dumps({
            "cwd": "/tmp",
            "session_id": "session-a",
            "source": "compact",
        }))
        stdout = io.StringIO()
        start, _wait = stubbed_session_brief_commands(self, {})

        with mock.patch.dict(session_brief.os.environ, {"HOME": "/tmp"}, clear=True):
            with mock.patch.object(session_brief.sys, "stdin", stdin):
                with mock.patch.object(session_brief.sys, "stdout", stdout):
                    with mock.patch.object(session_brief, "_start", side_effect=start):
                        with mock.patch.object(
                            session_brief, "_wait", side_effect=RuntimeError("broken")
                        ):
                            with mock.patch.object(
                                session_brief,
                                "_start_settings_apply",
                                return_value=(None, None, None),
                            ):
                                with mock.patch.object(session_brief.subprocess, "run"):
                                    with mock.patch.object(
                                        session_brief, "_record_injection"
                                    ) as record_injection:
                                        code = session_brief.main()

        self.assertEqual(code, 0)
        context = json.loads(stdout.getvalue())["hookSpecificOutput"][
            "additionalContext"
        ]
        self.assertIn("brief failed: RuntimeError at collect command results", context)
        self.assertIn("bottega agent context show --session session-a", context)
        record_injection.assert_not_called()

    def test_failure_after_assembly_preserves_output_and_records_injection(self):
        stdin = io.StringIO(json.dumps({
            "cwd": "/tmp",
            "session_id": "session-a",
            "source": "startup",
        }))
        stdout = io.StringIO()
        monitor_notice = {
            "kind": "board-notice",
            "subject": "board:7",
            "label": "board:7",
            "detail": "notice",
            "noticeId": "board:7",
            "ownerSession": "session-a",
        }
        start, wait = stubbed_session_brief_commands(self, {
            ("agent", "context", "--cwd"): "invalid context response",
            ("machine", "monitor"): json.dumps([monitor_notice]),
        })

        with mock.patch.dict(session_brief.os.environ, {"HOME": "/tmp"}, clear=True):
            with mock.patch.object(session_brief.sys, "stdin", stdin):
                with mock.patch.object(session_brief.sys, "stdout", stdout):
                    with mock.patch.object(session_brief, "_start", side_effect=start):
                        with mock.patch.object(session_brief, "_wait", side_effect=wait):
                            with mock.patch.object(
                                session_brief,
                                "_start_settings_apply",
                                return_value=(None, None, None),
                            ):
                                with mock.patch.object(session_brief.subprocess, "run"):
                                    with mock.patch.object(
                                        session_brief,
                                        "monitor_lines",
                                        side_effect=RuntimeError("broken"),
                                    ):
                                        with mock.patch.object(
                                            session_brief, "_record_injection"
                                        ) as record_injection:
                                            code = session_brief.main()

        self.assertEqual(code, 0)
        emitted = json.loads(stdout.getvalue())
        self.assertEqual(
            emitted["systemMessage"],
            "Autonomy response was invalid; autonomy state is unknown.",
        )
        context = emitted["hookSpecificOutput"]["additionalContext"]
        self.assertIn("Context writes:", context)
        self.assertIn("brief failed: RuntimeError at deliver monitor notices", context)
        self.assertIn("bottega agent context show --session session-a", context)
        record_injection.assert_called_once()

    def test_injection_recording_detaches_with_final_utf8_size(self):
        with mock.patch.object(session_brief.subprocess, "Popen") as popen:
            session_brief._record_injection(
                "/bin/bottega", "/tmp", {}, "session-a", "compact", "é\nfull"
            )
        command = popen.call_args.args[0]
        self.assertEqual(command[-6:], ["--bytes", "7", "--lines", "2", "--chars", "6"])
        self.assertTrue(popen.call_args.kwargs["start_new_session"])

    def test_session_start_groups_a_multi_kind_monitor_batch(self):
        groups = (
            ("terminal-close-out-held", 16),
            ("unscored-run", 16),
            ("worker-gate-tooling-change", 2),
        )
        monitor_notices = []
        for kind, count in groups:
            for index in range(count):
                monitor_notices.append({
                    "noticeId": f"condition:{len(monitor_notices) + 1}",
                    "kind": kind,
                    "subject": f"run:{index + 1}",
                    "label": f"run {index + 1}",
                    "detail": f"{kind} detail",
                    "ownerSession": "session-a",
                })
        stdin = io.StringIO(json.dumps({
            "cwd": "/tmp",
            "session_id": "session-a",
            "source": "startup",
        }))
        stdout = io.StringIO()

        start, wait = stubbed_session_brief_commands(self, {
            ("machine", "monitor"): json.dumps(monitor_notices),
        })

        completed = SimpleNamespace(returncode=0, stdout="", stderr="")
        with mock.patch.dict(session_brief.os.environ, {"HOME": "/tmp"}, clear=True):
            with mock.patch.object(session_brief.sys, "stdin", stdin):
                with mock.patch.object(session_brief.sys, "stdout", stdout):
                    with mock.patch.object(session_brief, "_start", side_effect=start):
                        with mock.patch.object(session_brief, "_wait", side_effect=wait):
                            with mock.patch.object(
                                session_brief,
                                "_start_settings_apply",
                                return_value=(None, None, None),
                            ):
                                with mock.patch.object(
                                    session_brief.subprocess, "run", return_value=completed
                                ):
                                    with mock.patch.object(session_brief.subprocess, "Popen"):
                                        code = session_brief.main()

        self.assertEqual(code, 0)
        context = json.loads(stdout.getvalue())["hookSpecificOutput"]["additionalContext"]
        monitor_lines = [
            line for line in context.splitlines() if line.startswith("MONITOR ")
        ]
        self.assertEqual(len(monitor_lines), 3, context)
        self.assertEqual(
            [line.split()[1] for line in monitor_lines],
            [kind for kind, _count in groups],
        )

    def test_injection_recording_launch_failure_reports_stderr(self):
        output = "assembled hook output"
        errors = io.StringIO()
        with mock.patch.object(
            session_brief.subprocess, "Popen", side_effect=OSError("cannot launch")
        ):
            with mock.patch("sys.stderr", errors):
                session_brief._record_injection(
                    "/bin/bottega", "/tmp", {}, "session-a", "startup", output
                )
        self.assertEqual(
            errors.getvalue(),
            "session-brief: injection recording failed: cannot launch\n",
        )

    def test_filed_issue_sections_accept_current_uuid_run_ids(self):
        run_id = "00000000-0000-4000-8000-000000000042"
        self.assertTrue(
            session_brief._valid_filed_issue_loop_run(
                {"runId": run_id, "job": "issue-worker", "issueKey": "DEV-42"}
            )
        )
        self.assertTrue(
            session_brief._valid_blocked_issue_tree(
                {"runId": run_id, "path": "/tmp/tree", "why": "held"}
            )
        )
        self.assertFalse(
            session_brief._valid_filed_issue_loop_run(
                {"runId": 42, "job": "issue-worker", "issueKey": "DEV-42"}
            )
        )

    def board_completed(self, body="body", withheld=0):
        return SimpleNamespace(
            returncode=0,
            stdout=json.dumps({
                "notices": [{
                    "id": "7",
                    "text": (
                        "BOARD NOTICE 7 from operator\n"
                        "Title: Important title\n"
                        "Acknowledgement: required; run bottega board ack 7\n> " + body
                    ),
                    "oneLine": (
                        "Board message 7: Important title — from operator; "
                        "acknowledgement required. bottega board thread 7 shows the body."
                    ),
                    "ackRequired": True,
                }],
                "warning": None,
                "withheldOlderCount": withheld,
            }),
        )

    def test_session_start_keeps_full_board_delivery_when_it_fits(self):
        full, ids, titles, count, _withheld = session_brief._board_start_slice(
            self.board_completed()
        )
        context, mode, notice = session_brief.assemble_session_start_context(
            {"autonomy": "protected"}, full, titles, count, budget=500
        )
        self.assertEqual(mode, "full")
        self.assertIsNone(notice)
        self.assertIn("Acknowledgement: required", context)
        output = {"hookSpecificOutput": {"additionalContext": context}}
        self.assertEqual(session_brief._emitted_board_ids(output, full, ids), ["7"])

    def test_session_start_degrades_to_titles_without_stamping(self):
        full, ids, titles, count, _withheld = session_brief._board_start_slice(
            self.board_completed("body" * 100)
        )
        context, mode, notice = session_brief.assemble_session_start_context(
            {"autonomy": "protected"}, full, titles, count, budget=220
        )
        self.assertEqual(mode, "titles")
        self.assertIsNone(notice)
        self.assertIn("Important title", context)
        self.assertNotIn("bodybody", context)
        output = {"hookSpecificOutput": {"additionalContext": context}}
        self.assertEqual(session_brief._emitted_board_ids(output, full, ids), [])

    def test_session_start_degrades_to_count_without_stamping(self):
        full, ids, titles, count, _withheld = session_brief._board_start_slice(
            self.board_completed("body" * 100)
        )
        context, mode, notice = session_brief.assemble_session_start_context(
            {"autonomy": "protected" * 8}, full, titles, count, budget=90
        )
        self.assertEqual(mode, "count")
        self.assertEqual(notice, "1 board message is waiting; bottega board read shows them.")
        self.assertNotIn("Important title", context)
        output = {"hookSpecificOutput": {"additionalContext": context}}
        self.assertEqual(session_brief._emitted_board_ids(output, full, ids), [])

    def test_new_session_sees_the_withheld_older_message_notice(self):
        _full, _ids, _titles, _count, withheld = session_brief._board_start_slice(
            self.board_completed(withheld=3)
        )
        self.assertEqual(
            session_brief._withheld_board_notice(withheld),
            "3 unexpired board messages posted before this session were withheld; "
            "bottega board read shows them.",
        )

    def test_board_start_slice_accepts_string_ids_for_post_emit_delivery(self):
        completed = SimpleNamespace(
            returncode=0,
            stdout=json.dumps([{"id": "7", "text": "notice one", "oneLine": "one"}, {"id": "8", "text": "notice two", "oneLine": "two"}]),
        )
        full, ids, titles, count, withheld = session_brief._board_start_slice(completed)
        self.assertEqual((full, ids, titles, count, withheld), (session_brief.BOARD_CONTEXT_LINE + "\n\nnotice one\n\nnotice two", ["7", "8"], session_brief.BOARD_CONTEXT_LINE + "\none\ntwo", 2, 0))

    def test_board_start_slice_carries_one_boundary_line_for_one_or_several_messages(self):
        for count in (1, 3):
            with self.subTest(count=count):
                rows = [
                    {"id": str(index + 1), "text": f"notice {index}", "oneLine": f"title {index}"}
                    for index in range(count)
                ]
                completed = SimpleNamespace(returncode=0, stdout=json.dumps(rows))
                full, _ids, titles, _count, _withheld = session_brief._board_start_slice(completed)
                self.assertEqual(full.count(session_brief.BOARD_CONTEXT_LINE), 1)
                self.assertEqual(titles.count(session_brief.BOARD_CONTEXT_LINE), 1)

    def test_board_start_slice_keeps_accepting_integer_ids_for_post_emit_delivery(self):
        completed = SimpleNamespace(
            returncode=0,
            stdout=json.dumps([{"id": 7, "text": "notice one", "oneLine": "one"}, {"id": 8, "text": "notice two", "oneLine": "two"}]),
        )
        self.assertEqual(session_brief._board_start_slice(completed)[1], ["7", "8"])

    def test_board_start_slice_accepts_hosted_uuid_ids(self):
        hosted = "01990000-0000-7000-8000-000000000099"
        completed = SimpleNamespace(
            returncode=0,
            stdout=json.dumps([{"id": hosted, "text": "hosted notice", "oneLine": "hosted"}]),
        )
        self.assertEqual(session_brief._board_start_slice(completed)[1], [hosted])

    def test_board_start_slice_accepts_delivery_envelope_and_renders_warning(self):
        completed = SimpleNamespace(
            returncode=0,
            stdout=json.dumps({
                "notices": [{"id": "7", "text": "notice", "oneLine": "title"}],
                "warning": "Hosted board cache is unverified.",
            }),
        )
        self.assertEqual(session_brief._board_start_slice(completed)[:3], (session_brief.BOARD_CONTEXT_LINE + "\n\nnotice\n\nHosted board cache is unverified.", ["7"], session_brief.BOARD_CONTEXT_LINE + "\ntitle\nHosted board cache is unverified."))

    def test_board_start_slice_renders_warning_with_no_notices(self):
        completed = SimpleNamespace(
            returncode=0,
            stdout=json.dumps({
                "notices": [],
                "warning": "Hosted board cache is unverified.",
            }),
        )
        self.assertEqual(session_brief._board_start_slice(completed)[:2], ("Hosted board cache is unverified.", []))

    def test_board_start_slice_reports_a_malformed_response(self):
        completed = SimpleNamespace(
            returncode=0,
            stdout=json.dumps([{"id": "not-an-id", "text": "notice", "oneLine": "title"}]),
        )
        self.assertEqual(session_brief._board_start_slice(completed)[0], "Board could not be read; bottega board read shows it.")

    def test_board_start_slice_reports_a_timed_out_claim(self):
        completed = SimpleNamespace(returncode=-1, stdout="")
        full, ids, titles, count, withheld = session_brief._board_start_slice(completed)
        self.assertEqual(full, "Board could not be read; bottega board read shows it.")
        self.assertEqual((ids, titles, count, withheld), ([], full, 0, 0))

    def test_board_dropped_for_budget_has_no_post_emit_delivery_ids(self):
        board = "board notice " * 30
        context = self.assemble(100, autonomy="protected", board=board, issues="filed issue")
        output = {"hookSpecificOutput": {"additionalContext": context}}
        self.assertEqual(session_brief._emitted_board_ids(output, board, [7]), [])

    def test_included_board_is_stamped_only_after_emission(self):
        board = "board notice"
        context = self.assemble(100, autonomy="protected", board=board)
        output = {"hookSpecificOutput": {"additionalContext": context}}
        self.assertEqual(session_brief._emitted_board_ids(output, board, [7]), [7])

    def test_keeps_every_section_when_under_budget(self):
        text = self.assemble(
            200,
            resume_offer="resume offer",
            resume_table="resume table",
            inbox="inbox detail",
            issues="filed issues",
            autonomy="autonomy slice",
            extra="heartbeat",
        )
        self.assertEqual(
            text,
            "autonomy slice\nresume offer\nresume table\ninbox detail\nfiled issues\nheartbeat",
        )
        self.assertNotIn("Dropped", text)

    def test_drops_filed_issues_first(self):
        text = self.assemble(
            115,
            resume_offer="resume offer",
            resume_table="",
            inbox="inbox detail",
            issues="x" * 80,
            autonomy="autonomy slice",
            extra="",
        )
        self.assertIn("autonomy slice", text)
        self.assertIn("resume offer", text)
        self.assertIn("inbox detail", text)
        self.assertNotIn("x" * 80, text)
        self.assertIn("Dropped filed issues (bottega workflow fix-defect --waiting).", text)
        self.assertNotIn("inbox detail (bottega question inbox)", text)

    def test_drops_inbox_after_issues_and_never_drops_autonomy_or_resume_offer(self):
        text = self.assemble(
            80,
            resume_offer="resume offer",
            resume_table="",
            inbox="y" * 80,
            issues="x" * 80,
            autonomy="autonomy slice",
            extra="heartbeat",
        )
        self.assertIn("autonomy slice", text)
        self.assertIn("resume offer", text)
        self.assertNotIn("x" * 80, text)
        self.assertNotIn("y" * 80, text)
        self.assertNotIn("\nheartbeat\n", text)
        self.assertFalse(text.endswith("heartbeat"))
        self.assertIn("Dropped", text)
        self.assertTrue(text.startswith("autonomy slice\nresume offer\n"))

    def test_drops_extra_before_resume_table(self):
        extra = "z" * 200
        text = self.assemble(
            120,
            resume_offer="resume offer",
            resume_table="resume table row",
            inbox="",
            issues="",
            autonomy="autonomy slice",
            extra=extra,
        )
        self.assertIn("autonomy slice", text)
        self.assertIn("resume offer", text)
        self.assertIn("resume table row", text)
        self.assertNotIn(extra, text)
        self.assertEqual(
            text,
            "autonomy slice\nresume offer\nresume table row\n"
            "Dropped heartbeat and monitor extra (bottega machine monitor).",
        )

    def test_drops_resume_table_after_extra(self):
        table = "t" * 200
        text = self.assemble(
            200,
            resume_offer="resume offer",
            resume_table=table,
            inbox="",
            issues="",
            autonomy="autonomy slice",
            extra="arm-heartbeat",
        )
        self.assertIn("autonomy slice", text)
        self.assertIn("resume offer", text)
        self.assertNotIn(table, text)
        self.assertNotIn("arm-heartbeat", text)
        self.assertEqual(
            text,
            "autonomy slice\nresume offer\n"
            "Dropped heartbeat and monitor extra (bottega machine monitor) and "
            "resume table (bottega doc resumes).",
        )

    def test_empty_droppables_add_no_drop_note(self):
        text = self.assemble(
            80,
            resume_offer="o" * 60,
            resume_table="",
            inbox="",
            issues="",
            autonomy="a" * 60,
            extra="",
        )
        self.assertNotIn("Dropped", text)
        self.assertTrue(text.startswith("a" * 60))
        self.assertTrue(text.endswith(session_brief.HOOK_CONTEXT_TRUNCATION_MARKER))

    def test_autonomy_slice_keeps_the_release_line(self):
        text = "plan: review (project)\nship to: production (merge into main, then promote to production) (user)"
        rendered, notice = session_brief._autonomy_slice(
            SimpleNamespace(returncode=0, stdout=json.dumps({"registered": True, "text": text}))
        )
        self.assertEqual(rendered, text)
        self.assertIsNone(notice)

    def test_writing_guide_stays_whole_when_the_budget_cuts(self):
        guide = "G" * 40
        text = self.assemble(60, writing_guide=guide, autonomy="A" * 100, board="B" * 100)
        self.assertTrue(text.startswith(guide + "\n"))

    def test_truncates_drop_note_when_protected_plus_note_exceed_budget(self):
        text = self.assemble(
            80,
            resume_offer="resume offer",
            resume_table="",
            inbox="y" * 80,
            issues="x" * 80,
            autonomy="autonomy slice",
            extra="",
        )
        self.assertTrue(text.startswith("autonomy slice\nresume offer\nDropped "))
        self.assertTrue(text.endswith(session_brief.HOOK_CONTEXT_TRUNCATION_MARKER))
        self.assertNotIn("x" * 80, text)
        self.assertNotIn("y" * 80, text)


class InboxQuestions(unittest.TestCase):
    def counts(self, rows):
        return session_brief._inbox_counts(
            json.dumps({"cwd_registered": True, "project": "bottega", "rows": rows})
        )

    def test_reads_worker_and_user_groups_without_reclassifying_rows(self):
        decision = self.counts([
            {"question_id": 21, "group": "worker"},
            {"kind": "workflow", "question_id": 23, "group": "user"},
            {"question_id": 22, "group": "foreign"},
            {"kind": "workflow", "question_id": 24, "group": "unowned"},
        ])
        self.assertEqual(decision.worker, 1)
        self.assertEqual(decision.user, 1)

    def test_foreign_and_unowned_groups_do_not_enter_the_state_key(self):
        decision = self.counts([
            {"question_id": 12, "group": "foreign"},
            {"kind": "workflow", "question_id": 13, "group": "unowned"},
        ])
        self.assertEqual(decision.worker, 0)
        self.assertEqual(decision.user, 0)
        self.assertEqual(decision.state_key, "")

    def test_notices_render_worker_only(self):
        self.assertEqual(
            session_brief._inbox_notices(self.counts([{"question_id": 1, "group": "worker"}])),
            ["1 worker question for this session (bottega question inbox)."],
        )

    def test_notices_render_user_only(self):
        self.assertEqual(
            session_brief._inbox_notices(self.counts([{"question_id": 2, "group": "user"}])),
            ["1 waiting on you (bottega question inbox)."],
        )

    def test_notices_render_worker_and_user(self):
        self.assertEqual(
            session_brief._inbox_notices(self.counts([
                {"question_id": 1, "group": "worker"},
                {"question_id": 2, "group": "user"},
            ])),
            [
                "1 worker question for this session (bottega question inbox).",
                "1 waiting on you (bottega question inbox).",
            ],
        )

    def test_notices_are_empty_without_worker_or_user_groups(self):
        self.assertEqual(
            session_brief._inbox_notices(self.counts([
                {"question_id": 3, "group": "foreign"},
                {"question_id": 4, "group": "unowned"},
            ])),
            [],
        )

    def test_malformed_run_question_invalidates_the_inbox(self):
        with self.assertRaisesRegex(ValueError, "invalid inbox JSON"):
            self.counts([
                {"question_id": 31, "can_answer": True}
            ])

    def test_malformed_workflow_question_invalidates_the_inbox(self):
        with self.assertRaisesRegex(ValueError, "invalid inbox JSON"):
            self.counts([
                {
                    "kind": "workflow",
                    "question_id": "32",
                    "workflow": "release",
                    "session_id": 32,
                    "can_answer": False,
                    "ownership_notice": "operator relay required",
                }
            ])


class WorkerSessionSkip(unittest.TestCase):
    def test_orch_run_id_marks_a_worker_session(self):
        self.assertTrue(registered_scope.orch_worker_session({"BOTTEGA_RUN_ID": "12"}))
        self.assertFalse(registered_scope.orch_worker_session({}))
        self.assertFalse(registered_scope.orch_worker_session({"BOTTEGA_RUN_ID": ""}))

    def test_main_emits_no_context_when_orch_run_id_is_set(self):
        stdin = io.StringIO(json.dumps({"cwd": "/tmp", "session_id": "s"}))
        stdout = io.StringIO()
        with mock.patch.dict(session_brief.os.environ, {"BOTTEGA_RUN_ID": "12"}):
            with mock.patch.object(session_brief.sys, "stdin", stdin):
                with mock.patch.object(session_brief.sys, "stdout", stdout):
                    code = session_brief.main()
        self.assertEqual(code, 0)
        self.assertEqual(stdout.getvalue(), "")


class CompactContextBrief(unittest.TestCase):
    def completed(self, stdout="", returncode=0):
        return SimpleNamespace(returncode=returncode, stdout=stdout, stderr="")

    def test_accepts_a_complete_block(self):
        block = (
            "Context (session session-1) · full: bottega agent context show --task DEV-1844\n"
            "DEV-1844 Architect context\n"
            "  next: implement\n"
            "  open: none\n"
            "In flight: none\n"
            "Waiting: 0 board requests (bottega board read) · 0 questions · "
            "0 filed issues (bottega workflow fix-defect --waiting) · "
            "0 resume briefs (bottega doc resumes)\n"
            "Autonomy: plan review · ship trunk"
        )
        self.assertEqual(
            session_brief._context_brief_slice(self.completed(block), "session-1"), block
        )

    def test_failure_and_timeout_fail_open_with_one_named_remedy_line(self):
        expected = (
            "Context brief unavailable; run "
            "bottega agent context brief --session session-1."
        )
        self.assertEqual(
            session_brief._context_brief_slice(
                self.completed(returncode=1), "session-1"
            ),
            expected,
        )
        self.assertEqual(
            session_brief._context_brief_slice(
                self.completed(returncode=-1), "session-1"
            ),
            expected,
        )
        self.assertEqual(
            session_brief._context_brief_slice(self.completed(""), "session-1"),
            expected,
        )


class MonitorDelivery(unittest.TestCase):
    def notice(self, notice_id="board:7"):
        return {
            "kind": "board-notice",
            "subject": notice_id,
            "label": notice_id,
            "detail": "notice",
            "noticeId": notice_id,
            "ownerSession": "session-1",
        }

    def test_accepts_old_list_shape(self):
        self.assertEqual(
            session_brief._monitor_delivery(json.dumps([self.notice()]), "session-1"),
            ([self.notice()], None, []),
        )

    def test_accepts_new_envelope_shape(self):
        self.assertEqual(
            session_brief._monitor_delivery(
                json.dumps({"notices": [self.notice()], "warning": "cache unverified"}),
                "session-1",
            ),
            ([self.notice()], "cache unverified", []),
        )

    def test_warning_only_has_no_notice_to_acknowledge(self):
        self.assertEqual(
            session_brief._monitor_delivery(
                json.dumps({"notices": [], "warning": "cache unverified"}), "session-1"
            ),
            ([], "cache unverified", []),
        )

    def test_the_notice_id_grammar_belongs_to_the_acknowledgement(self):
        landing = "01990000-0000-7000-8000-000000000099"
        for notice_id in (f"landing:{landing}", "landing:7", "board:7", "condition:007"):
            self.assertEqual(
                session_brief._monitor_delivery(
                    json.dumps([self.notice(notice_id)]), "session-1"
                ),
                ([self.notice(notice_id)], None, []),
            )

    def test_an_id_the_acknowledgement_list_cannot_carry_is_named_while_the_rest_goes_out(self):
        unnameable = self.notice("board:\u00007")
        empty = self.notice("")
        rows = [self.notice(), unnameable, self.notice("board:8,9"), empty]

        delivered, warning, refused = session_brief._monitor_delivery(
            json.dumps(rows), "session-1"
        )

        self.assertEqual((delivered, warning), ([self.notice()], None))
        self.assertEqual(refused, ["board: 7", "board:8 9", "(empty notice id)"])

    def test_rejects_invalid_shape(self):
        with self.assertRaisesRegex(ValueError, "invalid monitor notice JSON"):
            session_brief._monitor_delivery(json.dumps({"warning": "missing notices"}), "session-1")

    def test_the_acknowledgement_asks_for_the_json_result_its_refusals_are_read_from(self):
        self.assertEqual(
            session_brief._monitor_ack_command(
                "/bin/bottega", [{"noticeId": "condition:1"}, {"noticeId": "board:7"}]
            ),
            ["/bin/bottega", "machine", "monitor", "--ack-notices", "condition:1,board:7", "--json"],
        )

    def test_session_start_monitor_explicitly_skips_board_refresh(self):
        self.assertEqual(
            session_brief._monitor_notice_command("/bin/bottega", skip_board_refresh=True),
            ["/bin/bottega", "machine", "monitor", "--notices", "--json", "--skip-board-refresh"],
        )


class SettingsApplyNotice(unittest.TestCase):
    def missing_fixture(self, state):
        fixture = (
            Path(session_brief.__file__).parent.parent
            / "test"
            / "fixtures"
            / "session-brief-missing.json"
        )
        directory = Path(state, "orchestrator")
        directory.mkdir()
        missing = directory / "session-brief-missing.json"
        missing.write_bytes(fixture.read_bytes())
        return missing, json.loads(fixture.read_text(encoding="utf-8"))

    def run_session_start(self, state, source, cwd="/tmp", stdout=None):
        payload = {"session_id": "session-a", "source": source}
        if cwd is not None:
            payload["cwd"] = cwd
        stdin = io.StringIO(json.dumps(payload))
        output = stdout or io.StringIO()
        overrides = (
            {("agent", "context", "brief"): f"{source} context brief"}
            if source in ("compact", "resume")
            else {}
        )
        start, wait = stubbed_session_brief_commands(self, overrides)
        completed = SimpleNamespace(returncode=0, stdout="", stderr="")
        environment = {
            "HOME": state,
            "BOTTEGA_STATE_HOME": state,
        }
        with mock.patch.dict(session_brief.os.environ, environment, clear=True):
            with mock.patch.object(session_brief.sys, "stdin", stdin):
                with mock.patch.object(session_brief.sys, "stdout", output):
                    with mock.patch.object(session_brief, "_start", side_effect=start):
                        with mock.patch.object(session_brief, "_wait", side_effect=wait):
                            with mock.patch.object(
                                session_brief,
                                "_start_settings_apply",
                                return_value=(None, None, None),
                            ):
                                with mock.patch.object(
                                    session_brief.subprocess, "run", return_value=completed
                                ):
                                    with mock.patch.object(
                                        session_brief, "_record_injection"
                                    ):
                                        with mock.patch.object(
                                            session_brief, "record_emission"
                                        ):
                                            with mock.patch.object(
                                                session_brief.os, "access", return_value=True
                                            ):
                                                code = session_brief.main()
        return code, output

    def completed(self, returncode=0, stdout="", stderr=""):
        return SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)

    def test_changed_settings_announce_next_session(self):
        notice = session_brief._settings_apply_notice(
            self.completed(stdout="settings /tmp/settings.json: applied; backup /tmp/backup\n")
        )
        self.assertEqual(notice, "settings applied; they take effect in the next session")

    def test_current_settings_add_no_notice(self):
        notice = session_brief._settings_apply_notice(
            self.completed(stdout="settings /tmp/settings.json: already current\n")
        )
        self.assertIsNone(notice)

    def test_refusals_are_one_notice_line(self):
        notice = session_brief._settings_apply_notice(
            self.completed(
                returncode=1,
                stdout=(
                    "settings /tmp/settings.json: refused; move the key first\n"
                    "canon codex /tmp/codex: refused; not written: canon batch refused\n"
                ),
            )
        )
        self.assertEqual(notice.count("\n"), 0)
        self.assertIn("move the key first", notice)
        self.assertIn("canon batch refused", notice)

    def test_still_running_adds_no_notice(self):
        self.assertIsNone(session_brief._settings_apply_notice(None))

    def test_settings_apply_starts_in_its_own_session_with_state_logging(self):
        process = SimpleNamespace()
        with tempfile.TemporaryDirectory() as state:
            with mock.patch.object(session_brief, "_state_root", return_value=state):
                with mock.patch.object(
                    session_brief.subprocess, "Popen", return_value=process
                ) as popen:
                    started, log_path, offset = session_brief._start_settings_apply("/bin/bottega")
        self.assertIs(started, process)
        self.assertEqual(log_path, f"{state}/orchestrator/settings-apply.log")
        self.assertEqual(offset, 0)
        kwargs = popen.call_args.kwargs
        self.assertTrue(kwargs["start_new_session"])
        self.assertEqual(kwargs["stdin"], session_brief.subprocess.DEVNULL)
        self.assertEqual(kwargs["stderr"], session_brief.subprocess.STDOUT)

    def test_state_root_resolution_matches_the_shared_resolver(self):
        state_slug = "BOTTEGA_STATE_HOME".removesuffix("_STATE_HOME").lower()
        cases = (
            (
                {
                    "BOTTEGA_STATE_HOME": "/override/state",
                    "XDG_STATE_HOME": "/xdg/state",
                    "HOME": "/home/person",
                },
                "/override/state",
            ),
            (
                {"XDG_STATE_HOME": "/xdg/state", "HOME": "/home/person"},
                f"/xdg/state/{state_slug}",
            ),
            (
                {"XDG_STATE_HOME": "relative", "HOME": "/home/person"},
                f"/home/person/.local/state/{state_slug}",
            ),
            ({"HOME": "/home/person"}, f"/home/person/.local/state/{state_slug}"),
        )
        for environment, expected in cases:
            with self.subTest(environment=environment):
                self.assertEqual(session_brief._state_root(environment), expected)

    def test_missing_session_brief_fixture_is_read_without_consuming(self):
        with tempfile.TemporaryDirectory() as state:
            missing, expected = self.missing_fixture(state)
            with mock.patch.object(session_brief, "_state_root", return_value=state):
                notices = session_brief._missing_session_brief_notices()
            self.assertTrue(missing.exists())

        self.assertEqual(len(notices), len(expected))
        for notice, item in zip(notices, expected):
            self.assertIn(item["session"], notice)
            self.assertIn(item["reason"], notice)
            self.assertIn(f"bottega session brief {item['session']}", notice)

    def test_missing_session_briefs_survive_a_start_without_cwd(self):
        with tempfile.TemporaryDirectory() as state:
            missing, expected = self.missing_fixture(state)
            code, output = self.run_session_start(state, "startup", cwd=None)
            self.assertEqual(code, 0)
            self.assertEqual(output.getvalue(), "")
            self.assertTrue(missing.exists())
            self.assertEqual(json.loads(missing.read_text(encoding="utf-8")), expected)

    def test_compact_and_resume_emit_every_missing_session_then_acknowledge(self):
        for source in ("compact", "resume"):
            with self.subTest(source=source):
                with tempfile.TemporaryDirectory() as state:
                    missing, expected = self.missing_fixture(state)
                    code, output = self.run_session_start(state, source)
                    self.assertEqual(code, 0)
                    message = json.loads(output.getvalue())["systemMessage"]
                    for item in expected:
                        self.assertIn(item["session"], message)
                        self.assertIn(item["reason"], message)
                        self.assertIn(
                            f"bottega session brief {item['session']}", message
                        )
                    self.assertFalse(missing.exists())

    def test_failed_missing_session_emission_leaves_the_file(self):
        class FailedOutput(io.StringIO):
            def write(self, _value):
                raise OSError("stdout closed")

        with tempfile.TemporaryDirectory() as state:
            missing, _expected = self.missing_fixture(state)
            with self.assertRaisesRegex(OSError, "stdout closed"):
                self.run_session_start(state, "compact", stdout=FailedOutput())
            self.assertTrue(missing.exists())

    def test_missing_session_brief_file_failure_never_blocks_start(self):
        with tempfile.TemporaryDirectory() as state:
            directory = Path(state, "orchestrator")
            directory.mkdir()
            Path(directory, "session-brief-missing.json").write_text(
                "not json", encoding="utf-8"
            )
            with mock.patch.object(session_brief, "_state_root", return_value=state):
                self.assertEqual(session_brief._missing_session_brief_notices(), [])

    def test_missing_session_state_root_failure_never_escapes_main(self):
        stdin = io.StringIO(json.dumps({"source": "startup"}))
        with mock.patch.object(session_brief.sys, "stdin", stdin):
            with mock.patch.object(
                session_brief, "_state_root", side_effect=RuntimeError("state unavailable")
            ):
                self.assertEqual(session_brief.main(), 0)

    def test_relative_state_override_is_refused_instead_of_falling_back(self):
        environment = {
            "BOTTEGA_STATE_HOME": "relative/state",
            "XDG_STATE_HOME": "/xdg/state",
            "HOME": "/home/person",
        }
        with self.assertRaisesRegex(
            RuntimeError,
            "BOTTEGA_STATE_HOME must be an absolute state root; set it to an absolute path",
        ) as raised:
            session_brief._start_settings_apply("/bin/bottega", environment)
        notice = session_brief._settings_apply_start_failure(raised.exception)
        self.assertEqual(
            notice,
            "Settings apply was not started: BOTTEGA_STATE_HOME must be an absolute "
            "state root; set it to an absolute path.",
        )

    def test_symlinked_settings_log_is_refused_without_changing_its_target(self):
        with tempfile.TemporaryDirectory() as state:
            log_directory = Path(state, "orchestrator")
            log_directory.mkdir()
            target = Path(state, "target.log")
            target.write_text("unchanged\n", encoding="utf-8")
            log_path = log_directory / "settings-apply.log"
            log_path.symlink_to(target)

            with self.assertRaises(OSError) as raised:
                session_brief._start_settings_apply(
                    "/bin/bottega", {"BOTTEGA_STATE_HOME": state}
                )

            self.assertIn(str(log_path), str(raised.exception))
            self.assertIn(
                str(log_path),
                session_brief._settings_apply_start_failure(raised.exception),
            )
            self.assertEqual(target.read_text(encoding="utf-8"), "unchanged\n")

    def test_symlinked_settings_log_is_refused_when_reading_the_result(self):
        process = mock.Mock()
        process.poll.return_value = 0
        process.returncode = 0
        process.args = ["/bin/bottega", "machine", "settings", "apply"]
        with tempfile.TemporaryDirectory() as state:
            target = Path(state, "target.log")
            target.write_text("settings target: applied; backup elsewhere\n", encoding="utf-8")
            log_path = Path(state, "settings-apply.log")
            log_path.symlink_to(target)

            with self.assertRaises(OSError) as raised:
                session_brief._wait_settings_apply(
                    process, float("inf"), str(log_path), 0
                )

            notice = session_brief._settings_apply_read_failure(
                str(log_path), raised.exception
            )
            self.assertIn(str(log_path), notice)
            self.assertEqual(
                target.read_text(encoding="utf-8"),
                "settings target: applied; backup elsewhere\n",
            )


if __name__ == "__main__":
    result = unittest.TextTestRunner(stream=sys.stdout, verbosity=2).run(
        unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    )
    raise SystemExit(0 if result.wasSuccessful() else 1)
