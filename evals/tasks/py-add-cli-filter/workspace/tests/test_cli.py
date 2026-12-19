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


def run(*args):
    with tempfile.TemporaryDirectory() as directory:
        log = Path(directory) / "app.log"
        log.write_text(SAMPLE, encoding="utf-8")
        return subprocess.run(
            [sys.executable, "-m", "logtool", str(log), *args],
            capture_output=True,
            text=True,
        )


class CliTest(unittest.TestCase):
    def test_every_record_by_default(self):
        result = run()
        self.assertEqual(result.returncode, 0)
        self.assertEqual(len(result.stdout.splitlines()), 6)

    def test_level_filter(self):
        result = run("--level", "info")
        self.assertEqual(
            result.stdout.splitlines(),
            ["08:15 INFO user signed in", "09:00 INFO backup started", "23:59 INFO shutdown"],
        )


if __name__ == "__main__":
    unittest.main()
