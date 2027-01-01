import json
import sys


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise SystemExit("Duplicate JSON key")
    return dict(pairs)


data = json.load(sys.stdin, object_pairs_hook=unique)

if not isinstance(data, dict):
    raise SystemExit("Expected one itinerary")
notices = data.pop("notices", None)
if not isinstance(notices, list) or sorted(notices) != ["E1", "E2"]:
    raise SystemExit("Review the engineering notices on both legs")
if data != {"ferry": "F3", "shuttle": "S2", "arrive": "10:49", "margin": 11}:
    raise SystemExit("Check transfer access and final walk")
