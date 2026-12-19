"""The logtool command line."""

from __future__ import annotations

import argparse
import sys

from .records import filter_records, read_records


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="logtool", description="Print log records from a file.")
    parser.add_argument("path", help="the log file to read")
    parser.add_argument("--level", help="only records at this level")
    return parser


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        records = read_records(args.path)
    except OSError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    for record in filter_records(records, level=args.level):
        print(record.format())
    return 0
