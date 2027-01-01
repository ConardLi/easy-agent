import sys

# The key is the physical serial number, not the temporary asset ID.
expected = {
    "RS-14876": (7, "B1575"),
    "RS-16955": (11, "B1615"),
    "WC-11615": (11, "B1684"),
    "TX-16155": (3, "B1704"),
    "UT-10743": (5, "B1711"),
    "KD-14148": (1, "U10289"),
}
for line in sys.stdin:
    if not line.strip():
        continue
    cells = [value.strip() for value in line.upper().split("|")]
    if len(cells) != 3 or cells[0] not in expected:
        raise SystemExit("Unexpected serial number, duplicate or malformed row")
    serial, days, record = cells
    if not days.isdecimal() or (int(days), record) != expected.pop(serial):
        raise SystemExit(f"Check effective date and record for {serial}")
if expected:
    raise SystemExit("Missing overdue items")
