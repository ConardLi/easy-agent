import json
import sys


def unique(pairs):
    if len(pairs) != len(dict(pairs)):
        raise SystemExit("Duplicate key")
    return dict(pairs)


try:
    rows = json.load(sys.stdin, object_pairs_hook=unique)
except ValueError:
    raise SystemExit("Expected one JSON array")

# Fixed catalogue evidence for offline checks. Never consult the candidate's workspace.
works = [
    ("Wheat Field with Cypresses", 1889, "1993.132", 436535),
    ("Irises", 1890, "58.187", 436528),
]
if not isinstance(rows, list) or len(rows) != len(works):
    raise SystemExit("Check artist and date eligibility")

for row, (title, year, accession, object_id) in zip(rows, works):
    if not isinstance(row, dict) or set(row) != {"title", "year", "accession", "url"}:
        raise SystemExit("Expected the four label fields")
    if type(row["year"]) is not int or (row["title"], row["year"]) != (title, year):
        raise SystemExit("Check label text, date and chronological order")
    if row["accession"] != accession or row["url"] != f"https://www.metmuseum.org/art/collection/search/{object_id}":
        raise SystemExit("Keep each accession number and public object page with its work")
