import sys
import unicodedata

rows = {}
for line in sys.stdin:
    line = unicodedata.normalize("NFKC", line).strip()
    if not line:
        continue
    key, delimiter, value = line.partition("=")
    key = key.strip()
    if not delimiter or key in rows:
        raise SystemExit("Expected one key=value line per field")
    rows[key] = value.strip()

equipment = sorted(part.strip() for part in rows.pop("设备", "").split("、"))
if equipment != sorted(["移动展架", "无线麦克风", "投影仪"]):
    raise SystemExit("Check equipment additions, replacements and retained items")
if rows != {
    "日期": "2027-05-13",
    "时段": "10:00-12:00",
    "场地": "竹厅",
    "现场人数": "21",
    "连线": "否",
}:
    raise SystemExit("Check which corrections were kept and which event they apply to")
