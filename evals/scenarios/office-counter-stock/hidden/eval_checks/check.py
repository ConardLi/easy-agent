import csv

with open("orders.csv", encoding="utf-8-sig", newline="") as source:
    rows = [row for row in csv.reader(source) if row]
expected = [
    ["wing", "desk", "item", "topUp"],
    ["North", "Gate", "Bag", "4"],
    ["North", "Lift", "Bag", "2"],
    ["North", "Lift", "Pass", "1"],
]
if rows[:1] != expected[:1] or sorted(rows[1:]) != sorted(expected[1:]):
    raise SystemExit("Check the required header, fields and rows")
