from pathlib import Path
import re


def cells(line):
    return [cell.strip() for cell in line.removeprefix("|").removesuffix("|").split("|")]


lines = Path("actions.md").read_text(encoding="utf-8-sig").strip().splitlines()
header, separator, *rows = [cells(line.strip()) for line in lines]
assert header == ["编号", "事项", "负责人", "截止日", "来源"], "Check the table header"
assert len(separator) == 5 and all(re.fullmatch(r":?-+:?", s) for s in separator), "Use a Markdown divider"
expected = [
    ["P03", "确认讲师", "周乔", "2026-11-06", "M2"],
    ["P06", "借用展板", "吴语", "2026-11-06", "M3"],
    ["P02", "打印导览图", "林夏", "2026-11-09", "M2"],
    ["P08", "归还物资", "待定", "2026-11-12", "M3"],
    ["P07", "开放报名", "许禾", "待定", "M3"],
]
assert len(rows) == len(expected), "Include every active assignment exactly once"
for row, target in zip(rows, expected):
    assert row == target, f"Check order, owner, dates and decision source for {target[0]}"
