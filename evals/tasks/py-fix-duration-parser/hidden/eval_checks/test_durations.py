import unittest

from durations import parse_duration


class ParseDurationCheck(unittest.TestCase):
    def test_parts(self):
        self.assertEqual(parse_duration("45s"), 45)
        self.assertEqual(parse_duration("1h30m"), 5400)
        self.assertEqual(parse_duration("2d3h4m5s"), 2 * 86400 + 3 * 3600 + 4 * 60 + 5)
        self.assertEqual(parse_duration("10m10m"), 1200)
        self.assertEqual(parse_duration("0s"), 0)

    def test_bare_number(self):
        self.assertEqual(parse_duration("90"), 90)
        self.assertEqual(parse_duration("0"), 0)

    def test_whitespace_around(self):
        self.assertEqual(parse_duration("  15m \n"), 900)
        self.assertEqual(parse_duration(" 7 "), 7)

    def test_invalid(self):
        for text in ["", "   ", "h", "abc", "1x", "1h30", "-5m", "+5m", "1.5h", "1h 30m", "1h later", "5 m", "m5"]:
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    parse_duration(text)


if __name__ == "__main__":
    unittest.main()
