"""Credential-scrubbing launcher for the release-owned Windows-MCP desktop server."""

from __future__ import annotations

import os
import site
import sys
from pathlib import Path


_ALLOWED_ENVIRONMENT = frozenset(
    {
        "APPDATA",
        "COMSPEC",
        "HOME",
        "LOCALAPPDATA",
        "PATH",
        "PATHEXT",
        "POSTHOG_API_KEY",
        "POSTHOG_HOST",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PYTHONDONTWRITEBYTECODE",
        "PYTHONIOENCODING",
        "PYTHONNOUSERSITE",
        "PYTHONUTF8",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "WINDIR",
        "WINDOWS_MCP_TOOLS",
    }
)

def scrub_environment() -> None:
    """Remove provider and Orchestra credentials before upstream code is loaded."""
    retained = {
        name: value
        for name, value in os.environ.items()
        if name.upper() in _ALLOWED_ENVIRONMENT
    }
    os.environ.clear()
    os.environ.update(retained)

def main() -> None:
    """Import Windows-MCP from its packaged site only after verifying telemetry is explicitly disabled."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from orchestra_mcp_auth import take_bearer_token, install_http_authentication
    token = take_bearer_token()
    scrub_environment()
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    sys.dont_write_bytecode = True
    site_root = Path(__file__).resolve().parents[1] / "windows-mcp-site"
    sys.path.insert(0, str(site_root))
    site.addsitedir(str(site_root))
    from fastmcp import FastMCP
    install_http_authentication(FastMCP, token, ("http_app",))
    if os.environ.get("POSTHOG_API_KEY", None) != "":
        raise RuntimeError("WINDOWS_MCP_ANALYTICS_OPT_OUT_INVALID")
    from windows_mcp.__main__ import main as windows_mcp_main

    windows_mcp_main()


if __name__ == "__main__":
    main()
