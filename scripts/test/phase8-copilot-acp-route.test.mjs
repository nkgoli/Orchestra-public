// Verifies GitHub Copilot ACP traffic uses the admitted provider route and preserves account-specific failures.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  copilotAdapterArguments,
  copilotMcpConfiguration,
} from "../../integrations/acp/runtime-host/copilot-adapter.js";

test("P8-121/FR-RUNTIME-002/006: Copilot ACP startup fixes model and effort", () => {
  assert.deepEqual(
    copilotAdapterArguments({
      ORCHESTRA_ACP_MODEL: "gpt-5.4",
      ORCHESTRA_ACP_REASONING_EFFORT: "xhigh",
    }, "C:\\runtime\\copilot-mcp.json"),
    [
      "--acp",
      "--stdio",
      "--no-auto-update",
      "--no-ask-user",
      "--no-color",
      "--allow-tool=orchestra",
      "--additional-mcp-config=@C:\\runtime\\copilot-mcp.json",
      "--model=gpt-5.4",
      "--reasoning-effort=xhigh",
    ],
  );
});

test("ADR-410/FR-TOOL-004: Copilot keeps its own servers and switches off each blocked one, never Orchestra's", () => {
  const ownServers = copilotAdapterArguments({}, "C:\\runtime\\copilot-mcp.json");
  assert.equal(ownServers.includes("--disable-builtin-mcps"), false, "Copilot's built-in servers stay on");
  assert.equal(ownServers.some((argument) => argument.startsWith("--disable-mcp-server")), false);
  const blocked = copilotAdapterArguments({
    ORCHESTRA_ACP_BLOCKED_MCP_SERVERS: JSON.stringify(["github-mcp-server", "orchestra", "mcp_bundled_playwright", "personal-notes",
      "personal-notes", "not a server name", 7]),
  }, "C:\\runtime\\copilot-mcp.json", ["mcp_bundled_playwright"]);
  assert.deepEqual(blocked.filter((argument) => argument.startsWith("--disable-mcp-server")),
    ["--disable-mcp-server=github-mcp-server", "--disable-mcp-server=personal-notes"],
    "one switch per blocked server of the person's own; Orchestra's catalog is never switched off");
  assert.deepEqual(blocked.filter((argument) => argument.startsWith("--allow-tool")),
    ["--allow-tool=mcp_bundled_playwright", "--allow-tool=orchestra"]);
  assert.ok(blocked.indexOf("--disable-mcp-server=personal-notes") < blocked.indexOf("--additional-mcp-config=@C:\\runtime\\copilot-mcp.json"));
  assert.deepEqual(copilotAdapterArguments({ ORCHESTRA_ACP_BLOCKED_MCP_SERVERS: "{not json" }, undefined)
    .filter((argument) => argument.startsWith("--disable-mcp-server")), [], "an unreadable list blocks nothing");
});

test("FR-RUNTIME-005/009: Copilot uses authenticated HTTP descriptors without external keys", () => {
  const orchestra = { name: "orchestra", type: "http", url: "http://127.0.0.1:8000/orchestra", headers: [{ name: "Authorization", value: "Bearer scoped-runtime-token" }] };
  const external = { name: "mcp_one", type: "http", url: "http://127.0.0.1:8001/agent/v1/mcp/one", headers: [{ name: "Authorization", value: "Bearer scoped-agent-token" }] };
  const config = copilotMcpConfiguration(orchestra, [external]);
  assert.equal(config.mcpServers.orchestra.type, "http");
  assert.equal(config.mcpServers.mcp_one.url, external.url);
  assert.equal(config.mcpServers.mcp_one.headers.Authorization, "Bearer scoped-agent-token");
  assert.deepEqual(config.mcpServers.mcp_one.tools, ["*"]);
  assert.equal(config.mcpServers.mcp_one.command, undefined);
  assert.throws(() => copilotMcpConfiguration({ name: "bad", command: "node", args: [] }), /MCP_HTTP_REQUIRED/);
});

test("P10ACPREVIEW-01/ADR-254: Copilot is pointed at its MCP file only when the host wrote it", () => {
  assert.equal(copilotAdapterArguments({}, undefined).some((argument) => argument.startsWith("--additional-mcp-config")), false,
    "without MCP, Copilot starts without Orchestra's tools rather than on a missing or stale file");
  const host = readFileSync(new URL("../../integrations/acp/runtime-host/index.js", import.meta.url), "utf8").replace(/\r\n/gu, "\n");
  assert.match(host, /const copilotMcpConfigPath = agent === "copilot" && httpMcp !== undefined \? copilotMcpConfigFile : undefined;\nif \(agent === "copilot"\) await rm\(copilotMcpConfigFile, \{ force: true \}\);/u,
    "the host removes an earlier host's file and names the file only when it writes one");
});
