from dataclasses import dataclass, replace
from datetime import date
from typing import Optional

@dataclass(frozen=True)
class Order:
    state: str = "created"
    paid: bool = False
    delivered_on: Optional[date] = None

TRANSITIONS = {
    ("created", "pay"): ("paid", {"paid": True}),
    ("paid", "ship"): ("shipped", {}),
    ("shipped", "deliver"): ("delivered", {}),
}

def apply(order, event, today):
    rule = TRANSITIONS.get((order.state, event))
    if rule is None:
        raise ValueError("event not allowed")
    state, changes = rule
    if event == "deliver":
        changes = dict(changes, delivered_on=today)
    return replace(order, state=state, **changes)
