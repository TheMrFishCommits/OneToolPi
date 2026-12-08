"""A known-good solution, used to self-test the verifier.

    python reference_solution.py <workdir>
"""

import sys
from pathlib import Path


def main() -> int:
    path = Path(sys.argv[1] if len(sys.argv) > 1 else ".") / "sync.py"
    text = path.read_text(encoding="utf-8")
    old = "def normalise_currency(code: str) -> str:\n    return code\n"
    new = "def normalise_currency(code: str) -> str:\n    return code.strip().upper()\n"
    if text.count(old) != 1:
        print("sync.py does not look like the seed", file=sys.stderr)
        return 1
    path.write_text(text.replace(old, new), encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
