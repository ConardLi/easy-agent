import unittest
from dataclasses import FrozenInstanceError, is_dataclass
from billing import settings
from billing.labels import label
from billing.export import rows

class Contract(unittest.TestCase):
    def test_settings(self):
        default = settings.Settings()
        self.assertTrue(is_dataclass(default))
        with self.assertRaises(FrozenInstanceError):
            default.prefix = "X"
        for old in ("PREFIX", "WIDTH"):
            self.assertFalse(hasattr(settings, old))
        other = settings.Settings(prefix="Q", width=2)
        self.assertEqual(label(7), "INV-0007")
        self.assertEqual(rows([7, 123], other), ["Q-07", "Q-123"])
        self.assertEqual(label(1, other), "Q-01")
        self.assertEqual(rows([7]), ["INV-0007"])
