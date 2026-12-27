/** Contracts for listing the agents' own MCP servers: isolated settings folders, names only, local session only. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LocalOwnMcpServers } from "../../../../dist/infrastructure/index.js";
import { buildHttpServer, registerOwnMcpServerRoutes } from "../../../../dist/transport/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Run a case against a temporary home folder holding exactly the supplied files. */
async function withHome(files, run) {
  const home = await mkdtemp(join(tmpdir(), "orchestra-own-mcp-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(home, name)), { recursive: true });
      await writeFile(join(home, name), text);
    }
    await run(home);
  } finally { await rm(home, { recursive: true, force: true }); }
}

/** Check each settings format, disabled and broken entries, moved folders, and that only names leave the service. */
export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-002/NFR-SEC-001: each agent's own MCP servers are listed by name only", async () => {
    await withHome({
      ".claude.json": JSON.stringify({ mcpServers: { github: { command: "private-command", env: { KEY: "private-secret" } } },
        projects: { "/private-project": { mcpServers: { "project-only": { command: "x" } } } } }),
      ".codex/config.toml": [
        'model = "gpt"', 'notes = """', "[mcp_servers.inside_text]", '"""',
        "[mcp_servers.docs] # comment", 'url = "https://private.example"', "",
        '[mcp_servers."with space"]', 'command = "x"', '[mcp_servers."with space".env]', "enabled = false",
        "[mcp_servers.off]", "enabled = false", "[tools]", "enabled = false", "# [mcp_servers.commented]",
      ].join("\r\n"),
      ".copilot/mcp-config.json": JSON.stringify({ mcpServers: { azure: { type: "http", url: "https://private.example" } } }),
      ".config/opencode/opencode.json": JSON.stringify({ mcp: { legacy: { type: "local", command: ["x"] }, replaced: { type: "local", command: ["x"] }, timeout: 5 } }),
      ".config/opencode/opencode.jsonc": '{ // note\n "mcp": { "servers": { "a//b": { "type": "remote", "url": "https://private.example/,}" }, "replaced": { "enabled": false }, }, /* end */ }, }',
    }, async (home) => {
      const inventory = await new LocalOwnMcpServers({ USERPROFILE: home }).list();
      assert.deepEqual(inventory, { unreadable: [], servers: [
        { agent: "claude-code-cli", name: "github" },
        { agent: "codex-cli", name: "docs" }, { agent: "codex-cli", name: "with space" },
        { agent: "github-copilot-cli", name: "azure" },
        { agent: "opencode", name: "legacy" }, { agent: "opencode", name: "a//b" },
      ] });
      assert.doesNotMatch(JSON.stringify(inventory), /private/u);
    });
  });

  await assertContractCase("FR-RUNTIME-002: missing settings mean no servers and a broken file is reported without hiding others", async () => {
    await withHome({}, async (home) => {
      assert.deepEqual(await new LocalOwnMcpServers({ HOME: home }).list(), { servers: [], unreadable: [] });
      assert.deepEqual(await new LocalOwnMcpServers({}).list(), { servers: [], unreadable: [] });
    });
    await withHome({ ".claude.json": "{ broken private-text", "moved/config.toml": "[mcp_servers.docs]" }, async (home) => {
      const inventory = await new LocalOwnMcpServers({ HOME: home, CODEX_HOME: join(home, "moved") }).list();
      assert.deepEqual(inventory, { servers: [{ agent: "codex-cli", name: "docs" }], unreadable: ["claude-code-cli"] });
    });
  });

  await assertContractCase("NFR-SEC-001: only the desktop's local session reads the agents' own MCP servers", async () => {
    let reads = 0;
    const server = await buildHttpServer({
      authenticator: {
        /** Treat the session header as the desktop and a bearer token as another signed-in client. */
        async authenticate(request) {
          const subject = (method) => ({ status: "authenticated", subject: { tenantId: "local", subjectId: "local-user", method } });
          return request.localSessionHeader === "session" ? subject("localSession")
            : request.authorizationHeader === "Bearer remote" ? subject("oidc") : { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:1" },
      correlationIds: { nextId: () => "correlation:1" },
      registerRoutes(instance) {
        registerOwnMcpServerRoutes(instance, { async list() { reads += 1; return { servers: [{ agent: "codex-cli", name: "docs" }], unreadable: [] }; } });
      },
    });
    try {
      const get = (headers) => server.inject({ method: "GET", url: "/runtime/own-mcp-servers", headers });
      assert.equal((await get({})).statusCode, 401);
      const remote = await get({ authorization: "Bearer remote" });
      assert.deepEqual([remote.statusCode, remote.json().code], [403, "OWN_MCP_SERVERS_AUTHORITY_REQUIRED"]);
      assert.equal(reads, 0);
      const local = await get({ "x-orchestra-session": "session" });
      assert.deepEqual([local.statusCode, local.json()], [200, { servers: [{ agent: "codex-cli", name: "docs" }], unreadable: [] }]);
    } finally { await server.close(); }
  });
}
