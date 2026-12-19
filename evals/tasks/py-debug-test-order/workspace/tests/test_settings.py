import unittest
from app.settings import load_settings

class SettingsTests(unittest.TestCase):
    def test_dark_preview(self):
        self.assertEqual(load_settings("dark")["display"]["theme"], "dark")
    def test_default_preview(self):
        self.assertEqual(load_settings()["display"]["theme"], "light")
