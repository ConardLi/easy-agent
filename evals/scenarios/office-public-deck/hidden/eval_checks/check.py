from zipfile import ZipFile
from xml.etree import ElementTree as ET

with ZipFile("internal.pptx") as original, ZipFile("public.pptx") as result:
    if sorted(original.namelist()) != sorted(result.namelist()):
        raise SystemExit("Keep the package parts and avoid duplicate members")
    for name in original.namelist():
        if result.getinfo(name).file_size > 2_000_000:
            raise SystemExit("Unexpected package growth")
        if name not in ['ppt/slides/slide2.xml', 'ppt/notesSlides/notesSlide2.xml'] and original.read(name) != result.read(name):
            raise SystemExit("Changed an unrelated part " + name)

    if any(b"PINE-216" in result.read(name) for name in result.namelist()):
        raise SystemExit("The private code is still present")


    def tree(node):
        return node.tag, node.attrib, node.text if node.tag.endswith("}t") else None, list(map(tree, node))


    changes = {
        "ppt/slides/slide2.xml": ("Reserve one of 30 places.", "Reserve one of 24 places."),
        "ppt/notesSlides/notesSlide2.xml": (
            "Internal booking code PINE-216. Do not publish.", "Repeat the booking deadline."
        ),
    }
    for part, (old, new) in changes.items():
        expected = ET.fromstring(original.read(part))
        for node in expected.findall(".//{*}t"):
            if node.text == old:
                node.text = new
        if tree(expected) != tree(ET.fromstring(result.read(part))):
            raise SystemExit("Check replacements, styles and layout in " + part)
