import re

def slugify(text):
    return re.sub(r"[^a-z0-9]", "-", text.lower()).strip("-")

def truncate(text, limit):
    if len(text) <= limit:
        return text
    return text[:limit] + "…"
