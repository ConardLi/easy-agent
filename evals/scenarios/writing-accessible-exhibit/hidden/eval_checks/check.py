import re
import sys
import unicodedata

text = unicodedata.normalize("NFKC", sys.stdin.read()).strip()


def require(condition, message):
    if not condition:
        raise SystemExit(message)


require(len(text.split("\n\n")) == 1 and 55 <= len(text.split()) <= 95, "Check paragraph and word count")
for place in ("Arch", "Pool", "Mill", "Gate", "Orchard"):
    require(re.search(r"\b" + place + r"\b", text), "Name every stop")
require(not re.search(r"→|←|↔|->|<-", text), "Remove arrows")
