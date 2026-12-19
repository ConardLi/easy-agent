"""A small tabular report."""


class Report:
    def __init__(self, title):
        self.title = title
        self.rows = []

    def add(self, **values):
        self.rows.append(values)
        return self

    def columns(self):
        """Every key that appears in the rows, in the order first seen."""
        seen = []
        for row in self.rows:
            for key in row:
                if key not in seen:
                    seen.append(key)
        return seen

    def to_text(self):
        lines = [self.title, "=" * len(self.title)]
        for row in self.rows:
            lines.append(", ".join("%s=%s" % (key, value) for key, value in row.items()))
        return "\n".join(lines) + "\n"
