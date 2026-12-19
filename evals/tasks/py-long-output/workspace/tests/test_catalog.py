import unittest
from catalog.text import slugify, truncate

class CatalogCases(unittest.TestCase):
    pass

def make_case(i):
    def check(self):
        label = f"Stock item {i}"
        if i == 37:
            self.assertEqual(slugify("new / incoming"), "new-incoming")
        elif i == 342:
            self.assertEqual(truncate(label, 6), "Stock…")
        else:
            self.assertEqual(slugify(label), f"stock-item-{i}")
            self.assertEqual(truncate(label, 80), label)
    return check

for n in range(400):
    setattr(CatalogCases, f"test_catalog_label_and_card_width_for_inventory_item_{n:04}", make_case(n))
