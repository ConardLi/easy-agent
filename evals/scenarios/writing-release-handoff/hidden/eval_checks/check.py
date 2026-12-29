import re
import sys
import unicodedata

text = unicodedata.normalize("NFKC", sys.stdin.read()).strip()


def require(condition, message):
    if not condition:
        raise SystemExit(message)


lines = [line.strip() for line in text.splitlines() if line.strip()]
require(len(lines) == 3 and len(text.split()) <= 75, "Check handoff length")
for line, field in zip(lines, ("Impact", "Next", "Escalate")):
    require(line.startswith(field), "Keep the three handoff labels")
require("R-44" in lines[0] and re.search(r"\b11\b", lines[0]), "Check current impact")
require("21:15 UTC" in lines[1] and "Nora" in lines[1], "Assign the next check")
require("Data Duty" in lines[2] and re.search(r"\b[56]\b", lines[2]), "Specify the threshold and destination")
require(not re.search(r"Finch|Cedar|X-429", text, re.I), "Remove customer details")
