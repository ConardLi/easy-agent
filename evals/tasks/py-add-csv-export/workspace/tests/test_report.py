import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from report import Report


class ReportTest(unittest.TestCase):
    def test_text(self):
        report = Report("Stock").add(item="pen", count=3)
        self.assertEqual(report.to_text(), "Stock\n=====\nitem=pen, count=3\n")

    def test_columns(self):
        report = Report("Stock").add(item="pen").add(count=3, item="ink")
        self.assertEqual(report.columns(), ["item", "count"])


if __name__ == "__main__":
    unittest.main()
