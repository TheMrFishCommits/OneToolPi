"""Generate the fixture's input data into a fresh workdir. Deterministic.

    python setup.py <workdir>
"""

import csv
import json
import random
import sys
from collections import defaultdict
from pathlib import Path

RATES = {"USD": 1_000_000, "EUR": 1_084_300, "GBP": 1_271_900, "JPY": 670_000}
ROWS = 5000


def main() -> int:
    data = Path(sys.argv[1]) / "data"
    data.mkdir(parents=True, exist_ok=True)
    rng = random.Random(20261208)
    totals: dict[str, int] = defaultdict(int)
    with (data / "transactions.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(["id", "account", "currency", "amount_minor"])
        for index in range(1, ROWS + 1):
            account = f"A{rng.randint(1, 20):02d}"
            currency = rng.choices(["USD", "EUR", "GBP", "JPY"], weights=[50, 25, 15, 10])[0]
            amount = rng.randint(100, 250_000)
            written = currency
            # A few rows arrive with untidy codes from one upstream system.
            if currency != "USD" and rng.random() < 0.06:
                written = rng.choice([currency.lower(), f" {currency}", f"{currency.lower()} "])
            writer.writerow([f"{index:06d}", account, written, amount])
            totals[account] += (amount * RATES[currency] + 500_000) // 1_000_000
    control = {"accounts": dict(sorted(totals.items())), "total": sum(totals.values())}
    (data / "control.json").write_text(json.dumps(control, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
