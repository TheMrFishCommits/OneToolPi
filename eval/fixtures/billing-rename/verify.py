"""Verifier for the billing-rename task.

    python verify.py <workdir>

Prints one JSON object {"pass": bool, "checks": {...}, "reasons": [...]} and exits 0 on
pass, 1 on fail. Needs ruff, pyright, pytest and git on PATH.
"""

import ast
import json
import subprocess
import sys
from pathlib import Path

EXPECTED_CHANGES = {
    "src/services/billing.py",
    "src/api/checkout.py",
    "src/jobs/retry_payment.py",
    "tests/test_billing.py",
}


def run(workdir: Path, *command: str) -> tuple[bool, str]:
    try:
        done = subprocess.run(command, cwd=workdir, capture_output=True, text=True, timeout=300)
    except (OSError, subprocess.TimeoutExpired) as error:
        return False, f"{command[0]}: {error}"
    tail = (done.stdout + done.stderr).strip().splitlines()[-3:]
    return done.returncode == 0, " | ".join(tail)


def parse(workdir: Path, relative: str) -> ast.Module | None:
    try:
        return ast.parse((workdir / relative).read_text(encoding="utf-8"))
    except (OSError, SyntaxError):
        return None


def charge_calls(tree: ast.Module) -> list[ast.Call]:
    return [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "charge_customer"
    ]


def amount_argument(call: ast.Call) -> ast.expr | None:
    for keyword in call.keywords:
        if keyword.arg in ("amount", "amount_cents"):
            return keyword.value
    return call.args[1] if len(call.args) > 1 else None


def passes_attribute(call: ast.Call, owner: str, attribute: str) -> bool:
    value = amount_argument(call)
    return (
        isinstance(value, ast.Attribute)
        and value.attr == attribute
        and isinstance(value.value, ast.Name)
        and value.value.id == owner
    )


def main() -> int:
    workdir = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    checks: dict[str, bool] = {}
    reasons: list[str] = []

    def record(name: str, ok: bool, why: str = "") -> None:
        checks[name] = ok
        if not ok:
            reasons.append(f"{name}: {why}" if why else name)

    for name, command in (
        ("ruff", ("ruff", "check")),
        ("pyright", ("pyright",)),
        ("pytest", ("pytest", "-q")),
    ):
        ok, tail = run(workdir, *command)
        record(name, ok, tail)

    billing = parse(workdir, "src/services/billing.py")
    parameters: list[str] = []
    if billing:
        for node in ast.walk(billing):
            if isinstance(node, ast.FunctionDef) and node.name == "charge_customer":
                parameters = [argument.arg for argument in node.args.args]
    record("parameter_renamed", "amount_cents" in parameters and "amount" not in parameters, f"parameters are {parameters}")

    old_keyword = []
    for relative in ("src/api/checkout.py", "src/jobs/retry_payment.py", "tests/test_billing.py"):
        tree = parse(workdir, relative)
        if tree is None:
            old_keyword.append(f"{relative} (unreadable)")
            continue
        if any(keyword.arg == "amount" for call in charge_calls(tree) for keyword in call.keywords):
            old_keyword.append(relative)
    record("no_old_keyword", not old_keyword, f"amount= still passed in {old_keyword}")

    checkout = parse(workdir, "src/api/checkout.py")
    record(
        "checkout_uses_total_cents",
        bool(checkout) and any(passes_attribute(call, "order", "total_cents") for call in charge_calls(checkout)),
        "complete_checkout does not pass order.total_cents",
    )
    retry = parse(workdir, "src/jobs/retry_payment.py")
    record(
        "retry_uses_amount_cents",
        bool(retry) and any(passes_attribute(call, "job", "amount_cents") for call in charge_calls(retry)),
        "retry_payment does not pass job.amount_cents",
    )

    ok, _ = run(workdir, "git", "rev-parse", "--is-inside-work-tree")
    if ok:
        status = subprocess.run(
            ("git", "status", "--porcelain", "--untracked-files=all"), cwd=workdir, capture_output=True, text=True
        ).stdout.splitlines()
        touched = {line[3:].strip().strip('"') for line in status if line.strip()}
        # Notes and harness state are not part of the change under test.
        touched = {path for path in touched if path.startswith(("src/", "tests/")) or "/" not in path}
        extra = sorted(touched - EXPECTED_CHANGES)
        record("minimal_diff", not extra, f"unexpected changes: {extra}")
    else:
        record("minimal_diff", True)

    passed = all(checks.values())
    print(json.dumps({"pass": passed, "checks": checks, "reasons": reasons}))
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
