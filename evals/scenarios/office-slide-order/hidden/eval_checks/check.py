import sys
from datetime import datetime, timedelta

rows = [[s.strip() for s in row.split("|")] for row in sys.stdin if row.strip()]
start = datetime(2027, 6, 5, 18, 30, 0)
expected = []
for cue, duration in [("A", 45), ("B", 75), ("C", 175), ("D", 60)]:
    end = start + timedelta(seconds=duration)
    expected.append([cue, start.strftime("%H:%M:%S"), end.strftime("%H:%M:%S")])
    start = end + timedelta(seconds=10)
if rows != expected:
    raise SystemExit("Check show order, hidden slides, note durations and gaps")
