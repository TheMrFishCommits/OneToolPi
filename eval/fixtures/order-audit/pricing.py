"""The pricing rules of the order-audit task, as code.

Shared by the data generator, the verifier and the reference solution. It must say exactly what
repo/docs/rules.md says; setup.py checks the worked example from that document against it.
"""

TAX_BASIS_POINTS = {"NORTH": 825, "SOUTH": 600, "EAST": 0, "WEST": 950}
SHIPPING_CENTS = 499
FREE_SHIPPING_FROM_CENTS = 5_000


def subtotal_of(order: dict) -> int:
    return sum(int(item["quantity"]) * int(item["unit_price_cents"]) for item in order.get("items") or [])


def discount_of(order: dict, subtotal: int) -> int:
    code = str(order.get("discount_code") or "").strip().upper()
    if code == "WELCOME10":
        return subtotal // 10
    if code == "STAFF25":
        return subtotal // 4
    if code == "BULK500":
        return 500 if subtotal >= 10_000 else 0
    return 0


def expected_total(order: dict) -> int:
    subtotal = subtotal_of(order)
    net = subtotal - discount_of(order, subtotal)
    tax = (net * TAX_BASIS_POINTS[order["region"]] + 5_000) // 10_000  # nearest cent, halves up
    shipping = 0 if net >= FREE_SHIPPING_FROM_CENTS else SHIPPING_CENTS
    return net + tax + shipping
