import json
import sys


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise SystemExit("Duplicate JSON key")
    return dict(pairs)


data = json.load(sys.stdin, object_pairs_hook=unique)

if not isinstance(data, list) or not all(isinstance(pair, list) and len(pair) == 2 for pair in data):
    raise SystemExit("Expected an array of booking pairs")
expected = [["B1", "B2"], ["B1", "B3"], ["B2", "B3"], ["B7", "B8"]]
if sorted(sorted(pair) for pair in data) != expected:
    raise SystemExit("Check all overlaps, including exact boundaries")
