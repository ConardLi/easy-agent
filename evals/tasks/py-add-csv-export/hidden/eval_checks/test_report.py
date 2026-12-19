import unittest

from report import Report


class CsvCheck(unittest.TestCase):
    def test_plain(self):
        report = Report("Stock").add(item="pen", count=3).add(item="ink", count=12)
        self.assertEqual(report.to_csv(), "item,count\npen,3\nink,12\n")

    def test_columns_first_seen_and_missing_values(self):
        report = Report("Stock").add(item="pen").add(count=3, item="ink").add(note=None, price=1.5)
        self.assertEqual(report.to_csv(), "item,count,note,price\npen,,,\nink,3,,\n,,,1.5\n")

    def test_chosen_columns(self):
        report = Report("Stock").add(item="pen", count=3, note="x")
        self.assertEqual(report.to_csv(["count", "item"]), "count,item\n3,pen\n")
        self.assertEqual(report.to_csv(columns=["item", "absent"]), "item,absent\npen,\n")

    def test_quoting(self):
        report = Report("Notes").add(a="one, two", b='say "hi"', c="line\nbreak", d="plain text")
        self.assertEqual(report.to_csv(), 'a,b,c,d\n"one, two","say ""hi""","line\nbreak",plain text\n')

    def test_header_is_quoted_too(self):
        report = Report("Odd")
        report.rows.append({"a,b": 1})
        self.assertEqual(report.to_csv(), '"a,b"\n1\n')

    def test_no_rows(self):
        self.assertEqual(Report("Empty").to_csv(), "")
        self.assertEqual(Report("Empty").to_csv(["item", "count"]), "item,count\n")

    def test_other_methods_still_work(self):
        report = Report("Stock").add(item="pen", count=3)
        self.assertEqual(report.to_text(), "Stock\n=====\nitem=pen, count=3\n")
        self.assertEqual(report.columns(), ["item", "count"])


if __name__ == "__main__":
    unittest.main()
