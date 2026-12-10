import importlib.util
import os
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))
import hook_paths


PATH = os.path.join(os.path.dirname(__file__), "heartbeat-remind.py")
SPEC = importlib.util.spec_from_file_location("heartbeat_remind", PATH)
heartbeat_remind = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(heartbeat_remind)


class DetachedDispatchTest(unittest.TestCase):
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
                self.assertTrue(heartbeat_remind.heartbeat_armed(session_id))
        finally:
            process.terminate()
            process.wait(timeout=5)

    def test_checkout_arm_text_stays_on_the_main_checkout(self):
        self.assertEqual(
            hook_paths.arm_context("session-1", checkout=True, executable=None),
            "Arm under Monitor from the main checkout: "
            f"{hook_paths.heartbeat_path()} session-1",
        )

    def test_distribution_arm_text_carries_the_installed_binary(self):
        self.assertEqual(
            hook_paths.arm_context(
                "session-1",
                checkout=False,
                executable="/install dir/bottega's",
            ),
            "Arm under Monitor: BOTTEGA_BIN='/install dir/bottega'\"'\"'s' "
            f"{hook_paths.heartbeat_path()} session-1",
        )

    def test_distribution_arm_text_explains_how_to_restore_the_installed_binary(self):
        self.assertEqual(
            hook_paths.arm_context("session-1", checkout=False, executable=None),
            "Heartbeat needs BOTTEGA_BIN on this install; "
            "run bottega machine settings apply, then start a new session "
            "to get the arm command",
        )

    def test_distribution_arm_text_treats_a_relative_binary_as_unset(self):
        self.assertIsNone(
            hook_paths.configured_bottega_bin({"BOTTEGA_BIN": "bin/bottega"})
        )
        self.assertEqual(
            hook_paths.arm_context(
                "session-1",
                checkout=False,
                executable=hook_paths.configured_bottega_bin(
                    {"BOTTEGA_BIN": "bin/bottega"}
                ),
            ),
            "Heartbeat needs BOTTEGA_BIN on this install; "
            "run bottega machine settings apply, then start a new session "
            "to get the arm command",
        )

    def test_configured_bottega_bin_accepts_an_absolute_path(self):
        self.assertEqual(
            hook_paths.configured_bottega_bin(
                {"BOTTEGA_BIN": "/installed/bottega"}
            ),
            "/installed/bottega",
        )

    def test_arm_command_quotes_the_script_path_and_session(self):
        self.assertEqual(
            hook_paths.heartbeat_arm_command(
                "session id; exit 9",
                checkout=False,
                executable="/install dir/bottega's",
            ),
            "BOTTEGA_BIN='/install dir/bottega'\"'\"'s' "
            f"{hook_paths.heartbeat_path()} 'session id; exit 9'",
        )

    def test_recognizes_front_door_dispatch_spellings(self):
        self.assertIsNotNone(
            heartbeat_remind.detached_dispatch("bottega run start implement task")
        )

    def test_following_dispatch_does_not_need_a_heartbeat(self):
        self.assertIsNone(
            heartbeat_remind.detached_dispatch("bottega run start implement task --follow")
        )

    def test_board_question_needs_a_heartbeat(self):
        self.assertEqual(
            heartbeat_remind.detached_dispatch("bottega board ask --audience architects"),
            "board ask",
        )

    def test_only_request_posts_need_a_heartbeat(self):
        self.assertEqual(
            heartbeat_remind.detached_dispatch(
                "bottega board post --purpose request --audience architects"
            ),
            "board post request",
        )
        self.assertEqual(
            heartbeat_remind.detached_dispatch(
                "bin/bottega board post --purpose=request --audience architects"
            ),
            "board post request",
        )
        self.assertIsNone(
            heartbeat_remind.detached_dispatch(
                "bottega board post --purpose information --audience architects"
            )
        )

    def test_ack_required_defaults_a_post_to_request(self):
        self.assertEqual(
            heartbeat_remind.detached_dispatch(
                "bottega board post --ack-required --audience architects"
            ),
            "board post request",
        )
        self.assertIsNone(
            heartbeat_remind.detached_dispatch(
                "bottega board post --purpose information --ack-required --audience architects"
            )
        )

    def test_compound_command_finds_later_request(self):
        self.assertEqual(
            heartbeat_remind.detached_dispatch(
                "bottega run start implement task --follow && "
                "bottega board post --purpose request --audience architects"
            ),
            "board post request",
        )


if __name__ == "__main__":
    unittest.main()
