import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch


HOOK_PATH = Path(__file__).with_name("protect-main-checkout.py")
sys.path.insert(0, str(HOOK_PATH.parent))


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


hook = load(HOOK_PATH, "protect_main_checkout_hook")


class MainCheckoutHookTest(unittest.TestCase):
    main = "/registered/main"
    worktree = main + "/.claude/worktrees/DEV-1578"
    protected = [
        {"name": "protected", "path": main, "settings": {"trunk": "main"}}
    ]
    exempt = [
        {"name": "exempt", "path": main, "settings": {"requireCleanMain": False}}
    ]

    def invoke(self, command, cwd, projects=None, error=None, passes=False, lookups=None):
        payload = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": cwd}
        output = io.StringIO()
        errors = io.StringIO()
        calls = []

        def database_path():
            calls.append("database")
            return "/fixture/orchestrator.db"

        fixture = self.protected if projects is None else projects
        with (
            patch.object(hook, "database_path", database_path),
            patch.object(hook, "load_projects_result", return_value=(fixture, error)),
            patch.object(hook, "override_passes", return_value=passes) as lookup,
            patch.object(sys, "stdin", io.StringIO(json.dumps(payload))),
            redirect_stdout(output),
            redirect_stderr(errors),
        ):
            exit_code = hook.main()
        if lookups is not None:
            lookups.extend(lookup.call_args_list)
        return {
            "exit_code": exit_code,
            "output": json.loads(output.getvalue()) if output.getvalue() else None,
            "stderr": errors.getvalue(),
            "database_calls": len(calls),
        }

    def invoke_editor(self, path, projects=None, top=None, tracked=True, passes=False, lookups=None):
        payload = {
            "tool_name": "Write",
            "tool_input": {"file_path": path},
            "cwd": self.main,
        }
        output = io.StringIO()
        fixture = self.protected if projects is None else projects
        with (
            patch.object(hook, "database_path", return_value="/fixture/orchestrator.db"),
            patch.object(hook, "load_projects", return_value=fixture),
            patch.object(hook, "toplevel", return_value=self.main if top is None else top),
            patch.object(hook, "tracked_in_main", return_value=tracked),
            patch.object(hook, "override_passes", return_value=passes) as lookup,
            patch.object(sys, "stdin", io.StringIO(json.dumps(payload))),
            redirect_stdout(output),
        ):
            exit_code = hook.main()
        if lookups is not None:
            lookups.extend(lookup.call_args_list)
        return {
            "exit_code": exit_code,
            "output": json.loads(output.getvalue()) if output.getvalue() else None,
        }

    def assert_denied(self, command, cwd=None):
        result = self.invoke(command, cwd or self.main)
        self.assertEqual(result["exit_code"], 0)
        self.assertEqual(
            result["output"]["hookSpecificOutput"]["permissionDecision"], "deny"
        )
        return result

    def test_recognized_mutations_are_denied_end_to_end(self):
        cases = (
            ("git checkout x", self.main),
            ("git -C /registered/main switch x", "/elsewhere"),
            ("cd /registered/main && git reset --hard", "/elsewhere"),
            ("A=1 git status || git restore file | git log; git clean -n", self.main),
            ("git -C /registered/main commit -m x 2>&1", "/elsewhere"),
            ("git reset --hard", self.main + "/.claude/worktrees"),
            ("git -c core.hooksPath=x reset --hard", self.main),
            ("/usr/bin/git reset --hard", self.main),
            ("git --work-tree /registered/main reset --hard", "/elsewhere"),
            ("git --git-dir /registered/main/.git reset --hard", "/elsewhere"),
            ("git -C/registered/main reset --hard", "/elsewhere"),
            ("git add file", self.main),
            ("git rm file", self.main),
            ("git mv old new", self.main),
            (f"git -C {self.main} reset --hard", self.worktree),
        )
        for command, cwd in cases:
            with self.subTest(command=command):
                self.assert_denied(command, cwd)

    def test_return_to_registered_trunk_is_allowed(self):
        for command in (
            f"git -C {self.main} switch main",
            f"git -C {self.main} checkout -q main",
        ):
            with self.subTest(command=command):
                self.assertIsNone(self.invoke(command, "/elsewhere")["output"])

    def test_quoted_remedy_for_main_checkout_path_is_allowed(self):
        main = "/registered/it's main"
        projects = [{"name": "protected", "path": main, "settings": {"trunk": "main"}}]
        command = "git -C '/registered/it'\\''s main' switch 'main'"
        self.assertIsNone(self.invoke(command, "/elsewhere", projects)["output"])

    def test_checkout_and_switch_variants_stay_denied(self):
        cases = (
            "git checkout -- file",
            "git checkout -b x",
            "git switch -c x",
            "git checkout other",
            "git checkout -q main -- file",
        )
        for command in cases:
            with self.subTest(command=command):
                self.assert_denied(command)

        no_trunk = [{"name": "protected", "path": self.main, "settings": {}}]
        result = self.invoke("git switch main", self.main, no_trunk)
        self.assertEqual(
            result["output"]["hookSpecificOutput"]["permissionDecision"], "deny"
        )

    def test_every_mutation_in_a_compound_command_must_be_allowed(self):
        self.assert_denied("git switch main && git reset --hard")

    def test_effective_git_c_directory_replaces_starting_cwd(self):
        result = self.invoke(f"git -C {self.worktree} reset --hard", self.main)
        self.assertIsNone(result["output"])

    def test_transparent_wrappers_are_denied(self):
        for command in (
            "env git reset --hard",
            "command git reset --hard",
            "nice -n 5 git reset --hard",
            "timeout 5 git reset --hard",
        ):
            with self.subTest(command=command):
                self.assert_denied(command)

    def test_every_repository_selector_is_checked(self):
        for command in (
            f"git --git-dir={self.main}/.git --work-tree={self.worktree} reset --hard",
            f"GIT_DIR={self.main}/.git git reset --hard",
            f"GIT_WORK_TREE={self.main} git reset --hard",
            f"env GIT_DIR={self.main}/.git git reset --hard",
        ):
            with self.subTest(command=command):
                self.assert_denied(command, "/elsewhere")

    def test_allowed_and_unparseable_commands_fail_open(self):
        cases = (
            ("git status", self.main, self.protected),
            ("git pull --ff-only", self.main, self.protected),
            ("git checkout x", self.worktree, self.protected),
            ("git checkout $(branch-name)", self.main, self.protected),
            ("bash -c 'git reset --hard'", self.main, self.protected),
            ("xargs git reset --hard", self.main, self.protected),
            ("git checkout x", self.main, self.exempt),
        )
        for command, cwd, projects in cases:
            with self.subTest(command=command):
                result = self.invoke(command, cwd, projects)
                self.assertIsNone(result["output"])

    def test_non_git_common_case_does_not_resolve_database(self):
        result = self.invoke("ls", self.main)
        self.assertIsNone(result["output"])
        self.assertEqual(result["database_calls"], 0)

    def test_denial_names_checkout_subcommand_invariant_and_remedy(self):
        result = self.assert_denied("git checkout x")
        reason = result["output"]["hookSpecificOutput"]["permissionDecisionReason"]
        self.assertIn("git checkout", reason)
        self.assertIn(self.main, reason)
        self.assertIn("invariant:", reason)
        self.assertIn("worktree under " + self.main + "/.claude/worktrees", reason)

    def test_register_load_errors_warn_and_fail_open(self):
        for error in (
            "project register is missing",
            "project register is unreadable (fixture)",
        ):
            with self.subTest(error=error):
                result = self.invoke("git reset --hard", self.main, error=error)
                self.assertIsNone(result["output"])
                self.assertIn(error, result["stderr"])

    def test_tracked_editor_write_in_main_is_denied(self):
        path = self.main + "/tracked.txt"
        result = self.invoke_editor(path)
        self.assertEqual(result["exit_code"], 0)
        decision = result["output"]["hookSpecificOutput"]
        self.assertEqual(decision["permissionDecision"], "deny")
        self.assertIn("tracked.txt", decision["permissionDecisionReason"])
        self.assertIn(self.main + "/.claude/worktrees", decision["permissionDecisionReason"])

    def test_editor_write_allows_worktree_untracked_and_exempt_paths(self):
        cases = (
            (self.worktree + "/tracked.txt", self.protected, self.worktree, True),
            (self.main + "/untracked.txt", self.protected, self.main, False),
            (self.main + "/tracked.txt", self.exempt, self.main, True),
        )
        for path, projects, top, tracked in cases:
            with self.subTest(path=path, projects=projects):
                result = self.invoke_editor(path, projects, top, tracked)
                self.assertIsNone(result["output"])

    def test_every_denial_names_the_override_entry_with_its_subject(self):
        git = self.invoke("git checkout x", self.main)["output"]["hookSpecificOutput"]
        edit = self.invoke_editor(self.main + "/tracked.txt")["output"]["hookSpecificOutput"]
        for decision in (git, edit):
            reason = decision["permissionDecisionReason"]
            self.assertIn("override grant --code hook.main-checkout-guard", reason)
            self.assertIn("--subject-kind checkout --subject-id '" + self.main + "'", reason)

    def test_a_recorded_override_allows_each_form_and_is_asked_only_on_refusal(self):
        lookups = []
        result = self.invoke("git checkout x", self.main, passes=True, lookups=lookups)
        self.assertIsNone(result["output"])
        edit = self.invoke_editor(self.main + "/tracked.txt", passes=True, lookups=lookups)
        self.assertIsNone(edit["output"])
        self.assertEqual(len(lookups), 2)
        for call in lookups:
            self.assertEqual(call.args, ("hook.main-checkout-guard", "checkout", self.main))
        lookups = []
        self.invoke("git status", self.main, lookups=lookups)
        self.invoke_editor(self.worktree + "/tracked.txt", None, self.worktree, True, lookups=lookups)
        self.assertEqual(lookups, [])

    def test_a_lookup_that_cannot_run_leaves_the_refusal_standing(self):
        with patch.object(hook.sys.modules["hook_override"].subprocess, "run", side_effect=OSError("gone")):
            output = io.StringIO()
            payload = {"tool_name": "Bash", "tool_input": {"command": "git checkout x"}, "cwd": self.main}
            with (
                patch.object(hook, "database_path", return_value="/fixture/orchestrator.db"),
                patch.object(hook, "load_projects_result", return_value=(self.protected, None)),
                patch.object(sys, "stdin", io.StringIO(json.dumps(payload))),
                redirect_stdout(output),
            ):
                hook.main()
        self.assertEqual(
            json.loads(output.getvalue())["hookSpecificOutput"]["permissionDecision"], "deny"
        )

    def test_pre_commit_names_the_entry_and_allows_on_a_recorded_override(self):
        project = self.protected[0]
        for passes, expected in ((False, 1), (True, 0)):
            errors = io.StringIO()
            with (
                patch.object(hook, "database_path", return_value="/x.db"),
                patch.object(hook, "load_projects_result", return_value=(self.protected, None)),
                patch.object(hook, "toplevel", return_value=self.main),
                patch.object(hook, "override_passes", return_value=passes),
                redirect_stderr(errors),
            ):
                self.assertEqual(hook.pre_commit(), expected)
            if not passes:
                self.assertIn("override grant --code hook.main-checkout-guard", errors.getvalue())
        self.assertEqual(project["path"], self.main)

    def test_the_hook_reads_no_environment_bypass(self):
        source = HOOK_PATH.read_text()
        self.assertNotIn("os.environ.get(\"BOTTEGA_ALLOW", source)


if __name__ == "__main__":
    unittest.main()
