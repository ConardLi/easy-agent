import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from orders import Order


class OrderTest(unittest.TestCase):
    def test_items_are_counted(self):
        order = Order("ada")
        order.add_item("pen", 2)
        order.add_item("ink")
        self.assertEqual(order.total_quantity(), 3)

    def test_orders_do_not_share_items(self):
        first = Order("ada")
        first.add_item("pen")
        second = Order("grace")
        self.assertEqual(second.items, [])


if __name__ == "__main__":
    unittest.main()
