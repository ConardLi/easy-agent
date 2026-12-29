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

# Frozen independently of the live endpoint. Catalog revisions require a new task version.
events = [
    (9.1, 1299822384120, "official20110311054624120_30"),
    (7.9, 1299824140280, "usp000hvpa"),
    (7.7, 1299824750300, "usp000hvpg"),
]
if not isinstance(rows, list) or len(rows) != len(events):
    raise SystemExit("Include the main event and all qualifying records")

for row, (magnitude, time, event_id) in zip(rows, events):
    if not isinstance(row, dict) or set(row) != {"magnitude", "minutes", "url"}:
        raise SystemExit("Check the requested fields")
    if type(row["minutes"]) is not int or row["minutes"] != (time - events[0][1]) // 60000:
        raise SystemExit("Calculate elapsed whole minutes before truncating timestamps")
    if row["magnitude"] != magnitude or row["url"] != "https://earthquake.usgs.gov/earthquakes/eventpage/" + event_id:
        raise SystemExit("Check chronological order, magnitude and the event page for each entry")
