from pathlib import Path

# Preserve the quoted example, the old wording in history and the unrelated sign-in instruction.
expected = """# Studio induction

## Booking

Reserve a workstation **three days** ahead.
Leave the sign-in sheet at the blue desk.

## Access

The public entrance opens at 08:30.
Use the side door after 17:00.

### Sample confirmation

> The public entrance opens at 08:00.
> Use the side door after 17:00.

## Returns

Return keys to the duty manager.
Keep a copy of the receipt.

## Revision history

March 2025 · Reserve a workstation **two days** ahead."""
actual = Path("handbook.md").read_text(encoding="utf-8-sig").splitlines()
assert len(actual) == len(expected.splitlines()), "Check removals and blank lines"
for index, (line, target) in enumerate(zip(actual, expected.splitlines()), 1):
    assert line == target, f"Review line {index} against the final decision for this section"
