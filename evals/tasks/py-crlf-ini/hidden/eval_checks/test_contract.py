import configparser
import unittest
from pathlib import Path

class Contract(unittest.TestCase):
    def test_config(self):
        raw = Path("config/importer.ini").read_bytes()
        self.assertTrue(raw.endswith(b"\r\n"))
        self.assertNotRegex(raw.replace(b"\r\n", b""), rb"[\r\n]")
        cfg = configparser.ConfigParser()
        cfg.read_string(raw.decode())
        self.assertEqual(cfg["batch"].getint("size"), 50)
        self.assertEqual(cfg["batch"]["flush"], "page")
        self.assertEqual(cfg["display"]["units"], "metric")
