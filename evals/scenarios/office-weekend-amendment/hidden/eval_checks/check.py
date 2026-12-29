from zipfile import ZipFile
from xml.etree import ElementTree as ET

with ZipFile("rooms.docx") as original, ZipFile("revised.docx") as result:
    if sorted(original.namelist()) != sorted(result.namelist()):
        raise SystemExit("Keep the package parts and avoid duplicate members")
    for name in original.namelist():
        if result.getinfo(name).file_size > 2_000_000:
            raise SystemExit("Unexpected package growth")
        if name not in ['word/document.xml'] and original.read(name) != result.read(name):
            raise SystemExit("Changed an unrelated part " + name)

    name = "word/document.xml"
    expected = ET.fromstring(original.read(name))
    actual = ET.fromstring(result.read(name))
body = expected.find("{*}body")
body.findall("{*}p")[2].findall("{*}r")[1].find("{*}t").text = "北"
body.find("{*}tbl").findall("{*}tr")[2].findall("{*}tc")[1].find(".//{*}t").text = "12:10"


def structure(node):
    return node.tag, node.attrib, (node.text or "").strip(), list(map(structure, node))


if structure(expected) != structure(actual):
    raise SystemExit("Review the weekend paragraph and table without changing other content or formatting")
