from zipfile import ZipFile
from xml.etree import ElementTree as ET

with ZipFile("draft.xlsx") as original, ZipFile("plan.xlsx") as result:
    if sorted(original.namelist()) != sorted(result.namelist()):
        raise SystemExit("Keep the package parts and avoid duplicate members")
    for name in original.namelist():
        if result.getinfo(name).file_size > 2_000_000:
            raise SystemExit("Unexpected package growth")
        if name not in ['xl/worksheets/sheet1.xml'] and original.read(name) != result.read(name):
            raise SystemExit("Changed an unrelated part " + name)

    sheet = "xl/worksheets/sheet1.xml"
    before = ET.fromstring(original.read(sheet))
    after = ET.fromstring(result.read(sheet))
    for cell, formula in {"D3": "B3*C3", "D5": "SUM(D2:D4)"}.items():
        query = ".//{*}c[@r='" + cell + "']/{*}f"
        node = after.find(query)
        if node is None or "".join((node.text or "").upper().split()) != formula:
            raise SystemExit("Correct the live formula in " + cell)
        node.text = before.find(query).text


def structure(element):
    return element.tag, element.attrib, (element.text or "").strip(), list(map(structure, element))


if structure(before) != structure(after):
    raise SystemExit("Keep the rest of Plan intact")
