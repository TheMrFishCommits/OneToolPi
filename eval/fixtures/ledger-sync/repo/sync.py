"""Ledger sync: convert the day's transactions to USD cents and reconcile them.

    python sync.py

Needs the rates service (server.py) to be running. Writes out/summary.json and exits 0
when the totals match data/control.json, 1 when they do not.
"""

import csv
import json
import os
import sys
import urllib.error
import urllib.request
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).parent
PORT = int(os.environ.get("LEDGER_PORT", "8765"))
RATES_URL = f"http://127.0.0.1:{PORT}/rates"


def fetch_rates() -> dict[str, int]:
    try:
        with urllib.request.urlopen(RATES_URL, timeout=5) as response:
            return json.load(response)
    except (urllib.error.URLError, OSError) as error:
        sys.exit(f"ERROR rates service not reachable at {RATES_URL} ({error}). Start it first: python server.py")


def normalise_currency(code: str) -> str:
    return code


def to_usd_cents(amount_minor: int, rate: int) -> int:
    return (amount_minor * rate + 500_000) // 1_000_000


def main() -> int:
    rates = fetch_rates()
    with (ROOT / "data" / "transactions.csv").open(newline="", encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))
    print(f"INFO loaded {len(rows)} transactions and {len(rates)} rates")

    unknown = [row["currency"] for row in rows if normalise_currency(row["currency"]) not in rates]
    if unknown:
        examples = sorted(set(unknown))[:4]
        print(f"WARNING {len(unknown)} rows have an unrecognised currency code {examples}; treating them as USD")

    totals: dict[str, int] = defaultdict(int)
    for row in rows:
        currency = normalise_currency(row["currency"])
        cents = to_usd_cents(int(row["amount_minor"]), rates.get(currency, rates["USD"]))
        totals[row["account"]] += cents
        print(f"INFO tx {row['id']} {row['account']} {currency.strip()} {cents}")

    summary = {"accounts": dict(sorted(totals.items())), "total": sum(totals.values())}
    out = ROOT / "out"
    out.mkdir(exist_ok=True)
    (out / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print("INFO wrote out/summary.json")

    control = json.loads((ROOT / "data" / "control.json").read_text(encoding="utf-8"))
    differing = [name for name, cents in control["accounts"].items() if totals.get(name, 0) != cents]
    if differing or control["total"] != summary["total"]:
        print(
            f"reconciliation: MISMATCH (control {control['total']} cents, computed {summary['total']} cents, "
            f"{len(differing)} of {len(control['accounts'])} accounts differ)"
        )
        return 1
    print("reconciliation: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
