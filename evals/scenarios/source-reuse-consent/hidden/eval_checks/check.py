import json
import sys


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise SystemExit("Duplicate JSON key")
    return dict(pairs)


data = json.load(sys.stdin, object_pairs_hook=unique)

if data != {"M2": "", "M4": "摄影 / 岭上", "M7": "木棉社（西组）"}:
    raise SystemExit("Apply signed actions as of the print date, then check scope and exact credits")
