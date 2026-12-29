import re
import sys
import unicodedata

text = unicodedata.normalize("NFKC", sys.stdin.read()).strip()


def require(condition, message):
    if not condition:
        raise SystemExit(message)


lines = [re.sub(r"\s", "", line) for line in text.splitlines() if line.strip()]
require(len(lines) == 3, "Use three lines")
for line, prefix in zip(lines, ("开门前", "高峰时", "断网时")):
    require(line.startswith(prefix) and len(line) <= 95, "Check the three sections and their length")
require("08:45" in lines[0], "Check opening time")
for count in ("8", "15"):
    require(re.search(r"(?<!\d)" + count + r"(?!\d)", lines[1]), "Check queue thresholds")
require("甲" in lines[2] and "乙" in lines[2], "Assign recovery duties")
