import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock

sys.path.insert(0, os.path.dirname(__file__))
import hook_override


class HookOverrideTest(unittest.TestCase):
    def test_a_zero_exit_passes_and_asks_to_consume_the_exact_subject(self):
        run = MagicMock(return_value=subprocess.CompletedProcess([], 0, "id\n", ""))
        self.assertTrue(hook_override.override_passes("hook.commit-subject-key", "branch", "DEV-1", run=run))
        argv = run.call_args.args[0]
        self.assertEqual(argv[1:3], ["override", "check"])
        for flag, value in (
            ("--code", "hook.commit-subject-key"),
            ("--subject-kind", "branch"),
            ("--subject-id", "DEV-1"),
        ):
            self.assertEqual(argv[argv.index(flag) + 1], value)
        self.assertIn("--consume", argv)

    def test_a_nonzero_exit_or_a_lookup_that_cannot_run_is_no_override(self):
        failing = MagicMock(return_value=subprocess.CompletedProcess([], 1, "", "no"))
        self.assertFalse(hook_override.override_passes("c", "k", "i", run=failing))
        for error in (OSError("missing"), subprocess.TimeoutExpired("x", 1), ValueError("bad")):
            self.assertFalse(hook_override.override_passes("c", "k", "i", run=MagicMock(side_effect=error)))

    def test_an_empty_subject_never_consults_the_record(self):
        run = MagicMock()
        self.assertFalse(hook_override.override_passes("c", "session", "", run=run))
        run.assert_not_called()

    def test_the_grant_command_comes_from_the_registry_template(self):
        command = hook_override.grant_command("hook.main-checkout-guard", "/repo")
        self.assertEqual(
            command,
            "bottega --override hook.main-checkout-guard --reason <why the refusal does not apply> "
            "override grant --code hook.main-checkout-guard --subject-kind checkout --subject-id '/repo'",
        )

    def test_the_grant_command_quotes_a_subject_id_with_a_space_and_a_quote(self):
        command = hook_override.grant_command("hook.main-checkout-guard", "/my repo/it's")
        self.assertTrue(command.endswith("--subject-id '/my repo/it'\\''s'"))

    def test_a_placeholder_subject_stays_bare(self):
        command = hook_override.grant_command("hook.delegation-blocked", "<session id>")
        self.assertTrue(command.endswith("--subject-id <session id>"))

    def test_an_unreadable_registry_leaves_the_entry_line_pointing_at_help(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(hook_override.grant_command("hook.x", "a", os.path.join(folder, "none.json")), "")

    def test_an_unknown_code_keeps_the_placeholder_kind_and_the_template_command_name(self):
        fallback = hook_override.grant_command("hook.x", "a b")
        self.assertEqual(
            fallback,
            "bottega --override hook.x --reason <why the refusal does not apply> "
            "override grant --code hook.x --subject-kind <kind> --subject-id 'a b'",
        )

    def test_the_forms_are_read_from_the_registry(self):
        forms = hook_override.registry_forms()
        self.assertIn("{bin} --override {code}", forms["entryForm"])
        self.assertTrue(forms["grantForm"].startswith(forms["entryForm"]))

    def test_the_binary_is_the_configured_one_then_the_main_checkout(self):
        self.assertEqual(hook_override.entry_binary({"BOTTEGA_BIN": "/opt/bottega"}), "/opt/bottega")
        self.assertEqual(
            hook_override.entry_binary({"BOTTEGA_MAIN_CHECKOUT": "/main"}), "/main/bin/bottega"
        )

    def test_an_unreadable_registry_gives_no_entry(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "missing.json")
            self.assertIsNone(hook_override.registry_entry("hook.x", path))
            with open(path, "w") as handle:
                json.dump({"entries": []}, handle)
            self.assertIsNone(hook_override.registry_entry("hook.x", path))

    def test_no_environment_variable_names_a_bypass(self):
        with open(hook_override.__file__) as source:
            self.assertNotIn("ALLOW", source.read())


if __name__ == "__main__":
    unittest.main()
