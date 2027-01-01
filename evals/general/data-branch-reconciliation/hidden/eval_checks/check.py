import csv
import re
from decimal import Decimal
from pathlib import Path

expected = [
    ("A", "南区,一号店", 2, 1035, 595, 440),
    ("B", "江岸店", 1, 120025, 3450, 116575),
    ("C", "东站店", 1, 5, 470, -465),
    ("D", "北门店", 0, 0, 0, 0),
]
with Path("june.csv").open(encoding="utf-8-sig", newline="") as file:
    header, *rows = (record for record in csv.reader(file) if record)
assert header == ["store", "name", "captures", "sales", "refunds", "net"], "Check the column order"
assert len(rows) == len(expected), "Report exactly one row per store"
for row, (store, name, count, *cents) in zip(rows, expected):
    assert row[:2] == [store, name], f"Expected store {store} and its exact name"
    assert row[2].isdigit() and int(row[2]) == count, f"Wrong capture count for {store}"
    assert len(row) == 6 and all(re.fullmatch(r"-?[0-9]+\.[0-9]{2}", x) for x in row[3:]), "Use cents"
    assert [Decimal(x) * 100 for x in row[3:]] == cents, f"Wrong amounts for {store}"
