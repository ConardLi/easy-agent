import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from durations import parse_duration


class ParseDurationTest(unittest.TestCase):
    def test_single_part(self):
        self.assertEqual(parse_duration("45s"), 45)
        self.assertEqual(parse_duration("2h"), 7200)

    def test_several_parts(self):
        self.assertEqual(parse_duration("1h30m"), 5400)

    def test_bare_number_is_seconds(self):
        self.assertEqual(parse_duration("90"), 90)

    def test_trailing_garbage_is_rejected(self):
        with self.assertRaises(ValueError):
            parse_duration("1h later")


if __name__ == "__main__":
    unittest.main()
