import re
import sys
import unicodedata

text = unicodedata.normalize("NFKC", sys.stdin.read()).strip()


def require(condition, message):
    if not condition:
        raise SystemExit(message)


lines = [line.strip() for line in text.splitlines() if line.strip()]
require(len(lines) == 4, "Use four lines")
for line, label in zip(lines, ("介绍", "Intro", "提问", "Question")):
    require(line.startswith(label), "Preserve card order")
require(len(re.sub(r"\s", "", lines[0])) <= 80 and len(lines[1].split()) <= 45, "Trim introductions")
for line, name in zip(lines, ("林澄", "Lin Cheng")):
    require(name in line and all(re.search(r"(?<!\d)" + n + r"(?!\d)", line) for n in ("42", "3")),
            "Keep the name and figures in each introduction")
