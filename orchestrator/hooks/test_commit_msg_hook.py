import os
import stat
import subprocess
import tempfile
import unittest

HOOK = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".githooks", "commit-msg"))

STUB = """#!/bin/sh
echo "$@" >> "$STUB_LOG"
if [ "$1" = override ]; then
  case " $* " in
  *" --consume "*) ;;
  *) echo "no unspent override"; echo "bottega --override hook.commit-subject-key --reason <why the refusal does not apply> override grant --code hook.commit-subject-key --subject-kind branch --subject-id '$8'" ;;
  esac
  exit "${STUB_OVERRIDE_EXIT:-1}"
fi
case " $* " in
*" gate check shape "*) exit "${STUB_SHAPE_EXIT:-0}" ;;
esac
exit 0
"""


class CommitMsgHookTest(unittest.TestCase):
    def run_hook(self, subject, override_exit=None, branch="DEV-9-work", shape_exit=0):
        with tempfile.TemporaryDirectory() as folder:
            main = os.path.join(folder, "main")
            os.makedirs(os.path.join(main, "bin"))
            stub = os.path.join(main, "bin", "bottega")
            with open(stub, "w") as handle:
                handle.write(STUB)
            os.chmod(stub, os.stat(stub).st_mode | stat.S_IXUSR)
            subprocess.run(["git", "init", "-q", "-b", branch, main], check=True)
            message = os.path.join(folder, "message")
            with open(message, "w") as handle:
                handle.write(subject + "\n")
            log = os.path.join(folder, "log")
            env = {**os.environ, "STUB_LOG": log, "BOTTEGA_MAIN_CHECKOUT": main, "STUB_SHAPE_EXIT": str(shape_exit)}
            if override_exit is not None:
                env["STUB_OVERRIDE_EXIT"] = str(override_exit)
            result = subprocess.run(["sh", HOOK, message], cwd=main, env=env, capture_output=True, text=True)
            calls = ""
            if os.path.exists(log):
                with open(log) as handle:
                    calls = handle.read()
            return result, calls

    def test_a_keyed_subject_never_consults_the_record(self):
        result, calls = self.run_hook("DEV-1 fix")
        self.assertEqual(result.returncode, 0)
        self.assertNotIn("override check", calls)

    def test_a_missing_key_is_refused_with_the_entry_command(self):
        result, calls = self.run_hook("no key here")
        self.assertEqual(result.returncode, 1)
        self.assertIn("override grant --code hook.commit-subject-key", result.stderr)
        self.assertIn("--subject-kind branch --subject-id 'DEV-9-work'", result.stderr)
        self.assertIn("to pass it once through the override entry: bottega --override", result.stderr)
        self.assertNotIn("no unspent override", result.stderr)
        self.assertIn("override check --code hook.commit-subject-key --subject-kind branch --subject-id DEV-9-work --consume", calls)

    def test_only_a_shape_refusal_blocks_the_commit(self):
        refused, calls = self.run_hook("DEV-1 fix", shape_exit=3)
        self.assertEqual(refused.returncode, 1)
        self.assertIn("gate check shape --message", calls)
        broken, _ = self.run_hook("DEV-1 fix", shape_exit=1)
        self.assertEqual(broken.returncode, 0)
        self.assertIn("shape check did not run", broken.stderr)

    def test_a_recorded_override_admits_the_commit(self):
        result, _ = self.run_hook("no key here", override_exit=0)
        self.assertEqual(result.returncode, 0)

    def test_a_lookup_that_cannot_run_leaves_the_refusal(self):
        result, _ = self.run_hook("no key here", override_exit=127)
        self.assertEqual(result.returncode, 1)

    def test_the_hook_has_no_environment_bypass(self):
        with open(HOOK) as source:
            self.assertNotIn("ALLOW", source.read())


if __name__ == "__main__":
    unittest.main()
