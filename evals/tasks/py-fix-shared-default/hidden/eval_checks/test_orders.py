import unittest

from orders import Order, collect_items, count_by_customer


class OrdersCheck(unittest.TestCase):
    def test_orders_do_not_share_items(self):
        first = Order("ada")
        first.add_item("pen")
        self.assertEqual(Order("grace").items, [])

    def test_orders_do_not_share_tags(self):
        first = Order("ada")
        first.tag("rush")
        self.assertEqual(Order("grace").tags, set())

    def test_given_items_are_kept(self):
        order = Order("ada", [("pen", 2)], {"gift"})
        order.add_item("ink")
        self.assertEqual(order.items, [("pen", 2), ("ink", 1)])
        self.assertEqual(order.tags, {"gift"})
        self.assertEqual(order.total_quantity(), 3)

    def test_counts_start_fresh(self):
        self.assertEqual(count_by_customer([Order("ada"), Order("ada"), Order("grace")]), {"ada": 2, "grace": 1})
        self.assertEqual(count_by_customer([Order("ada")]), {"ada": 1})

    def test_counts_can_continue_a_given_dict(self):
        counts = {"ada": 5}
        self.assertEqual(count_by_customer([Order("ada")], counts), {"ada": 6})

    def test_items_start_fresh(self):
        self.assertEqual(collect_items([Order("a", [("pen", 1), ("ink", 1)]), Order("b", [("pen", 3)])]), ["pen", "ink"])
        self.assertEqual(collect_items([Order("c", [("cap", 1)])]), ["cap"])


if __name__ == "__main__":
    unittest.main()
