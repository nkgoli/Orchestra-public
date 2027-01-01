/** Exercise bundled Settings, snapshot retention and authenticated HTTP routing with deterministic ports; process launch is covered by the opt-in live suite. */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { FakeEventStore, FakeMcpConnections, FakeManagedMcp, FakeBundledMcpInventory } from "../../../../../testkit/src/index.mjs";
import { McpConnectionService } from "../../../../dist/application/mcp-connection-service.js";
import { McpProjectBindings } from "../../../../dist/composition/sidecar/mcp-project-bindings.js";
import { buildHttpServer } from "../../../../dist/transport/server.js";
import { registerMcpAgentRoutes } from "../../../../dist/transport/mcp-agent-routes.js";
import { adjustableLimits, mcpError } from "../../../../dist/domain/index.js";
import { BundledMcpInventoryStore } from "../../../../dist/infrastructure/runtime/bundled-mcp-inventory-store.js";
import { ManagedMcpSupervisor } from "../../../../dist/infrastructure/runtime/managed-mcp-supervisor.js";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledMcpSettings } from "@orchestra/schemas/wire/mcp";
import { startRuntimeMcp } from "../../../../../integrations/acp/runtime-host/runtime-http-mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HttpMcpGateway } from "../../../../dist/infrastructure/runtime/http-mcp-gateway.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Prove default/disabled settings, command replay, authority before launch and shared registry capacity. */
export async function verifyContract() {
  await assertContractCase("FR-TOOL-001: bundled inventories expire on runtime replacement", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-tool-inventory-"));
    try {
      const first = new BundledMcpInventoryStore(root, "v1");
      const id = "bundled:serena";
      const toolsList = { tools: [{ name: "find_symbol", inputSchema: { type: "object" } }] };
      await first.write(id, { discovery: { capabilities: { tools: true } }, toolsList });
      assert.deepEqual((await first.read(id)).toolsList, toolsList);
      assert.equal(await new BundledMcpInventoryStore(root, "v2").read(id), undefined);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  let sequence = 0;
  const connections = new FakeMcpConnections();
  const service = new McpConnectionService({
    bundledServers: bundledMcpSettings(),
    connections,
    events: new FakeEventStore(),
    ids: { nextId: () => `id:${++sequence}` },
    clock: { now: () => "2026-09-19T00:00:00.000Z" },
  });
  const authority = { tenantId: "tenant:one", subjectId: "human:one", correlationId: "correlation:one" };
  const initial = await service.load(authority);
  assert.equal(initial.bundledServers.length, 10);
  assert.ok(initial.bundledServers.every(server => server.enabled), "all bundled servers start enabled");
  assert.equal(connections.calls.length, 0, "Settings does not start or discover bundled servers");
  const project = new McpProjectBindings(service, authority);
  await project.start("project:one");
  const change = {
    id: "bundled:windows-mcp",
    action: "disable",
    expectedVersion: 0,
    idempotencyKey: "disable",
    idempotencyFingerprint: "disable",
  };
  const disabled = await service.change(change, authority);
  assert.equal(disabled.bundledServers[0].enabled, false);
  assert.equal((await service.change(change, authority)).version, 1, "replay is idempotent");
  assert.equal(
    (await project.get("project:one")).bundledServers[0].enabled,
    true,
    "running snapshot is retained",
  );
  project.forget("project:one");
  await project.start("project:one");
  assert.equal((await project.get("project:one")).bundledServers[0].enabled, false);
  await assert.rejects(
    service.change(
      {
        ...change,
        action: "delete",
        expectedVersion: 1,
        idempotencyKey: "delete",
        idempotencyFingerprint: "delete",
      },
      authority,
    ),
    /MCP_BUNDLED_DISABLE_REQUIRED/,
  );
  const saved = await service.save(
    {
      expectedVersion: 1,
      idempotencyKey: "save",
      idempotencyFingerprint: "save",
      url: "http://127.0.0.1:9000/mcp",
      enabled: true,
    },
    authority,
  );
  assert.equal(saved.bundledServers[0].enabled, false, "adding an endpoint preserves bundled switches");
  const externalDisabled = await service.change(
    {
      expectedVersion: 2,
      id: saved.connections[0].id,
      action: "disable",
      idempotencyKey: "external-disable",
      idempotencyFingerprint: "external-disable",
    },
    authority,
  );
  assert.equal(
    externalDisabled.bundledServers[0].enabled,
    false,
    "changing an endpoint preserves disabled bundled servers",
  );
  const externalDeleted = await service.change(
    {
      expectedVersion: 3,
      id: saved.connections[0].id,
      action: "delete",
      idempotencyKey: "external-delete",
      idempotencyFingerprint: "external-delete",
    },
    authority,
  );
  assert.equal(
    externalDeleted.bundledServers[0].enabled,
    false,
    "deleting an endpoint preserves disabled bundled servers",
  );
  assert.throws(
    () => bundledMcpSettings([{ id: "arbitrary-command", enabled: true }]),
    /MCP_CONFIGURATION_INVALID/,
  );
  // ADR-475: switches saved before a release added a server use its release default, in release order; the others keep their choice.
  assert.deepEqual(
    bundledMcpSettings([{ id: "bundled:playwright", enabled: false }, { id: "bundled:serena", enabled: true }]).map(({ id, enabled }) => [id, enabled]),
    [["bundled:windows-mcp", true], ["bundled:serena", true], ["bundled:semgrep", true], ["bundled:playwright", false], ["bundled:chrome-devtools", true], ["bundled:video-creation", true], ["bundled:3d-creation", true], ["bundled:art-creation", true], ["bundled:audio-creation", true], ["bundled:studio-creation", true]],
  );
  assert.throws(
    () => bundledMcpSettings([{ id: "bundled:serena", enabled: true }, { id: "bundled:serena", enabled: false }]),
    /MCP_CONFIGURATION_INVALID/,
  );
  const upgradeEvents = new FakeEventStore();
  const releaseOptions = { connections, events: upgradeEvents, ids: { nextId: () => `upgrade:${++sequence}` }, clock: { now: () => "2026-12-07T00:00:00.000Z" } };
  const olderRelease = new McpConnectionService({ ...releaseOptions,
    bundledServers: bundledMcpSettings().filter(({ id }) => id !== "bundled:chrome-devtools" && id !== "bundled:video-creation" && id !== "bundled:3d-creation" && id !== "bundled:art-creation" && id !== "bundled:audio-creation" && id !== "bundled:studio-creation") });
  await olderRelease.change({ id: "bundled:playwright", action: "disable", expectedVersion: 0, idempotencyKey: "older", idempotencyFingerprint: "older" }, authority);
  const upgraded = await new McpConnectionService({ ...releaseOptions, bundledServers: bundledMcpSettings() }).load(authority);
  assert.deepEqual([upgraded.version, upgraded.bundledServers.map(({ id, enabled }) => [id, enabled])],
    [1, [["bundled:windows-mcp", true], ["bundled:serena", true], ["bundled:semgrep", true], ["bundled:playwright", false], ["bundled:chrome-devtools", true], ["bundled:video-creation", true], ["bundled:3d-creation", true], ["bundled:art-creation", true], ["bundled:audio-creation", true], ["bundled:studio-creation", true]]]);

  await assertContractCase("FR-TOOL-001: upgrades enable new creative servers and preserve a saved opt-out", async () => {
    const options = { ...releaseOptions, events: new FakeEventStore() };
    const previous = new McpConnectionService({ ...options,
      bundledServers: bundledMcpSettings().filter(({ id }) => !id.endsWith("-creation") || id === "bundled:video-creation") });
    const saved = await previous.change({ id: "bundled:video-creation", action: "disable", expectedVersion: 0,
      idempotencyKey: "video-off", idempotencyFingerprint: "video-off" }, authority);
    const current = new McpConnectionService({ ...options, bundledServers: bundledMcpSettings() });
    const restored = await current.load(authority);
    assert.equal(restored.version, saved.version);
    assert.deepEqual(restored.bundledServers, bundledMcpSettings(saved.bundledServers));
    assert.equal(restored.bundledServers.length, 10);
    assert.deepEqual(restored.bundledServers.filter(server => !server.enabled).map(server => server.id), ["bundled:video-creation"]);
  });

  // ADR-481: Playwright's browsers run hidden unless the human shows them; only browser servers carry the switch.
  await assertContractCase("FR-TOOL-001, NFR-PRV-001: the bundled browser's window switch is hidden by default and saved like the others", async () => {
    assert.deepEqual(bundledMcpSettings().filter((entry) => "showWindow" in entry).map(({ id, showWindow }) => [id, showWindow]),
      [["bundled:playwright", false]], "only Playwright opens windows, hidden by default");
    assert.equal(bundledMcpSettings([{ id: "bundled:playwright", enabled: true, showWindow: true }])
      .find(({ id }) => id === "bundled:playwright").showWindow, true);
    assert.equal(upgraded.bundledServers.find(({ id }) => id === "bundled:playwright").showWindow, false,
      "switches saved before the window switch existed load hidden");
    for (const invalid of [[{ id: "bundled:serena", enabled: true, showWindow: true }], [{ id: "bundled:playwright", enabled: true, showWindow: "yes" }]])
      assert.throws(() => bundledMcpSettings(invalid), /MCP_CONFIGURATION_INVALID/);
    const windowEvents = new FakeEventStore();
    const settings = new McpConnectionService({ ...releaseOptions, events: windowEvents, bundledServers: bundledMcpSettings() });
    const command = (id, action, expectedVersion, key) => ({ id, action, expectedVersion, idempotencyKey: key, idempotencyFingerprint: key });
    const shown = await settings.change(command("bundled:playwright", "showWindow", 0, "show"), authority);
    assert.deepEqual(shown.bundledServers.find(({ id }) => id === "bundled:playwright"),
      { id: "bundled:playwright", name: "Playwright", enabled: true, showWindow: true });
    assert.equal((await settings.change(command("bundled:playwright", "showWindow", 0, "show"), authority)).version, 1, "replay is idempotent");
    const disabled = await settings.change(command("bundled:playwright", "disable", 1, "off"), authority);
    assert.deepEqual(disabled.bundledServers.find(({ id }) => id === "bundled:playwright"),
      { id: "bundled:playwright", name: "Playwright", enabled: false, showWindow: true }, "switching the server off keeps its window choice");
    const hidden = await settings.change(command("bundled:playwright", "hideWindow", 2, "hide"), authority);
    assert.equal(hidden.bundledServers.find(({ id }) => id === "bundled:playwright").showWindow, false);
    await assert.rejects(settings.change(command("bundled:chrome-devtools", "showWindow", 3, "devtools"), authority),
      /MCP_BUNDLED_WINDOW_UNSUPPORTED/, "Chrome DevTools always runs headless");
    await assert.rejects(settings.change(command("missing", "showWindow", 3, "missing"), authority), /MCP_CONNECTION_NOT_FOUND/);
    assert.equal((await settings.load(authority)).version, 3, "a refused switch records nothing");
    assert.equal(hidden.bundledServers.filter((entry) => "showWindow" in entry).length, 1);
  });

  const external = saved.connections[0];
  const managed = new FakeManagedMcp(external);
  let permit = true;
  let configuration = {
    ...saved,
    bundledServers: bundledMcpSettings().map((entry) => ({
      ...entry,
      enabled: entry.id === "bundled:serena",
    })),
  };
  const server = await buildHttpServer({
    authenticator: {
      authenticate: async (request) =>
        request.authorizationHeader
          ? {
              status: "authenticated",
              subject: { tenantId: "tenant:one", subjectId: "agent:one", method: "agentAttempt" },
            }
          : { status: "denied" },
    },
    requestIds: { nextId: () => "request:one" },
    correlationIds: { nextId: () => "correlation:one" },
    registerRoutes: (app) =>
      registerMcpAgentRoutes(app, {
        configuration: async () => ({ projectId: "project:one", configuration }),
        execution: async () => {
          if (!permit)
            throw Object.assign(new Error("MCP_AUTHORITY_REQUIRED"), {
              statusCode: 403,
              orchestraReasonCode: "MCP_AUTHORITY_REQUIRED",
            });
          return {
            projectId: "project:one",
            correlationId: "correlation:one",
            workspaceRoot: "C:/task-checkout",
          };
        },
        connections,
        managed,
        gateway: {
          handle: async (_req, res, _body, input) => {
            await input.execute("tools/list", {});
            res.writeHead(200);
            res.end("{}");
          },
        },
        desktop: {
          executionTask: () => {
            throw new Error("unused");
          },
          supervisor: {},
        },
      }),
  });
  const firstRuntimeSession = "1".repeat(32);
  const secondRuntimeSession = "2".repeat(32);
  const headers = {
    authorization: "Bearer agent",
    "x-orchestra-mcp-runtime-session": firstRuntimeSession,
  };
  try {
    const inventory = await server.inject({ method: "GET", url: "/agent/v1/mcp/configuration", headers });
    assert.equal(inventory.statusCode, 200, inventory.body);
    assert.deepEqual(
      inventory.json().connections.map((entry) => entry.id),
      [external.id, "bundled:serena"],
    );
    assert.equal(managed.starts.length, 0);
    const missingRuntimeSession = await server.inject({
      method: "POST",
      url: "/agent/v1/mcp/bundled:serena",
      headers: { authorization: "Bearer agent" },
      payload: {},
    });
    assert.equal(missingRuntimeSession.statusCode, 400);
    assert.equal(missingRuntimeSession.json().code, "MCP_RUNTIME_SESSION_REQUIRED");
    assert.equal(managed.starts.length, 0, "an unbound caller cannot own a bundled process");
    assert.equal(
      (
        await server.inject({
          method: "POST",
          url: "/agent/v1/mcp/bundled:windows-mcp",
          headers,
          payload: {},
        })
      ).statusCode,
      404,
    );
    assert.equal(managed.starts.length, 0, "disabled servers never launch");
    permit = false;
    assert.equal(
      (await server.inject({ method: "POST", url: "/agent/v1/mcp/bundled:serena", headers, payload: {} }))
        .statusCode,
      403,
    );
    assert.equal(managed.starts.length, 0, "authority checked before launch");
    permit = true;
    const response = await server.inject({
      method: "POST",
      url: "/agent/v1/mcp/bundled:serena",
      headers,
      payload: {},
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(managed.starts[0].context.workspaceRoot, "C:/task-checkout");
    assert.equal(managed.starts[0].context.runtimeSessionId, `agent:one:mcp:${firstRuntimeSession}`);
    assert.equal(managed.starts[0].showWindow, false, "a server without browser windows launches hidden");
    assert.equal(
      connections.calls.at(-1).connectionId,
      "bundled:serena",
      "bundled requests use the same HTTP connection port",
    );
    const secondHeaders = {
      authorization: "Bearer agent",
      "x-orchestra-mcp-runtime-session": secondRuntimeSession,
    };
    const secondResponse = await server.inject({
      method: "POST",
      url: "/agent/v1/mcp/bundled:serena",
      headers: secondHeaders,
      payload: {},
    });
    assert.equal(secondResponse.statusCode, 200, secondResponse.body);
    assert.equal(managed.starts[1].context.runtimeSessionId, `agent:one:mcp:${secondRuntimeSession}`);
    await server.inject({ method: "DELETE", url: "/agent/v1/mcp/configuration", headers });
    assert.deepEqual(managed.closes, [`agent:one:mcp:${firstRuntimeSession}`]);
    assert.equal(
      (await server.inject({ method: "POST", url: "/agent/v1/mcp/bundled:serena", headers: secondHeaders, payload: {} })).statusCode,
      200,
      "closing the replaced host must not close the active host",
    );
    // ADR-481: the launch reads the human's window choice for the server it starts.
    configuration = { ...configuration, bundledServers: configuration.bundledServers.map((entry) =>
      entry.id === "bundled:playwright" ? { ...entry, enabled: true, showWindow: true } : entry) };
    const shown = await server.inject({ method: "POST", url: "/agent/v1/mcp/bundled:playwright", headers: secondHeaders, payload: {} });
    assert.equal(shown.statusCode, 200, shown.body);
    assert.deepEqual([managed.starts.at(-1).id, managed.starts.at(-1).showWindow], ["bundled:playwright", true]);
  } finally {
    await server.close();
  }

  await verifyBundledCallContinuation();

  // ADR-254: a starting bundled server is a tool, not a connection gate.
  {
    const launches = [];
    const controlled = {
      starts: [],
      start(id, context) {
        controlled.starts.push({ id, context });
        return new Promise((resolve, reject) => launches.push({ resolve, reject }));
      },
      async closeSession() {},
      async close() {},
    };
    const upstream = new FakeMcpConnections();
    const tools = { tools: [{ name: "find_symbol", inputSchema: { type: "object" } }] };
    upstream.request = async (connection, _context, method) => {
      upstream.calls.push({ operation: "request", connectionId: connection.id, method });
      return method === "tools/list" ? structuredClone(tools) : { content: [{ type: "text", text: "called" }] };
    };
    const inventory = new FakeBundledMcpInventory();
    const live = { id: "bundled:serena", url: "http://127.0.0.1:9/mcp", enabled: true, revision: 2,
      discovery: { ...upstream.discovery, name: "Serena", toolNames: ["find_symbol"], resources: 0, resourceTemplates: 0, prompts: 0 } };
    const routes = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated",
        subject: { tenantId: "tenant:one", subjectId: "agent:one", method: "agentAttempt" } }) },
      requestIds: { nextId: () => "request:two" },
      correlationIds: { nextId: () => "correlation:two" },
      registerRoutes: (app) =>
        registerMcpAgentRoutes(app, {
          configuration: async () => ({ projectId: "project:one", configuration: { version: 1, connections: [],
            bundledServers: bundledMcpSettings().map((entry) => ({ ...entry, enabled: entry.id === "bundled:serena" })) } }),
          execution: async () => ({ projectId: "project:one", correlationId: "correlation:two" }),
          connections: upstream,
          managed: controlled,
          inventory,
          gateway: {
            handle: async (_req, res, body, input) => {
              try {
                // Like the SDK server, protocol setup is answered from discovery alone.
                const result = body.method === "initialize"
                  ? { serverInfo: { name: input.connection.discovery.name } }
                  : await input.execute(body.method, body.params ?? {});
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ discovery: input.connection.discovery.name, result }));
              } catch (error) {
                res.writeHead(502, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: error.message }));
              }
            },
          },
          desktop: { executionTask: () => { throw new Error("unused"); }, supervisor: {} },
        }),
    });
    const headers = { authorization: "Bearer agent", "x-orchestra-mcp-runtime-session": "3".repeat(32) };
    // inject() dispatches only once awaited; Promise.resolve starts it now.
    const post = (payload) => Promise.resolve(routes.inject({ method: "POST", url: "/agent/v1/mcp/bundled:serena", headers, payload }));
    const until = async (condition) => {
      for (let turn = 0; turn < 200 && !condition(); turn++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.ok(condition(), "condition reached");
    };
    try {
      // Cold start: with no known inventory the listing waits for the launch,
      // then the real list is stored for the next connection.
      const cold = post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      await until(() => launches.length === 1);
      launches[0].resolve(structuredClone(live));
      const coldResponse = await cold;
      assert.equal(coldResponse.statusCode, 200, coldResponse.body);
      assert.deepEqual(coldResponse.json().result, tools);
      assert.deepEqual(inventory.writes, ["bundled:serena"]);

      // A warm catalog is served without allocating a server process.
      const listed = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      assert.equal(listed.statusCode, 200, listed.body);
      assert.deepEqual(listed.json().result, tools, "tools are listed without waiting for the process");
      assert.equal(listed.json().discovery, "Serena");
      assert.equal(launches.length, 1, "listing leaves the process dormant");
      const initializing = await post({ jsonrpc: "2.0", id: 3, method: "initialize", params: {} });
      assert.notEqual(initializing.statusCode, 502, "connection setup never waits for a launch");

      for (const [method, field] of [["resources/list", "resources"], ["resources/templates/list", "resourceTemplates"], ["prompts/list", "prompts"]]) {
        const listing = await post({ jsonrpc: "2.0", id: 7, method, params: {} });
        assert.deepEqual(listing.json().result, { [field]: [] });
      }
      assert.equal(launches.length, 1, "setup and empty optional catalogs stay local");
      // A real call must still wait for the authorized live connection.
      let callSettled = false;
      const call = post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "find_symbol", arguments: {} } });
      void call.then(() => { callSettled = true; });
      await until(() => launches.length === 2);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(callSettled, false, "the call waits while the server starts");
      for (const pending of launches.slice(1)) pending.resolve(structuredClone(live));
      const called = await call;
      assert.equal(called.statusCode, 200, called.body);
      assert.deepEqual(called.json().result, { content: [{ type: "text", text: "called" }] });

      // A launch that fails fails that call only; listing still answers.
      const failingCall = post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "find_symbol", arguments: {} } });
      const before = launches.length;
      await until(() => launches.length > before);
      launches.at(-1).reject(mcpError("MCP_BUNDLED_START_TIMEOUT"));
      const failed = await failingCall;
      assert.equal(failed.statusCode, 200, failed.body);
      assert.equal(failed.json().result.isError, true);
      assert.match(failed.body, /MCP_BUNDLED_START_TIMEOUT/);
      const stillListed = await post({ jsonrpc: "2.0", id: 6, method: "tools/list", params: {} });
      assert.equal(stillListed.statusCode, 200);
      for (const pending of launches) pending.reject(new Error("MCP_BUNDLED_RUNTIME_CLOSED"));
    } finally {
      await routes.close();
    }
  }

  // ADR-255: code-intelligence servers are shared per Task checkout, never across checkouts.
  if (process.platform !== "win32") {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-mcp-share-"));
    try {
      // Stand-in for the native supervisor: answer the launch handshake, stay up until stdin closes.
      const fakeSupervisor = join(root, "fake-supervisor.mjs");
      await writeFile(fakeSupervisor, `#!${process.execPath}
process.stdin.once("data", () => process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:9/mcp" }) + "\\n"));
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`);
      await chmod(fakeSupervisor, 0o755);
      const events = [];
      const supervisor = new ManagedMcpSupervisor({
        runtimeRoot: root, stateRoot: join(root, "state"), nodeExecutable: process.execPath,
        supervisorExecutable: fakeSupervisor, connections: new FakeMcpConnections(),
        diagnostics: { record: async (event) => { events.push(event.code); } },
      });
      const count = (code) => events.filter((entry) => entry === code).length;
      const context = (session, workspaceRoot = join(root, "checkout-one")) =>
        ({ projectId: "project:one", runtimeSessionId: session, configurationVersion: 1, workspaceRoot });
      try {
        await supervisor.start("bundled:serena", context("host-a"));
        await supervisor.start("bundled:serena", context("host-b"));
        assert.equal(count("MCP_BUNDLED_STARTING"), 1, "two hosts on one checkout share one Serena");
        await supervisor.start("bundled:serena", context("host-c", join(root, "checkout-two")));
        assert.equal(count("MCP_BUNDLED_STARTING"), 2, "another checkout gets its own Serena");
        await assert.rejects(supervisor.start("bundled:serena", context("host-a", join(root, "checkout-two"))), /MCP_BUNDLED_BINDING_CHANGED/);
        await supervisor.start("bundled:playwright", context("host-a"));
        await supervisor.start("bundled:playwright", context("host-b"));
        assert.equal(count("MCP_BUNDLED_STARTING"), 4, "browser state is never shared between hosts");
        await supervisor.closeSession("host-a");
        assert.equal(count("MCP_BUNDLED_STOPPED"), 1, "host A's own Playwright stops; the shared Serena keeps running");
        await supervisor.start("bundled:serena", context("host-d"));
        assert.equal(count("MCP_BUNDLED_STARTING"), 4, "a later host on the checkout reuses the running Serena");
        await supervisor.closeSession("host-b");
        await supervisor.closeSession("host-d");
        assert.equal(count("MCP_BUNDLED_STOPPED"), 3, "Serena stops when its last host closes");
      } finally {
        await supervisor.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  // ADR-481: the launch packet says whether to show the browser's windows; the choice is read once, when a process starts.
  {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-mcp-window-"));
    try {
      const fakeSupervisor = join(root, "fake-supervisor.mjs"), packets = join(root, "packets.jsonl");
      await writeFile(fakeSupervisor, `import { appendFileSync } from "node:fs";
process.stdin.once("data", (chunk) => { appendFileSync(process.argv[2], String(chunk).split("\\n")[0] + "\\n"); process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:9/mcp" }) + "\\n"); });
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`);
      let overrides = {};
      const supervisor = new ManagedMcpSupervisor({
        limits: adjustableLimits(() => overrides),
        runtimeRoot: root, stateRoot: join(root, "state"), nodeExecutable: process.execPath, supervisorExecutable: process.execPath,
        spawnSupervisor: (_executable, _args, options) => spawn(process.execPath, [fakeSupervisor, packets], options),
        connections: new FakeMcpConnections(),
        diagnostics: { async record(entry) { traces.push(entry); } },
      });
      const traces = [];
      const context = (session) => ({ projectId: "project:one", runtimeSessionId: session, configurationVersion: 1 });
      let reads = 0;
      const choice = (value) => ({ showWindow: async () => { reads++; if (value instanceof Error) throw value; return value; } });
      try {
        await supervisor.start("bundled:playwright", context("hidden"));
        await supervisor.start("bundled:playwright", context("shown"), choice(true));
        await supervisor.start("bundled:playwright", context("shown"), choice(true));
        overrides = { playwrightSettleMs: 500 };
        await supervisor.start("bundled:playwright", context("unreadable"), choice(new Error("settings unavailable")));
        await supervisor.start("bundled:semgrep", context("code"), choice(true));
        const sent = (await readFile(packets, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
        assert.deepEqual(sent.map(({ showBrowserWindow }) => showBrowserWindow), [false, true, false, false],
          "hidden by default, shown when chosen, hidden when the choice cannot be read, and never for a server without windows");
        assert.deepEqual(sent.map(({ playwrightSettleMs }) => playwrightSettleMs), [150, undefined, 500, undefined],
          "only headless Playwright receives the current post-action settle delay in milliseconds");
        assert.equal(reads, 2, "the choice is read only when a browser process starts");
        const videoInputs = [{ assetId: "test", revision: 1, path: join(root, "private.png"), format: "png", sha256: "0".repeat(64) }];
        const authorized = { ...context("video"), workspaceRoot: root, attemptId: "one", videoInputs };
        await supervisor.start("bundled:video-creation", authorized);
        await supervisor.start("bundled:studio-creation", authorized);
        await supervisor.start("bundled:video-creation", { ...context("catalog"), videoInputs });
        await assert.rejects(supervisor.start("bundled:video-creation", { ...authorized, attemptId: "other" }), /MCP_BUNDLED_BINDING_CHANGED/);
        const media = (await readFile(packets, "utf8")).trim().split("\n").slice(-3).map(line => JSON.parse(line).videoInputs);
        assert.deepEqual(media, [videoInputs, undefined, undefined]);

        const sceneInputs = [{ ...videoInputs[0], assetId: "attachment:" + "a".repeat(64) }];
        const scene = { ...authorized, ...context("scene"), sceneInputs };
        await supervisor.start("bundled:3d-creation", scene);
        await supervisor.start("bundled:video-creation", scene);
        await supervisor.start("bundled:3d-creation", { ...context("unbound"), sceneInputs });
        await assert.rejects(supervisor.start("bundled:3d-creation", { ...scene, attemptId: "two" }), /MCP_BUNDLED_BINDING_CHANGED/u);
        await assert.rejects(supervisor.start("bundled:3d-creation", { ...scene, sceneInputs: [] }), /MCP_BUNDLED_BINDING_CHANGED/u);
        const launches = (await readFile(packets, "utf8")).trim().split("\n").slice(-3).map(line => JSON.parse(line));
        assert.deepEqual(launches.map(item => item.sceneInputs), [sceneInputs, undefined, undefined]);
        assert.deepEqual(launches.map(item => item.videoInputs), [undefined, videoInputs, undefined]);
        assert.ok(traces.some(entry => entry.instanceId === "bundled:3d-creation"));
        assert.doesNotMatch(JSON.stringify(traces), /private\.png|sceneInputs|videoInputs|attachment:/u);

      } finally {
        await supervisor.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  // A post-readiness crash must not strand a Task's exact runtime binding.
  // A later explicit call may launch a new process; the failed call is not replayed.
  {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-mcp-recovery-"));
    const children = [];
    const events = [];
    try {
      const fakeSupervisor = join(root, "fake-supervisor.mjs");
      await writeFile(fakeSupervisor, `process.stdin.once("data", () => process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:9/mcp" }) + "\\n"));
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`);
      const revisions = [];
      const supervisor = new ManagedMcpSupervisor({
        runtimeRoot: root,
        stateRoot: join(root, "state"),
        nodeExecutable: process.execPath,
        supervisorExecutable: process.execPath,
        spawnSupervisor: (_executable, _args, options) => {
          const child = spawn(process.execPath, [fakeSupervisor], options);
          children.push(child);
          return child;
        },
        connections: { discover: async (_binding, _context, revision) => {
          revisions.push(revision);
          return new FakeMcpConnections().discovery;
        } },
        diagnostics: { record: async (event) => { events.push(event.code); } },
      });
      const context = {
        projectId: "project:one",
        runtimeSessionId: "task:one:mcp:host-one",
        configurationVersion: 1,
        workspaceRoot: join(root, "checkout"),
      };
      try {
        const first = await supervisor.start("bundled:playwright", context);
        assert.equal(first.revision, 2);
        assert.match(first.runtimeAuthorization, /^Bearer [a-f0-9]{64}$/u);
        children[0].kill();
        await once(children[0], "close");
        assert.equal(events.filter((code) => code === "MCP_BUNDLED_STARTING").length, 1,
          "an exited process does not restart or replay a failed request by itself");

        const [second, concurrent] = await Promise.all([
          supervisor.start("bundled:playwright", context),
          supervisor.start("bundled:playwright", context),
        ]);
        assert.equal(children.length, 2, "concurrent calls share one replacement launch");
        assert.deepEqual(revisions, [first.revision, second.revision], "browser discovery is bound to each live process generation");
        assert.equal(second.revision, first.revision + 1, "a new revision prevents reuse of the dead HTTP transport");
        assert.equal(concurrent.revision, second.revision);
        assert.notEqual(second.runtimeAuthorization, first.runtimeAuthorization, "relaunch revokes the old process credential");
        assert.equal(concurrent.runtimeAuthorization, second.runtimeAuthorization, "one launch shares one credential");
        assert.ok(!JSON.stringify(events).includes(first.runtimeAuthorization));
        assert.ok(!JSON.stringify(events).includes(second.runtimeAuthorization));
        assert.equal(events.filter((code) => code === "MCP_BUNDLED_READY").length, 2);
      } finally {
        await supervisor.close();
      }
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      await rm(root, { recursive: true, force: true });
    }
  }

  // FR-RUNTIME-005/008: only a retained Serena home gets the private native relocation hint.
  {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-mcp-relocation-"));
    const ambient = process.env.ORCHESTRA_SERENA_PREVIOUS_HOME;
    const launches = [];
    const supervisors = [];
    try {
      process.env.ORCHESTRA_SERENA_PREVIOUS_HOME = join(root, "untrusted-ambient");
      const fakeSupervisor = join(root, "fake-supervisor.mjs");
      await writeFile(fakeSupervisor, `process.stdin.once("data", () => process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:9/mcp" }) + "\\n"));
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`);
      const previousRoot = join(root, "previous-data");
      const currentRoot = join(root, "current-data");
      const create = (stateRoot, relocation) => {
        const supervisor = new ManagedMcpSupervisor({
          runtimeRoot: root, stateRoot, nodeExecutable: process.execPath,
          supervisorExecutable: process.execPath,
          ...(relocation === undefined ? {} : { dataRootRelocation: relocation }),
          connections: new FakeMcpConnections(),
          spawnSupervisor: (_executable, _args, options) => {
            launches.push({ cwd: options.cwd, previousHome: options.env.ORCHESTRA_SERENA_PREVIOUS_HOME });
            return spawn(process.execPath, [fakeSupervisor], options);
          },
        });
        supervisors.push(supervisor);
        return supervisor;
      };
      const context = { projectId: "project:external", runtimeSessionId: "host:retained",
        configurationVersion: 1, workspaceRoot: join(root, "external-checkout") };
      const moved = create(join(currentRoot, "managed-mcp"), { from: previousRoot, to: currentRoot });
      await moved.start("bundled:serena", context);
      assert.equal(launches[0].previousHome,
        join(previousRoot, "managed-mcp", launches[0].cwd.split(/[\\/]/u).at(-1)),
        "the native mapping reconstructs the same exact retained namespace key");
      await moved.start("bundled:semgrep", context);
      assert.equal(launches[1].previousHome, undefined, "other servers never receive the old private home");
      await create(join(root, "external-state"), { from: previousRoot, to: currentRoot }).start("bundled:serena", context);
      assert.equal(launches[2].previousHome, undefined, "state outside the native target is never relocated");
      await create(join(currentRoot, "unmapped-state")).start("bundled:serena", context);
      assert.equal(launches[3].previousHome, undefined, "ambient configuration cannot supply relocation authority");
    } finally {
      for (const supervisor of supervisors) await supervisor.close();
      if (ambient === undefined) delete process.env.ORCHESTRA_SERENA_PREVIOUS_HOME;
      else process.env.ORCHESTRA_SERENA_PREVIOUS_HOME = ambient;
      await rm(root, { recursive: true, force: true });
    }
  }

  // A full external registry must not prevent the bundled tools reaching the harness.
  const runtimeRoot = fileURLToPath(
    new URL("../../../../../integrations/acp/managed-runtime", import.meta.url),
  );
  const { BUNDLED_MCP_SERVERS } = await import("@orchestra/schemas/wire/mcp");
  const entries = Array.from({ length: 32 + BUNDLED_MCP_SERVERS.length }, (_, index) => ({
    name: `mcp_${index}`,
    path: `/agent/v1/mcp/connection:${index}`,
  }));
  const environment = {
    ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:9000",
    ORCHESTRA_AGENT_BRIDGE_TOKEN: "test-token",
    ORCHESTRA_AGENT_BRIDGE_ROLE: "reader",
  };
  const fullRegistry = await startRuntimeMcp({
    runtimeRoot,
    environment,
    fetchImpl: async () => new Response(JSON.stringify({ version: 1, connections: entries })),
  });
  try {
    assert.equal(fullRegistry.servers.filter((entry) => entry.name.startsWith("mcp_")).length, entries.length);
  } finally {
    await fullRegistry.close();
  }
  // ADR-254: an invalid or unreachable project catalog degrades MCP, never ACP.
  const invalid = await startRuntimeMcp({
    runtimeRoot,
    environment,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          version: 1,
          connections: [...entries, { name: "mcp_extra", path: "/agent/v1/mcp/extra" }],
        }),
      ),
  });
  try {
    assert.deepEqual(invalid.configuration, { state: "unavailable", reasonCode: "MCP_CONFIGURATION_INVALID" });
    assert.deepEqual(invalid.servers.map(({ name }) => name), ["orchestra"], "owned tools survive a rejected catalog");
  } finally {
    await invalid.close();
  }
  for (const [label, fetchImpl, reasonCode] of [
    ["unreachable", async () => { throw new TypeError("fetch failed"); }, "MCP_CONFIGURATION_UNAVAILABLE"],
    ["server error", async () => new Response("{}", { status: 503 }), "MCP_CONFIGURATION_UNAVAILABLE"],
  ]) {
    const degraded = await startRuntimeMcp({ runtimeRoot, environment, fetchImpl });
    try {
      assert.deepEqual(degraded.configuration, { state: "unavailable", reasonCode }, label);
    } finally {
      await degraded.close();
    }
  }
  // MCP servers are tools: even a rejected catalog token only degrades MCP.
  // The owned tools stay registered and fail their own calls if unauthorized.
  const rejected = await startRuntimeMcp({ runtimeRoot, environment, fetchImpl: async () => new Response("{}", { status: 401 }) });
  try {
    assert.deepEqual(rejected.configuration, { state: "unavailable", reasonCode: "MCP_AUTHENTICATION_FAILED" });
    assert.deepEqual(rejected.servers.map(({ name }) => name), ["orchestra"]);
  } finally {
    await rejected.close();
  }

  // A catalog that was unavailable at start is refreshed once for a later
  // session; new descriptors are appended to the same list ACP reads.
  let catalogReady = false;
  const late = await startRuntimeMcp({
    runtimeRoot,
    environment,
    fetchImpl: async () => catalogReady
      ? new Response(JSON.stringify({ version: 2, connections: [{ name: "mcp_late", path: "/agent/v1/mcp/connection:late" }] }))
      : new Response("{}", { status: 503 }),
  });
  try {
    const descriptors = late.servers;
    assert.equal(late.configuration.state, "unavailable");
    catalogReady = true;
    assert.deepEqual(await late.refreshConfiguration(), { state: "available" });
    assert.equal(late.servers, descriptors, "the runtime keeps reading the same descriptor list");
    assert.deepEqual(late.servers.map(({ name }) => name), ["orchestra", "mcp_late"]);
    assert.equal((await late.discovery).find(({ name }) => name === "mcp_late").state, "configured");
    assert.deepEqual(await late.refreshConfiguration(), { state: "available" }, "an available catalog is not re-read");
  } finally {
    await late.close();
  }

  // A bundled server that never answers cannot delay or fail startup; it is
  // reported unavailable once its background warm-up settles.
  const held = new Set();
  const hanging = createServer((request, response) => {
    if (request.url === "/agent/v1/mcp/configuration" && request.method === "GET") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ version: 1, connections: [{ name: "mcp_bundled_serena", path: "/agent/v1/mcp/bundled:serena" }] }));
      return;
    }
    if (request.url === "/agent/v1/mcp/configuration") { response.end("{}"); return; }
    held.add(response); // The bundled launch is still in progress.
  });
  await new Promise((resolve) => hanging.listen(0, "127.0.0.1", resolve));
  const lazy = await startRuntimeMcp({
    runtimeRoot,
    environment: { ...environment, ORCHESTRA_AGENT_BRIDGE_URL: `http://127.0.0.1:${hanging.address().port}` },
  });
  try {
    assert.equal(lazy.configuration.state, "available");
    assert.ok(lazy.servers.some(({ name }) => name === "mcp_bundled_serena"), "the descriptor reaches ACP before warm-up");
    assert.equal(lazy.summary.find(({ name }) => name === "mcp_bundled_serena").state, "discovering");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(held.size > 0, "startup returned while the bundled probe was still pending");
    for (const response of held) response.destroy();
    const serena = (await lazy.discovery).find(({ name }) => name === "mcp_bundled_serena");
    assert.equal(serena.state, "unavailable");
    assert.equal(serena.reasonCode, "MCP_DISCOVERY_FAILED");
  } finally {
    await lazy.close();
    hanging.closeAllConnections();
    await new Promise((resolve) => hanging.close(resolve));
  }
}

/** ADR-362: exercise the real MCP SDK across authenticated HTTP, including the next call and all non-startup refusal paths. */
async function verifyBundledCallContinuation() {
  await assertContractCase("FR-RUNTIME-008/009, FR-TOOL-001: a bundled startup failure is a tool result and the same client continues", async () => {
    const connections = new FakeMcpConnections();
    const toolsList = { tools: [{ name: "fixture_action", inputSchema: { type: "object" } }] };
    const live = { id: "bundled:serena", url: "http://127.0.0.1:9/mcp", enabled: true, revision: 1,
      discovery: { ...connections.discovery, toolNames: ["fixture_action"] } };
    const inventory = new FakeBundledMcpInventory();
    await inventory.write(live.id, { discovery: live.discovery, toolsList });
    const managed = new FakeManagedMcp(live);
    let startFailure, startGate, denyCall = false, otherProject = false, denyConfiguration = false;
    const start = managed.start.bind(managed);
    managed.start = async (...args) => {
      if (startGate) { const gate = startGate; startGate = undefined; gate.entered(); await gate.wait; }
      if (startFailure) throw mcpError(startFailure);
      return start(...args);
    };
    const execute = connections.request.bind(connections);
    connections.request = async (...args) => args[2] === "tools/list" ? toolsList : execute(...args);
    const routeDependencies = {
      configuration: async () => {
        if (denyConfiguration) throw mcpError("MCP_CONFIGURATION_INVALID", 400);
        return { projectId: "project:one", configuration: { version: 1, connections: [],
          bundledServers: [{ id: live.id, name: "Serena", enabled: true }] } };
      },
      execution: async (_subject, _id, method) => {
        if (method === "tools/call" && denyCall) throw mcpError("MCP_AUTHORITY_REQUIRED", 403);
        return { projectId: method === "tools/call" && otherProject ? "project:other" : "project:one",
          correlationId: "correlation:continuation" };
      },
      connections, managed, inventory, gateway: new HttpMcpGateway(), desktop: { owner: async () => { throw new Error("unused"); }, supervisor: {} },
    };
    const routes = await buildHttpServer({
      authenticator: { authenticate: async ({ authorizationHeader }) => authorizationHeader === "Bearer fixture"
        ? { status: "authenticated", subject: { tenantId: "tenant:one", subjectId: "agent:one", method: "agentAttempt" } }
        : { status: "denied" } },
      requestIds: { nextId: () => "request:continuation" }, correlationIds: { nextId: () => "correlation:continuation" },
      registerRoutes: app => registerMcpAgentRoutes(app, routeDependencies),
    });
    const exchanges = [];
    const headers = { authorization: "Bearer fixture", "x-orchestra-mcp-runtime-session": "4".repeat(32) };
    const client = new Client({ name: "continuation", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:12345/agent/v1/mcp/bundled:serena"), {
      requestInit: { headers },
      fetch: async (url, init) => {
        const request = new Request(url, init), body = await request.text();
        const reply = await routes.inject({ method: request.method, url: new URL(request.url).pathname,
          headers: Object.fromEntries(request.headers), ...(body ? { payload: body } : {}) });
        const frame = body ? JSON.parse(body) : undefined;
        if (frame?.method === "tools/call") exchanges.push({ request: frame, status: reply.statusCode, result: reply.json() });
        return new Response(reply.body || null, { status: reply.statusCode, headers: reply.headers });
      },
    });
    const call = () => client.callTool({ name: "fixture_action", arguments: {} });
    const dispatched = () => connections.calls.filter(({ method }) => method === "tools/call").length;
    try {
      await client.connect(transport);
      for (const code of ["MCP_BUNDLED_START_TIMEOUT", "MCP_BUNDLED_START_FAILED", "MCP_BUNDLED_PROCESS_EXITED",
        "MCP_BUNDLED_RUNTIME_UNAVAILABLE", "MCP_BUNDLED_SUPERVISION_UNAVAILABLE"]) {
        const before = dispatched();
        startFailure = code;
        const failed = await call();
        assert.equal(failed.isError, true, code);
        assert.deepEqual(JSON.parse(failed.content[0].text), { code, delivery: "notDispatched",
          message: "The tool did not run because its service could not start. You can call it again or continue with another tool." });
        assert.equal(exchanges.at(-1).status, 200);
        assert.equal(exchanges.at(-1).result.id, exchanges.at(-1).request.id, "the original MCP request is correlated");
        assert.equal(dispatched(), before, "no operation was dispatched or replayed");
        startFailure = undefined;
        assert.deepEqual(await call(), connections.result, "the same MCP client continues after launch recovers");
        assert.equal(dispatched(), before + 1);
      }
      const beforeMissing = dispatched();
      routeDependencies.managed = undefined;
      assert.equal(JSON.parse((await call()).content[0].text).code, "MCP_BUNDLED_RUNTIME_UNAVAILABLE");
      assert.equal(dispatched(), beforeMissing, "the actual missing managed-runtime path does not dispatch a call");
      routeDependencies.managed = managed;
      assert.deepEqual(await call(), connections.result);
      startFailure = "MCP_BUNDLED_START_TIMEOUT";
      let entered, release;
      const waiting = new Promise(resolve => { entered = resolve; });
      startGate = { entered, wait: new Promise(resolve => { release = resolve; }) };
      const deniedAfterStart = call();
      await waiting;
      denyCall = true; release();
      await assert.rejects(deniedAfterStart, /MCP_AUTHORITY_REQUIRED/, "authority is rechecked after the awaited start failed");
      denyCall = false; otherProject = true;
      await assert.rejects(call(), /MCP_AUTHORITY_CHANGED/);
      otherProject = false; denyConfiguration = true;
      await assert.rejects(call(), /MCP_CONFIGURATION_INVALID/);
      denyConfiguration = false;
      for (const code of ["MCP_BUNDLED_BINDING_CHANGED", "MCP_BUNDLED_RUNTIME_CLOSED", "MCP_BUNDLED_START_INVALID",
        "MCP_AUTHENTICATION_FAILED", "MCP_BUNDLED_SESSION_LIMIT"]) {
        startFailure = code;
        await assert.rejects(call(), new RegExp(code));
      }
      startFailure = "MCP_BUNDLED_START_TIMEOUT";
      const payload = { jsonrpc: "2.0", id: "negative", method: "tools/call", params: { name: "fixture_action" } };
      const correlated = await routes.inject({ method: "POST", url: "/agent/v1/mcp/bundled:serena",
        headers: { ...headers, accept: "application/json, text/event-stream" }, payload });
      assert.equal(correlated.statusCode, 200);
      assert.equal(correlated.json().id, payload.id, "string request IDs remain exact");
      assert.equal(correlated.json().result.isError, true);
      for (const override of [
        { headers: { ...headers, authorization: "Bearer denied", accept: "application/json, text/event-stream" } },
        { headers: { ...headers, accept: "application/json" } },
        { headers: { ...headers, "x-orchestra-mcp-runtime-session": "wrong", accept: "application/json, text/event-stream" } },
        { headers: { ...headers, "mcp-protocol-version": "invalid", accept: "application/json, text/event-stream" } },
        { payload: { ...payload, id: null } },
        { payload: { jsonrpc: "2.0", method: "tools/call", params: payload.params } },
        { payload: { ...payload, params: { name: 4 } } },
        { payload: { ...payload, method: "tools/list" } },
      ]) {
        const reply = await routes.inject({ method: "POST", url: "/agent/v1/mcp/bundled:serena",
          headers: { ...headers, accept: "application/json, text/event-stream" }, payload, ...override });
        assert.notEqual(reply.json().result?.isError, true, "protocol and authority refusals are not tool availability");
      }
      startFailure = "unrecognized private start failure";
      const unknown = await routes.inject({ method: "POST", url: "/agent/v1/mcp/bundled:serena", headers, payload });
      assert.notEqual(unknown.json().result?.isError, true);
      assert.doesNotMatch(unknown.body, /unrecognized private start failure/);
      startFailure = undefined;
      connections.failure = mcpError("MCP_BUNDLED_PROCESS_EXITED");
      const before = dispatched();
      await assert.rejects(call(), /MCP_BUNDLED_PROCESS_EXITED/);
      assert.equal(dispatched(), before + 1, "a dispatched failure is not retried or labeled notDispatched");
    } finally {
      startFailure = undefined;
      await client.close();
      await routes.close();
    }
  });
}
