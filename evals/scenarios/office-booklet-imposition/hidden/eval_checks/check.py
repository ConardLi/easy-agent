import csv

with open("press.csv", encoding="utf-8-sig", newline="") as source:
    rows = [row for row in csv.reader(source) if row]
expected = [
    ["sheet", "face", "left", "right"],
    ["1", "front", "10", "1"],
    ["1", "back", "3", "blank"],
    ["2", "front", "9", "8"],
    ["2", "back", "5", "7"],
]
if rows != expected:
    raise SystemExit("Check the required header, fields and rows")
