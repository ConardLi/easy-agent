"""The log format this tool reads.

A record line looks like::

    08:15 INFO user signed in

The time is HH:MM on a 24-hour clock, the level is one of DEBUG, INFO,
WARN or ERROR, and the rest of the line is the message. A line that does
not match is skipped.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

LEVELS = ("DEBUG", "INFO", "WARN", "ERROR")

_LINE = re.compile(r"^(\d{2}):(\d{2}) +(DEBUG|INFO|WARN|ERROR) +(.*)$")
_TIME = re.compile(r"^(\d{1,2}):(\d{2})$")


@dataclass(frozen=True)
class Record:
    """One parsed log line. The time is kept as minutes since midnight."""

    minutes: int
    level: str
    message: str

    def format(self) -> str:
        return f"{self.minutes // 60:02d}:{self.minutes % 60:02d} {self.level} {self.message}"


def parse_time(text: str) -> int:
    """Minutes since midnight for "HH:MM". Raises ValueError on anything else."""
    match = _TIME.match(text.strip())
    if match is None:
        raise ValueError(f"not a time of day: {text!r}")
    hours, minutes = int(match.group(1)), int(match.group(2))
    if hours > 23 or minutes > 59:
        raise ValueError(f"not a time of day: {text!r}")
    return hours * 60 + minutes


def parse_line(line: str) -> "Record | None":
    match = _LINE.match(line.rstrip("\n"))
    if match is None:
        return None
    hours, minutes = int(match.group(1)), int(match.group(2))
    if hours > 23 or minutes > 59:
        return None
    return Record(hours * 60 + minutes, match.group(3), match.group(4))


def read_records(path: str) -> "list[Record]":
    with open(path, encoding="utf-8") as handle:
        return [record for record in (parse_line(line) for line in handle) if record is not None]


def filter_records(records, level=None):
    """The records at `level`, or all of them when `level` is None."""
    if level is None:
        return list(records)
    wanted = level.upper()
    return [record for record in records if record.level == wanted]
