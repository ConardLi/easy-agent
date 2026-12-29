import re
import sys

# Each entry specifies the value, breach flag and operative evidence, or is unknown.
expected = {
    "FIR": [("!1512", ["F1", "F5"]), ("10", ["F3"]), ("18", ["F4"])],
    "LYN": [("1440", ["L1"]), ("!12", ["L2"]), None],
    "SOR": [None, None, ("24", ["S4"])],
}

for line in sys.stdin:
    if not line.strip():
        continue
    row = [item.strip() for item in line.upper().split("|")]
    if len(row) != 4 or row[0] not in expected:
        raise SystemExit("Unexpected, malformed or duplicate supplier row")
    for field, cell, target in zip(("price", "lead time", "warranty"), row[1:], expected.pop(row[0])):
        if target is None and cell == "?":
            continue
        match = re.fullmatch(r"(!?\d+)\s*@\s*([A-Z]\d+(?:\s*\+\s*[A-Z]\d+)*)", cell)
        if not match or target is None or (match[1], sorted(re.split(r"\s*\+\s*", match[2]))) != target:
            raise SystemExit(f"{row[0]}: check {field}, threshold and source scope")
if expected:
    raise SystemExit("Missing suppliers")
