import unittest
from datetime import date, timedelta
from orders.workflow import apply, Order

class Contract(unittest.TestCase):
    def test_paid_delivery(self):
        day = date(2024, 2, 29)
        order = Order()
        for event in ("pay", "ship", "deliver"):
            order = apply(order, event, day)
        self.assertEqual(order, Order("delivered", True, day))
        for age in (0, 1, 30):
            result = apply(order, "refund", day + timedelta(days=age))
            self.assertEqual(result, Order("refunded", False, day))
            with self.assertRaises(ValueError):
                apply(result, "refund", day)
        for age in (-1, 31):
            with self.assertRaises(ValueError):
                apply(order, "refund", day + timedelta(days=age))
        for bad in (Order("shipped", True, day), Order("delivered", False, day), Order("delivered", True)):
            with self.assertRaises(ValueError):
                apply(bad, "refund", day)
