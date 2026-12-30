"""Inspect workbook content rather than OOXML packing, cell style indices or cached sums."""
import json
import posixpath
import sys
from decimal import Decimal as D, ROUND_HALF_UP
from xml.etree import ElementTree as ET
from zipfile import ZipFile


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def xml(name):
    root = ET.fromstring(book.read(name))
    for item in root.iter():
        item.tag = item.tag.split("}")[-1]
    return root


def text(item):
    return "".join(t.text or "" for t in item.iter("t"))


def cells(sheet):
    found = {}
    for c in sheet.findall("sheetData/row/c"):
        if any(c.find(t) is not None for t in ("v", "is", "f")):
            require(c.get("r") not in found, "Duplicate worksheet cell")
            found[c.get("r")] = c
    return found


def check(data, address, expected, fmt=None, formula=None, yellow=False):
    c = data.pop(address)
    raw = c.findtext("v")
    kind = c.get("t", "n")
    if formula:
        actual = (c.findtext("f") or "").upper().replace(" ", "").replace("'", "")
        require(actual == formula, f"{address} formula changed")
        require(not raw or (kind == "n" and abs(D(raw) - expected) < D("1e-8")), f"{address} stale preview")
    elif isinstance(expected, str):
        value = text(c) if kind == "inlineStr" else strings[int(raw)] if kind == "s" else raw
        require(c.find("f") is None and value == expected, f"{address} label changed")
    else:
        require(c.find("f") is None and kind == "n" and D(raw) == expected, f"{address} wrong input")
    if fmt:
        style = styles.find("cellXfs")[int(c.get("s", "0"))]
        require(formats.get(style.get("numFmtId")) == fmt, f"{address} number format changed")
        fill = styles.find("fills")[int(style.get("fillId", "0"))].find("patternFill")
        color = fill.find("fgColor") if fill is not None and fill.get("patternType") == "solid" else None
        is_yellow = color is not None and color.get("rgb", "").upper().endswith("FFF2CC")
        require(is_yellow == yellow, f"{address} input shading changed")


with ZipFile("june.xlsx") as book:
    require(len(set(book.namelist())) == len(book.namelist()), "Duplicate workbook parts")
    workbook = xml("xl/workbook.xml")
    require(workbook.find("calcPr") is None or workbook.find("calcPr").get("calcMode") != "manual", "Recalculation disabled")
    rels = {r.get("Id"): posixpath.normpath(posixpath.join("/xl", r.get("Target")))[1:]
            for r in xml("xl/_rels/workbook.xml.rels")}
    sheets = workbook.findall("sheets/sheet")
    require([s.get("name") for s in sheets] == ["付款", "验收"], "Unexpected sheet order")
    rid = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
    pay, lines = [cells(xml(rels[s.get(rid)])) for s in sheets]
    strings = [text(si) for si in xml("xl/sharedStrings.xml")] if "xl/sharedStrings.xml" in book.namelist() else []
    styles = xml("xl/styles.xml")
    formats = {"3": "#,##0", "4": "#,##0.00"}
    formats.update({f.get("numFmtId"): f.get("formatCode") for f in styles.findall("numFmts/numFmt")})

for data, title, name, headers in [
    (pay, "六月印务付款申请", "付款", ["供应商", "验收额（元）", "预付抵扣（元）", "本次付（元）"]),
    (lines, "六月印务验收明细", "验收", ["供应商 / 工单", "结算份数", "合同单价（元）", "验收额（元）"]),
]:
    check(data, "B2", title)
    check(data, "B3", name)
    for col, header in zip("BCDE", headers):
        check(data, col + "5", header)

# Independent line-by-line reconciliation. Quantities are net of accepted returns.
orders = [
    ("朗川", "07 11 26 30", [720-7+450-20, 580-20, 150-25, 0], "1.125 0.844 3.625 4.16", "350.40"),
    ("明达", "11 07 13 27", [500-30, 400+425-5, 210+205-5, 320-5], "1.275 1.995 0.585 3.675", "275.20"),
    ("禾田", "13 30 11 26", [705-5, 0, 728-14, 800-5], "0.905 2.275 1.145 0.686", "200"),
]
money = "#,##0.00"
payouts = {}
gross = prepaid = D(0)
for j, (name, ids, counts, rates, advance) in enumerate(orders, 6):
    start = 6 + (j-6)*4
    subtotal = D(0)
    for i, (order, qty, rate) in enumerate(zip(ids.split(), counts, rates.split()), start):
        amount = (qty * D(rate)).quantize(D("0.01"), rounding=ROUND_HALF_UP)
        subtotal += amount
        check(lines, f"B{i}", name + " / " + order)
        check(lines, f"C{i}", qty, "#,##0", yellow=True)
        check(lines, f"D{i}", D(rate), "0.000")
        check(lines, f"E{i}", amount, money, f"ROUND(C{i}*D{i},2)")
    gross += subtotal
    prepaid += D(advance)
    payouts[name] = subtotal - D(advance)
    check(pay, f"B{j}", name)
    check(pay, f"C{j}", subtotal, money, f"SUM(验收!E{start}:E{start+3})")
    check(pay, f"D{j}", D(advance), money, yellow=True)
    check(pay, f"E{j}", payouts[name], money, f"C{j}-D{j}")
check(pay, "B9", "合计")
total = gross - prepaid
for col, value in zip("CDE", (gross, prepaid, total)):
    check(pay, col+"9", value, money, f"SUM({col}6:{col}8)")
require(not pay and not lines, "Unrequested workbook additions")

def unique_object(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "Conflicting handoff fields")
    return obj


answer = json.load(sys.stdin, parse_float=D, object_pairs_hook=unique_object)
actions = answer.pop("followUp")
require(answer == {"pay": payouts, "total": total, "delta": total - 9330}, "Payment handoff mismatch")
require(sorted(actions, key=lambda x: x["ref"]) == [
    {"vendor": "禾田", "order": "30", "action": "补验收", "ref": "C88"},
    {"vendor": "朗川", "order": "30", "action": "等解冻", "ref": "N71"},
], "Incomplete follow-up")
