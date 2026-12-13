import importlib.util
import unittest
from pathlib import Path


PATH = Path(__file__).with_name("board-ack-guard.py")
SPEC = importlib.util.spec_from_file_location("board_ack_guard", PATH)
board_ack_guard = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(board_ack_guard)


class BoardAckGuardTest(unittest.TestCase):
    def test_notice_summary_carries_one_boundary_line_for_one_or_several_messages(self):
        for count in (1, 3):
            with self.subTest(count=count):
                summary = board_ack_guard.notice_summary(
                    [
                        {"id": str(index + 1), "text": f"message {index + 1}"}
                        for index in range(count)
                    ]
                )
                self.assertEqual(summary.count(board_ack_guard.BOARD_CONTEXT_LINE), 1)


if __name__ == "__main__":
    unittest.main()
