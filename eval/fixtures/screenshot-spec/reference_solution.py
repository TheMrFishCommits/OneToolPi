"""A known-good solution, used to self-test the verifier.

    python reference_solution.py <workdir>
"""

import sys
from pathlib import Path

EDITS = {
    "shipping.py": [
        ("[(1, 2.50), (5, 5.00), (20, 12.00)]", "[(2, 3.90), (10, 7.40), (30, 14.80)]"),
        ("OVER_LIMIT_PRICE = 25.00", "OVER_LIMIT_PRICE = 29.00"),
    ],
    "tests/test_shipping.py": [
        ("shipping_cost(0.5) == 2.50", "shipping_cost(0.5) == 3.90"),
        ("shipping_cost(5) == 5.00", "shipping_cost(10) == 7.40"),
        ("shipping_cost(40) == 25.00", "shipping_cost(40) == 29.00"),
    ],
}


def main() -> int:
    workdir = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    for relative, replacements in EDITS.items():
        path = workdir / relative
        text = path.read_text(encoding="utf-8")
        for old, new in replacements:
            if text.count(old) != 1:
                print(f"{relative}: expected exactly one {old!r}", file=sys.stderr)
                return 1
            text = text.replace(old, new)
        path.write_text(text, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
