import json
import sys


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise SystemExit("Duplicate JSON key")
    return dict(pairs)


data = json.load(sys.stdin, object_pairs_hook=unique)

lines = {"K3": 1000, "K4": 875, "K5": 1000, "K6": 0, "K7": 640}
if data != {"lines": lines, "delivery": 85, "total": sum(lines.values()) + 85}:
    raise SystemExit("Check the final revision of each charge before summing")
