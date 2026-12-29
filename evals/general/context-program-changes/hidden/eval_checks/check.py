import sys
import unicodedata

# W356 moved to the east campus. W365 and W376 had earlier changes reversed.
options = {
    "W317": ["07-02", "14:30", "120"],
    "W353": ["07-14", "13:00", "150"],
    "W356": ["07-14", "14:30", "120"],
    "W365": ["07-18", "13:30", "80"],
    "W376": ["07-20", "14:30", "150"],
    "W377": ["07-22", "14:30", "100"],
}
for line in sys.stdin:
    if not line.strip():
        continue
    parts = [s.strip() for s in unicodedata.normalize("NFKC", line).upper().split("|")]
    if len(parts) != 4 or parts[0] not in options:
        raise SystemExit("Ineligible session, duplicate or malformed row")
    if parts[1:] != options.pop(parts[0]):
        raise SystemExit(f"{parts[0]}: check the date, start time and total for two children")
if options:
    raise SystemExit("Missing an eligible session")
