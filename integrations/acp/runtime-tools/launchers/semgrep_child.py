"""Relocatable entrypoint used when Semgrep MCP invokes the Semgrep CLI."""

from __future__ import annotations

import os
import site
import sys
from pathlib import Path

def main() -> None:
    """Resolve packages beside embedded Python, then invoke the original Semgrep scan frontend."""
    sys.dont_write_bytecode = True
    python_root = Path(sys.executable).resolve().parent
    site_root = python_root.parent / "semgrep-site"
    os.environ["PATH"] = f"{python_root}{os.pathsep}{os.environ.get('PATH', '')}"
    sys.path.insert(0, str(site_root))
    site.addsitedir(str(site_root))
    from semgrep.console_scripts.entrypoint import main as semgrep_main

    semgrep_main()
