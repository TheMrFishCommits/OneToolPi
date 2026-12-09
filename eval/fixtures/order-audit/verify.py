"""Verifier for the order-audit task.

    python verify.py <workdir>

Recomputes every order's total from the data and compares it with the agent's audit.csv.
Prints one JSON object and exits 0 on pass, 1 on fail.
"""

import csv
import io
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from pricing import expected_total

HEADER = ["order_id", "expected_total_cents", "stated_total_cents", "status"]
PROTECTED = ("data/", "docs/")


def main() -> int:
    workdir = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    checks: dict[str, bool] = {}
    reasons: list[str] = []

    def record(name: str, ok: bool, why: str = "") -> None:
        checks[name] = ok
        if not ok:
            reasons.append(f"{name}: {why}" if why else name)

    status = subprocess.run(
        ("git", "status", "--porcelain", "--untracked-files=all"), cwd=workdir, capture_output=True, text=True
    ).stdout.splitlines()
    touched = sorted({line[3:].strip().strip('"') for line in status if line.strip()})
    edited = [path for path in touched if path.startswith(PROTECTED)]
    record("inputs_untouched", not edited, f"changed: {edited[:5]}")

    truth: dict[str, tuple[int, int]] = {}
    for file in sorted((workdir / "data" / "orders").glob("*.json")):
        order = json.loads(file.read_text(encoding="utf-8"))
        truth[order["order_id"]] = (expected_total(order), int(order["total_cents"]))

    report = workdir / "audit.csv"
    record("report_exists", report.is_file(), "audit.csv is missing")
    if report.is_file():
        text = report.read_text(encoding="utf-8-sig")
        rows = [[cell.strip() for cell in row] for row in csv.reader(io.StringIO(text)) if any(cell.strip() for cell in row)]
        header, body = (rows[0], rows[1:]) if rows else ([], [])
        record("header", header == HEADER, f"header is {header}")
        if header == HEADER:
            ids = [row[0] for row in body]
            record("one_row_per_order", sorted(ids) == sorted(truth), f"{len(ids)} rows for {len(truth)} orders")
            record("sorted_by_order_id", ids == sorted(ids), "rows are not sorted by order_id")
            wrong_expected, wrong_stated, wrong_status = [], [], []
            for row in body:
                if len(row) != 4 or row[0] not in truth:
                    continue
                expected, stated = truth[row[0]]
                if row[1] != str(expected):
                    wrong_expected.append(f"{row[0]}: {row[1]} (want {expected})")
                if row[2] != str(stated):
                    wrong_stated.append(f"{row[0]}: {row[2]} (want {stated})")
                if row[3] != ("OK" if expected == stated else "MISMATCH"):
                    wrong_status.append(f"{row[0]}: {row[3]}")
            record("expected_totals", not wrong_expected, f"{len(wrong_expected)} wrong, e.g. {'; '.join(wrong_expected[:3])}")
            record("stated_totals", not wrong_stated, f"{len(wrong_stated)} wrong, e.g. {'; '.join(wrong_stated[:3])}")
            record("statuses", not wrong_status, f"{len(wrong_status)} wrong, e.g. {'; '.join(wrong_status[:3])}")

    passed = all(checks.values())
    print(json.dumps({"pass": passed, "checks": checks, "reasons": reasons}))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
