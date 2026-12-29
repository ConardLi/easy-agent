import csv

with open("settlement.csv", encoding="utf-8-sig", newline="") as source:
    rows = [row for row in csv.reader(source) if row]
expected = [
    ["branch", "orders", "netCents"],
    ["East", "1", "2150"],
    ["North", "1", "4200"],
    ["South", "1", "0"],
]
if rows[:1] != expected[:1] or sorted(rows[1:]) != sorted(expected[1:]):
    raise SystemExit("Check the required header, fields and rows")
