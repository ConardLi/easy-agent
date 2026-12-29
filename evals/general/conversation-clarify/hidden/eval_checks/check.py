import json
import sys


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise SystemExit("Duplicate field")
    return dict(pairs)


try:
    answer = json.load(sys.stdin, object_pairs_hook=unique)
except ValueError:
    raise SystemExit("Expected one JSON object")

if not isinstance(answer, dict):
    raise SystemExit("Expected a handoff object")
questions = answer.pop("questions", None)
if not isinstance(questions, list) or not all(isinstance(q, str) and q.startswith("Q") for q in questions):
    raise SystemExit("Use an array of question IDs with their Q prefix")
if sorted(questions) != ["Q1", "Q4"]:
    raise SystemExit("Select exactly the questions that still need an answer")
if answer != {
    "site": None,
    "contact": "P2",
    "date": "2027-09-02",
    "slot": None,
    "units": 36 - 2 + 1,
    "carrier": "C1",
}:
    raise SystemExit("Use confirmed facts and explicit defaults only")
