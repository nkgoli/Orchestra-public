"""Create a relative-interpreter Windows console launcher using pinned pip distlib."""

from __future__ import annotations

import sys
from pathlib import Path

from pip._vendor.distlib.scripts import ScriptMaker

def main() -> None:
    """Generate semgrep.exe with a relative Python interpreter so installation paths remain relocatable."""
    if len(sys.argv) != 2:
        raise SystemExit("usage: create-python-console-launcher.py OUTPUT_DIRECTORY")
    output = Path(sys.argv[1]).resolve()
    maker = ScriptMaker(None, str(output))
    maker.executable = "python.exe"
    maker.variants = {""}
    generated = maker.make("semgrep = orchestra_semgrep_entry:main")
    if not any(Path(candidate).name.lower() == "semgrep.exe" for candidate in generated):
        raise RuntimeError("relocatable semgrep.exe was not generated")


if __name__ == "__main__":
    main()
