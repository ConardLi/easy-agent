"""Orders, their items, and a few summaries."""


class Order:
    def __init__(self, customer, items=[], tags=set()):
        self.customer = customer
        self.items = items
        self.tags = tags

    def add_item(self, name, quantity=1):
        self.items.append((name, quantity))

    def tag(self, label):
        self.tags.add(label)

    def total_quantity(self):
        return sum(quantity for _, quantity in self.items)


def count_by_customer(orders, counts={}):
    """How many orders each customer has."""
    for order in orders:
        counts[order.customer] = counts.get(order.customer, 0) + 1
    return counts


def collect_items(orders, seen=[]):
    """Every distinct item name across the orders, in first-seen order."""
    for order in orders:
        for name, _ in order.items:
            if name not in seen:
                seen.append(name)
    return seen
