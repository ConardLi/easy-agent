import re
import sys
import unicodedata

text = unicodedata.normalize("NFKC", sys.stdin.read()).strip()


def require(condition, message):
    if not condition:
        raise SystemExit(message)


require(80 <= len(re.sub(r"\s", "", text)) <= 180, "Check the message length")
compact = re.sub(r"\s", "", text)
for field in ("青禾", "6月9日", "10:00", "11:30", "09:30", "我的票", "北门", "坡道"):
    require(field in compact, "Missing a required visitor detail")
require(re.search(r"(?<!\d)206(?!\d)", text), "Check the public extension")
require(not re.search(r"AH-7284|纪念册|东门|(?<!\d)305(?!\d)", text), "Remove obsolete or internal details")
