import re
import sys
import unicodedata

text = unicodedata.normalize("NFKC", sys.stdin.read()).strip()


def require(condition, message):
    if not condition:
        raise SystemExit(message)


require(70 <= len(text.split()) <= 130, "Check the memo word count")
for site in ("East", "West"):
    require(re.search(r"\b" + site + r"\b", text, re.I), "Identify both sites")
for value in (75, 85, 80, 88):
    require(re.search(r"(?<![\d.])" + str(value) + r"\s*%", text), "Check the four completion rates")
