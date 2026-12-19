import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

def read(path):
    return json.loads(subprocess.check_output([sys.executable, "report.py", str(path)]))

class Report(unittest.TestCase):
    def test_daily(self):
        self.assertEqual(read("data/access.txt"), {'requests': 3955, 'errors_5xx': 1129, 'slowest': '/cart', 'p95': 576})
    def test_boundaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "access.txt"
            p.write_text("bad\n/x 99 3\n/x 600 9\n/x 200 -1\n/x 4O4 5\nno 300 1\n")
            self.assertEqual(read(p), dict(requests=0, errors_5xx=0, slowest=None, p95=None))
            p.write_text("".join(f"/r 200 {i}\n" for i in range(18)) + "/z 500 99\n/a 599 99\n")
            self.assertEqual(read(p), dict(requests=20, errors_5xx=2, slowest="/a", p95=99))
            p.write_text("".join(f"/r 200 {i}\n" for i in range(20)))
            self.assertEqual(read(p)["p95"], 18)
