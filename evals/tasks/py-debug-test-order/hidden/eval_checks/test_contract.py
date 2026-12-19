import subprocess
import sys
import unittest
from app.settings import load_settings, DEFAULTS

class Contract(unittest.TestCase):
    def test_suite(self):
        subprocess.run([sys.executable,"-m","unittest","discover","-s","tests"],check=True)
    def test_deep_isolation(self):
        a, b = load_settings("dark"), load_settings()
        a["display"]["columns"].append("extra")
        b["display"]["theme"] = "blue"
        self.assertEqual(a["display"]["theme"], "dark")
        self.assertEqual(b["display"]["columns"], ["id","name"])
        self.assertEqual(DEFAULTS, {"display":{"theme":"light","columns":["id","name"]},"limit":20})
