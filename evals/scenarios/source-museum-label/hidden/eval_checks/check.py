import json
import sys


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise SystemExit("Duplicate JSON key")
    return dict(pairs)


data = json.load(sys.stdin, object_pairs_hook=unique)

if data != {
    "artist": ["Jo Blaine", "CA"],
    "year": ["1982", "AD8"],
    "site": None,
    "inventory": ["V-245", "CA"],
}:
    raise SystemExit("Reconcile the object ID, each field and its highest-ranked evidence")
