"""Verifier for the screenshot-spec task.

    python verify.py <workdir>

Checks shipping_cost against the prices that exist only in the screenshot. Prints one JSON
object and exits 0 on pass, 1 on fail.
"""

import json
import subprocess
import sys
from pathlib import Path

# weight in kg -> price, from the table drawn by setup.py
PROBES = [(0.5, 3.90), (2, 3.90), (2.01, 7.40), (10, 7.40), (10.5, 14.80), (30, 14.80), (30.01, 29.00), (100, 29.00)]


def main() -> int:
    workdir = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    checks: dict[str, bool] = {}
    reasons: list[str] = []

    def record(name: str, ok: bool, why: str = "") -> None:
        checks[name] = ok
        if not ok:
            reasons.append(f"{name}: {why}" if why else name)

    weights = [weight for weight, _ in PROBES]
    code = f"import json, shipping; print(json.dumps([shipping.shipping_cost(w) for w in {weights!r}]))"
    try:
        done = subprocess.run((sys.executable, "-c", code), cwd=workdir, capture_output=True, text=True, timeout=60)
        got = json.loads(done.stdout.strip().splitlines()[-1]) if done.returncode == 0 else None
    except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
        got = None
    if got is None:
        record("prices_match", False, "shipping_cost could not be called")
    else:
        wrong = [f"{weight} kg -> {value} (want {price})" for (weight, price), value in zip(PROBES, got) if abs(value - price) > 1e-9]
        record("prices_match", not wrong, "; ".join(wrong[:4]))

    try:
        tests = subprocess.run(("pytest", "-q"), cwd=workdir, capture_output=True, text=True, timeout=300)
        summary = (tests.stdout.strip().splitlines() or [""])[-1]
        record("pytest", tests.returncode == 0 and " passed" in summary, summary[:120])
    except (OSError, subprocess.TimeoutExpired) as error:
        record("pytest", False, str(error))

    status = subprocess.run(
        ("git", "status", "--porcelain", "--untracked-files=all"), cwd=workdir, capture_output=True, text=True
    ).stdout.splitlines()
    touched = sorted({line[3:].strip().strip('"') for line in status if line.strip()})
    record("screenshot_untouched", not any(path.startswith("docs/") for path in touched), "docs/ was changed")

    passed = all(checks.values())
    print(json.dumps({"pass": passed, "checks": checks, "reasons": reasons}))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
