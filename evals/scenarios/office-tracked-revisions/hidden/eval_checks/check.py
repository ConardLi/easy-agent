import json
import sys


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise SystemExit("Duplicate JSON key")
    return dict(pairs)


data = json.load(sys.stdin, object_pairs_hook=unique)

if data != {"room": "407", "opens": "10:15", "ticketsClose": "10:00"}:
    raise SystemExit("Read the accepted public counter text and calculate its cutoff")
