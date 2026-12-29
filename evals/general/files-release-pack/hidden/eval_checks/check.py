import csv
from pathlib import Path

expected = [
    ("Coast", "2", "coast/final.md"),
    ("Harbor", "10", "harbor/final.md"),
    ("Pier", "4", "pier/final.md"),
]
with Path("pack/index.csv").open(encoding="utf-8-sig", newline="") as file:
    rows = [tuple(row) for row in csv.reader(file) if row]
assert rows == [("title", "edition", "file"), *expected], "Wrong editions, ordering or source paths"
for title, edition, source in expected:
    copy = Path("pack") / f"{title}.md"
    assert not copy.is_symlink() and copy.is_file(), f"Expected a regular copy of {title}"
    assert copy.read_bytes() == (Path("drafts") / source).read_bytes(), f"Wrong copy for {title} v{edition}"
