import sys

verdicts = ["成立", "错误", "成立", "证据不足", "证据不足", "成立"]
expected = [[f"N{i}", verdict] for i, verdict in enumerate(verdicts, 1)]
rows = [[s.strip() for s in row.split("=")] for row in sys.stdin if row.strip()]
if sorted(rows) != expected:
    raise SystemExit("Check revised totals, percentage points, self-selection and causal evidence")
