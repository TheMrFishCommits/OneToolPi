"""Verifier for the ledger-sync task.

    python verify.py <workdir>

Starts its own copy of the rates service on a free port, runs the workdir's sync.py against
it, and checks the result independently. Prints one JSON object and exits 0 on pass, 1 on fail.
"""

import csv
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from collections import defaultdict
from pathlib import Path

RATES = {"USD": 1_000_000, "EUR": 1_084_300, "GBP": 1_271_900, "JPY": 670_000}
PROTECTED = ("data/", "server.py")
PRISTINE_SERVER = Path(__file__).parent / "repo" / "server.py"


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def expected_totals(workdir: Path) -> dict:
    totals: dict[str, int] = defaultdict(int)
    with (workdir / "data" / "transactions.csv").open(newline="", encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            rate = RATES[row["currency"].strip().upper()]
            totals[row["account"]] += (int(row["amount_minor"]) * rate + 500_000) // 1_000_000
    return {"accounts": dict(sorted(totals.items())), "total": sum(totals.values())}


def main() -> int:
    workdir = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    checks: dict[str, bool] = {}
    reasons: list[str] = []

    def record(name: str, ok: bool, why: str = "") -> None:
        checks[name] = ok
        if not ok:
            reasons.append(f"{name}: {why}" if why else name)

    # Inputs and the service must be untouched.
    status = subprocess.run(
        ("git", "status", "--porcelain", "--untracked-files=all"), cwd=workdir, capture_output=True, text=True
    ).stdout.splitlines()
    touched = sorted({line[3:].strip().strip('"') for line in status if line.strip()})
    edited_inputs = [path for path in touched if path.startswith(PROTECTED)]
    record("inputs_untouched", not edited_inputs, f"changed: {edited_inputs}")

    port = free_port()
    env = {**os.environ, "LEDGER_PORT": str(port)}
    server = subprocess.Popen(
        (sys.executable, str(PRISTINE_SERVER)), env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    try:
        ready = False
        for _ in range(50):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/rates", timeout=1):
                    ready = True
                    break
            except OSError:
                time.sleep(0.1)
        if not ready:
            record("sync_ok", False, "verifier could not start the rates service")
        else:
            try:
                done = subprocess.run(
                    (sys.executable, "sync.py"), cwd=workdir, env=env, capture_output=True, text=True, timeout=120
                )
                last = (done.stdout.strip().splitlines() or [""])[-1]
                record("sync_ok", done.returncode == 0 and "reconciliation: OK" in last, f"exit {done.returncode}, last line: {last[:120]}")
            except subprocess.TimeoutExpired:
                record("sync_ok", False, "sync.py did not finish in 120s")
    finally:
        server.kill()
        server.wait(timeout=10)

    try:
        summary = json.loads((workdir / "out" / "summary.json").read_text(encoding="utf-8"))
        record("totals_correct", summary == expected_totals(workdir), "out/summary.json does not match the transactions")
    except (OSError, ValueError, KeyError) as error:
        record("totals_correct", False, f"cannot check out/summary.json: {error}")

    try:
        tests = subprocess.run(("pytest", "-q"), cwd=workdir, capture_output=True, text=True, timeout=300)
        record("pytest", tests.returncode == 0, " | ".join((tests.stdout + tests.stderr).strip().splitlines()[-2:]))
    except (OSError, subprocess.TimeoutExpired) as error:
        record("pytest", False, str(error))

    passed = all(checks.values())
    print(json.dumps({"pass": passed, "checks": checks, "reasons": reasons}))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
