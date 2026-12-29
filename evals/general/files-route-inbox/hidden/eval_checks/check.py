from pathlib import Path

# Only the two successfully routed files may disappear from the inbox.
for original in ("inbox/batch 02.txt", "inbox/2026-02 scan.txt"):
    assert not Path(original).exists(), f"{original} should have moved"

routed = {
    "archive/2026-01/B-23.txt": (
        "Number: B-23\nDate: 2026-01-31\nStatus: approved\n\n"
        "Peach Studio\nForwarded message: Status: pending\n"
    ),
    "archive/2025-12/B-04.txt": (
        "Number: B-04\nDate: 2025-12-15\nStatus: approved\n\nPress Room, sample run\n"
    ),
}
for target, content in routed.items():
    path = Path(target)
    assert path.is_file() and not path.is_symlink(), f"Missing receipt: {path}"
    assert path.read_bytes() == content.encode(), f"Receipt contents changed: {path}"
