import csv

with open("decisions.csv", encoding="utf-8-sig", newline="") as source:
    rows = [row for row in csv.reader(source) if row]
expected = [
    ["motion", "cast", "outcome"],
    ["M3", "5", "NO_QUORUM"],
    ["M7", "6", "FAIL"],
    ["M8", "6", "PASS"],
    ["M9", "7", "PASS"],
]
if rows != expected:
    raise SystemExit("Check the required header, fields and rows")
