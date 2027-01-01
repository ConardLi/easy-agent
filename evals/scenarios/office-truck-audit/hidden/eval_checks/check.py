import csv

with open("exceptions.csv", encoding="utf-8-sig", newline="") as source:
    rows = [row for row in csv.reader(source) if row]
expected = [
    ["sku", "counted", "loaded", "variance"],
    ["E19", "17", "0", "17"],
    ["F09", "24", "21", "3"],
]
if rows != expected:
    raise SystemExit("Check the required header, fields and rows")
