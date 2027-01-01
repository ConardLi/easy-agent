import csv
from decimal import Decimal
from pathlib import Path


def table(name, columns):
    with Path(name).open(encoding="utf-8-sig", newline="") as stream:
        header, *rows = (record for record in csv.reader(stream) if record)
    assert header == columns.split(","), f"Incorrect {name} columns"
    return rows


queues = table("queues.csv", "queue,tickets,answered,on_time,median_minutes")
expected = [("north", 4, 3, 2, 10), ("south", 5, 4, 2, 18.5), ("ALL", 9, 7, 4, 15)]
assert len(queues) == len(expected), "Expected two desks and ALL"
for (queue, *metrics), (name, *values) in zip(queues, expected):
    assert queue == name and list(map(Decimal, metrics)) == values, f"Check counts and median for {name}"

followup = table("followup.csv", "ticket,reason,minutes")
actual = [(ticket, reason, Decimal(minutes) if minutes else None) for ticket, reason, minutes in followup]
assert actual == [
    ("A2", "late", 32),
    ("A3", "unanswered", None),
    ("B7", "late", 22),
    ("B8", "unanswered", None),
    ("B9", "late", 15),
], "Check the missed targets and actual minutes"
