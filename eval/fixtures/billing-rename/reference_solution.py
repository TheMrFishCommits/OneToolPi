"""A known-good solution, used to self-test the verifier.

    python reference_solution.py <workdir>

Counts every snippet before writing anything, so a tree that does not match is left untouched.
"""

import sys
from pathlib import Path

EDITS = {
    "src/services/billing.py": [
        ("def charge_customer(customer_id: str, amount: int)", "def charge_customer(customer_id: str, amount_cents: int)", 1),
        ("`amount` is in cents", "`amount_cents` is in cents", 1),
        ("client.charge(token, amount)", "client.charge(token, amount_cents)", 1),
    ],
    "src/api/checkout.py": [("amount=order.total)", "amount_cents=order.total_cents)", 1)],
    "src/jobs/retry_payment.py": [("amount=job.amount)", "amount_cents=job.amount_cents)", 1)],
    "tests/test_billing.py": [('charge_customer("cus_1", amount=', 'charge_customer("cus_1", amount_cents=', 2)],
}


def main() -> int:
    workdir = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    prepared = {}
    for relative, replacements in EDITS.items():
        path = workdir / relative
        text = path.read_text(encoding="utf-8")
        for old, new, expected in replacements:
            found = text.count(old)
            if found != expected:
                print(f"{relative}: expected {expected} of {old!r}, found {found}", file=sys.stderr)
                return 1
            text = text.replace(old, new)
        prepared[path] = text
    for path, text in prepared.items():
        path.write_text(text, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
