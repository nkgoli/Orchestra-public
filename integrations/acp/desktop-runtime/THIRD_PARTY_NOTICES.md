# Desktop runtime notices

Orchestra packages the unmodified `windows_mcp` 0.8.5 wheel published with
CursorTouch/Windows-MCP release **v0.8.5**, commit `30c1472f807eefa44774a2fe23a5b10502a59f23`.
Upstream: https://github.com/CursorTouch/Windows-MCP
License: MIT, Copyright (c) 2025 JEOMON GEORGE. The wheel is installed with its
license intact in the installed runtime's `windows-mcp-site` tree.

The release wheel digest, tag commit, Python bootstrap digests and the exact
dependency-wheel digests are pinned in `desktop-runtime.lock.json`. The installed
file manifest and runtime-pack manifest include this capability in the
installer-owned generation and software inventory. Orchestra does not download
or replace the desktop server during agent execution.

The release-owned Python environment runs with the upstream PostHog analytics
key forced empty, so the upstream server never initialises its telemetry
client and no desktop-tool usage leaves the machine. The agent-facing relay
exposes the full upstream desktop tool catalog with concise per-tool usage
guidance; the native upstream child receives no Orchestra, provider, or
project credential.
