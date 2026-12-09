"""Generate the orders for the order-audit task.

    python setup.py <workdir>

Writes <workdir>/data/orders/ord-NNNN.json, 80 files. The output is the same every time.
"""

import json
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pricing import SHIPPING_CENTS, discount_of, expected_total, subtotal_of

ORDERS = 80
MISMATCHED = 11
REGIONS = ("NORTH", "SOUTH", "EAST", "WEST")
CODES = (None, None, None, None, "WELCOME10", "welcome10", "BULK500", "bulk500", "STAFF25", "SPRING", "")
SKUS = ("cable-2m", "hub-4port", "stand-alu", "sleeve-13", "dock-mini", "lamp-clip", "mat-xl", "pen-set", "cam-cover", "riser-wood")


def check_worked_example() -> None:
    """The example in repo/docs/rules.md, so the document and the code cannot drift apart."""
    example = {
        "region": "NORTH",
        "discount_code": "WELCOME10",
        "items": [{"quantity": 3, "unit_price_cents": 1250}, {"quantity": "1", "unit_price_cents": 899}],
    }
    assert expected_total(example) == 5029, expected_total(example)


def wrong_total(order: dict, kind: str) -> int:
    """A plausible wrong total: the kind of slip a billing system makes."""
    right = expected_total(order)
    subtotal = subtotal_of(order)
    net = subtotal - discount_of(order, subtotal)
    if kind == "shipping":
        wrong = right - SHIPPING_CENTS if net < 5_000 else right + SHIPPING_CENTS
    elif kind == "discount":
        wrong = expected_total({**order, "discount_code": None})
    elif kind == "tax_on_subtotal":
        wrong = expected_total({**order, "discount_code": None}) - discount_of(order, subtotal)
    else:
        wrong = right + 100
    return wrong if wrong != right else right + 100


def main() -> int:
    check_worked_example()
    workdir = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    out = workdir / "data" / "orders"
    out.mkdir(parents=True, exist_ok=True)
    rng = random.Random(20261209)
    mismatched = set(rng.sample(range(1, ORDERS + 1), MISMATCHED))
    kinds = ("shipping", "discount", "tax_on_subtotal", "plain")

    for number in range(1, ORDERS + 1):
        order_id = f"ord-{number:04d}"
        items = []
        for _ in range(0 if number == 37 else rng.randint(1, 5)):
            quantity = rng.randint(1, 6)
            items.append(
                {
                    "sku": rng.choice(SKUS),
                    "quantity": str(quantity) if rng.random() < 0.15 else quantity,
                    "unit_price_cents": rng.choice((349, 899, 1250, 1999, 2450, 3999, 5600)),
                }
            )
        order: dict = {"order_id": order_id, "region": rng.choice(REGIONS), "items": items}
        code = rng.choice(CODES)
        if code is not None or rng.random() < 0.5:
            order["discount_code"] = code  # otherwise the field is left out altogether
        order["total_cents"] = wrong_total(order, rng.choice(kinds)) if number in mismatched else expected_total(order)
        (out / f"{order_id}.json").write_text(json.dumps(order, indent=2) + "\n", encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
