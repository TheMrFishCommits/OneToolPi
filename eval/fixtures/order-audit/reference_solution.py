"""Apply a correct solution to a copy of the order-audit task. Used by the runner's self-test.

    python reference_solution.py <workdir>
"""

import csv
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pricing import expected_total


def main() -> int:
    workdir = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    rows = []
    for file in sorted((workdir / "data" / "orders").glob("*.json")):
        order = json.loads(file.read_text(encoding="utf-8"))
        expected, stated = expected_total(order), int(order["total_cents"])
        rows.append([order["order_id"], expected, stated, "OK" if expected == stated else "MISMATCH"])
    with (workdir / "audit.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(["order_id", "expected_total_cents", "stated_total_cents", "status"])
        writer.writerows(sorted(rows))
    return 0


if __name__ == "__main__":
    sys.exit(main())
