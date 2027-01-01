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

if not isinstance(answer, dict) or answer.keys() != {"gate", "latest", "yuan", "sources"}:
    raise SystemExit("Expected gate, latest, yuan and sources")
if answer["gate"] != "南门" or answer["latest"] != "13:40":
    raise SystemExit("Check the group's entrance and the slot boundary")
if answer["yuan"] != 6 * 40 + 3 * 20 + 60:
    raise SystemExit("Check adult exemptions, children's age bands and guide fee")

required = {"gate": ["A18"], "latest": ["S32"], "yuan": ["A19", "M03", "M04"]}
sources = answer["sources"]
if not isinstance(sources, dict) or sources.keys() != required.keys():
    raise SystemExit("Each conclusion needs its own sources")
for claim, expected in required.items():
    refs = sources[claim]
    if not isinstance(refs, list) or not all(isinstance(ref, str) for ref in refs):
        raise SystemExit(f"Expected a list of clause IDs for {claim}")
    # Brackets printed around an ID in the notices are optional in the reply.
    refs = [ref.strip().upper() for ref in refs]
    ids = [ref[1:-1] if ref.startswith("[") and ref.endswith("]") else ref for ref in refs]
    if sorted(ids) != expected:
        raise SystemExit(f"Evidence is incomplete, duplicated or out of scope for {claim}")
