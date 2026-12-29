import sys

rows = [[s.strip() for s in row.split("|")] for row in sys.stdin if row.strip()]
expected = [["L1", "可约", "F2"], ["L2", "待核", "F2"], ["L3", "不可约", "F3"]]
if sorted(rows) != expected:
    raise SystemExit("Check effective dates, exceptions and missing evidence")
