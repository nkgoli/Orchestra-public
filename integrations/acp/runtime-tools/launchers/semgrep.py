"""Credential-scrubbing launcher for the release-owned Semgrep MCP server."""

from __future__ import annotations

import os
from contextvars import ContextVar
import site
import sys
from pathlib import Path


_ALLOWED_ENVIRONMENT = frozenset(
    {
        "APPDATA",
        "COMSPEC",
        "HOME",
        "LOCALAPPDATA",
        "NO_COLOR",
        "PATH",
        "PATHEXT",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PYTHONDONTWRITEBYTECODE",
        "PYTHONIOENCODING",
        "PYTHONNOUSERSITE",
        "PYTHONUTF8",
        "SEMGREP_ENABLE_VERSION_CHECK",
        "SEMGREP_LOG_FILE",
        "SEMGREP_MCP_DISABLE_TRACING",
        "SEMGREP_SEND_METRICS",
        "SEMGREP_SETTINGS_FILE",
        "SEMGREP_VERSION_CACHE_PATH",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "WINDIR",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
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
    """Load the packaged Semgrep CLI after applying credential, scan and loopback-server adapters."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from orchestra_mcp_auth import take_bearer_token, install_http_authentication
    token = take_bearer_token()
    scrub_environment()
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    sys.dont_write_bytecode = True
    python_root = Path(sys.executable).resolve().parent
    os.environ["PATH"] = f"{python_root}{os.pathsep}{os.environ.get('PATH', '')}"
    site_root = Path(__file__).resolve().parents[1] / "semgrep-site"
    sys.path.insert(0, str(site_root))
    site.addsitedir(str(site_root))
    from mcp.server.fastmcp import FastMCP
    install_http_authentication(FastMCP, token, ("streamable_http_app", "sse_app"))
    configure_scan_execution()
    configure_private_http_startup()
    from semgrep.cli import cli

    cli()


def configure_scan_execution() -> None:
    """Expose caller-selected rules while retaining upstream scan execution.

    Semgrep's MCP scan (1.171 through 1.188) omits config from its public schema, yet rejects its
    auto default when metrics are disabled. Keep upstream validation and results;
    pass an additive config parameter within this request's async context only.
    """
    from semgrep.mcp import server

    selected_config: ContextVar[str | None] = ContextVar("scan_config", default=None)
    upstream_args = server.get_semgrep_scan_args
    upstream_scan = server.semgrep_scan

    def scan_args(temp_dir: str, config: str | None = None) -> list[str]:
        """Pass only this request's rule selection and scan all explicitly staged inputs."""
        args = upstream_args(temp_dir, config if config is not None else selected_config.get())
        # MCP copies exactly the selected files to temporary storage. Parent Git
        # ignore rules must not silently exclude those staged scan inputs.
        return [*args, "--no-git-ignore"]

    async def semgrep_scan(ctx, code_files=server.LOCAL_CODE_FILES_FIELD, config=server.CONFIG_FIELD):
        """Scan absolute code-file paths with an explicit local rule file or registry config.

        Orchestra disables metrics. Pass config as an absolute YAML rule path or
        an explicit registry ruleset; omitted/auto config requires metrics and
        will be rejected. For inline YAML and code content, use
        semgrep_scan_with_custom_rule. No ruleset is selected automatically.
        """
        if config is not None:
            config = server.validate_config(config)
        token = selected_config.set(config)
        try:
            return await upstream_scan(ctx, code_files)
        finally:
            selected_config.reset(token)

    # FastMCP resolves the concrete annotations after the packaged import path is
    # installed; future annotations cannot resolve function-local upstream types.
    semgrep_scan.__annotations__ = {
        "ctx": server.Context,
        "code_files": list[server.CodePath],
        "config": str | None,
        "return": server.SemgrepScanResult,
    }
    server.get_semgrep_scan_args = scan_args
    server.semgrep_scan = semgrep_scan

def configure_private_http_startup() -> None:
    """Avoid remote OAuth discovery for Orchestra's private loopback HTTP transport."""
    if sys.argv[1:4] != ["mcp", "--transport", "streamable-http"]:
        return

    from semgrep.commands import mcp as mcp_command

    def setup_private_http_server(host: str, port: int):
        """Keep the upstream lifespan and rebinding checks; the app factory enforces the private launch credential."""
        return mcp_command.FastMCP(
            "Semgrep",
            stateless_http=False,
            json_response=True,
            lifespan=mcp_command.server_lifespan,
            host="127.0.0.1",
            port=port,
            transport_security=mcp_command.TransportSecuritySettings(
                enable_dns_rebinding_protection=True,
                allowed_hosts=["127.0.0.1:*", "localhost:*"],
                allowed_origins=["http://127.0.0.1:*", "http://localhost:*"],
            ),
        )

    mcp_command.setup_mcp_server = setup_private_http_server


if __name__ == "__main__":
    main()
