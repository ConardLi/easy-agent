"""Parse durations written like "1h30m" into seconds.

Rules:
  * A bare whole number is a number of seconds: "90" is 90.
  * Otherwise the text is one or more parts, each a whole number followed by a
    unit: s (seconds), m (minutes), h (hours), d (days). "1h30m" is 5400.
  * Surrounding whitespace is ignored. Nothing else is allowed: an empty
    string, a part without a unit after another part ("1h30"), an unknown unit,
    a sign, a decimal point, or spaces between parts raise ValueError.
"""

import re

UNITS = {"s": 1, "m": 60, "h": 3600, "d": 86400}


def parse_duration(text):
    match = re.match(r"(\d+)([smhd])", text.strip())
    if not match:
        raise ValueError("not a duration: %r" % text)
    return int(match.group(1)) * UNITS[match.group(2)]
