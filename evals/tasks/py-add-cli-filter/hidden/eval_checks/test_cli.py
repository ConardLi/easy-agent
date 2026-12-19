import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SAMPLE = """07:59 DEBUG cache warm
08:15 INFO user signed in
09:00 WARN disk almost full
09:00 INFO backup started
12:30 ERROR upload failed
23:59 INFO shutdown
not a log line
"""

ALL = [
    "07:59 DEBUG cache warm",
    "08:15 INFO user signed in",
    "09:00 WARN disk almost full",
    "09:00 INFO backup started",
    "12:30 ERROR upload failed",
    "23:59 INFO shutdown",
]


def run(*args):
    with tempfile.TemporaryDirectory() as directory:
        log = Path(directory) / "app.log"
        log.write_text(SAMPLE, encoding="utf-8")
        return subprocess.run(
            [sys.executable, "-m", "logtool", str(log), *args],
            capture_output=True,
            text=True,
        )


class ExistingBehaviour(unittest.TestCase):
    def test_every_record_by_default(self):
        result = run()
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), ALL)

    def test_level_filter(self):
        result = run("--level", "info")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), [ALL[1], ALL[3], ALL[5]])


class TimeRange(unittest.TestCase):
    def test_since_includes_its_own_minute(self):
        result = run("--since", "09:00")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), ALL[2:])

    def test_until_includes_its_own_minute(self):
        result = run("--until", "09:00")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), ALL[:4])

    def test_both_ends(self):
        result = run("--since", "08:15", "--until", "12:30")
        self.assertEqual(result.stdout.splitlines(), ALL[1:5])

    def test_range_with_a_level(self):
        result = run("--since", "09:00", "--level", "INFO")
        self.assertEqual(result.stdout.splitlines(), [ALL[3], ALL[5]])

    def test_empty_range_is_not_an_error(self):
        result = run("--since", "13:00", "--until", "12:00")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_midnight_and_last_minute_are_in_range(self):
        result = run("--since", "00:00", "--until", "23:59")
        self.assertEqual(result.stdout.splitlines(), ALL)


class Counting(unittest.TestCase):
    def test_count_alone(self):
        result = run("--count")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), "6")

    def test_count_with_a_level(self):
        self.assertEqual(run("--count", "--level", "info").stdout.strip(), "3")

    def test_count_with_a_range(self):
        self.assertEqual(run("--count", "--since", "09:00").stdout.strip(), "4")

    def test_count_with_everything(self):
        self.assertEqual(run("--count", "--since", "09:00", "--until", "20:00", "--level", "info").stdout.strip(), "1")

    def test_count_of_nothing_is_zero(self):
        result = run("--count", "--level", "fatal")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), "0")


class BadTimes(unittest.TestCase):
    def assert_rejected(self, *args):
        result = run(*args)
        self.assertEqual(result.returncode, 2, f"{args} should be rejected")
        self.assertEqual(result.stdout, "")
        first = result.stderr.splitlines()[0] if result.stderr.splitlines() else ""
        self.assertTrue(first.startswith("error:"), f"stderr was {result.stderr!r}")

    def test_hour_out_of_range(self):
        self.assert_rejected("--since", "24:00")

    def test_minute_out_of_range(self):
        self.assert_rejected("--until", "12:60")

    def test_not_a_time_at_all(self):
        self.assert_rejected("--since", "noon")

    def test_missing_minutes(self):
        self.assert_rejected("--until", "12")


if __name__ == "__main__":
    unittest.main()
