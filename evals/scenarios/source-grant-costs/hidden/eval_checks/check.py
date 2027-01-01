import sys

expected = [
    ["X1", "300", "G2"],
    ["X2", "400", "A1"],
    ["X3", "700", "G1"],
    ["X4", "0", "G3"],
    ["X5", "140", "G4"],
    ["TOTAL", "1500", "G5"],
]
rows = [[s.strip() for s in row.split("|")] for row in sys.stdin if row.strip()]
if sorted(rows) != sorted(expected):
    raise SystemExit("Check line eligibility, then the fee base, then the award cap")
