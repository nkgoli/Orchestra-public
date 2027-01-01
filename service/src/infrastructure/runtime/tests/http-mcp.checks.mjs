/** HTTP MCP SDK, credential proxy and project-binding contracts using synthetic servers and loopback fixtures. */

import { buildDiagnosticRecord } from "../../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { requireHttpMcpSupport, requireMuseCommandRoute, museCommandPrompt } from "../../../../../integrations/acp/runtime-host/http-mcp-capability.js";
import { buildHttpServer, registerMcpConnectionRoutes } from "../../../../dist/transport/index.js";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { bundledMcpSettings, MCP_COMPONENTS, isMcpComponentProvider as wireComponentProvider, parseMcpComponentProviders } from "@orchestra/schemas/wire/mcp";
import { MCP_COMPONENT_IDS, isMcpComponentProvider, parseMcpConfiguration } from "../../../../dist/domain/mcp-connection.js";
import { adjustableLimits } from "../../../../dist/domain/index.js";
import { fakeDeadlineClock } from "../../../../../testkit/src/fake-command-process.mjs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema, ListResourcesRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { HttpMcpClient } from "../../../../dist/infrastructure/index.js";
import { expandBrowserProbe } from "../../../../dist/infrastructure/runtime/visual-probe.js";
import { McpConnectionService } from "../../../../dist/application/index.js";
import { McpProjectBindings } from "../../../../dist/composition/sidecar/mcp-project-bindings.js";
import { FakeEventStore, FakeMcpConnections } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify discovery, session isolation, durable configuration snapshots, cancellation and settings authority. */
export async function verifyContract() {
  await assertContractCase("FR-TOOL-004: the registry and Settings accept the same component bindings", () => {
    assert.deepEqual(MCP_COMPONENT_IDS, MCP_COMPONENTS.map(component => component.id));
    const providers = Object.fromEntries(MCP_COMPONENT_IDS.map(id => [id, "server:" + id]));
    for (const value of [undefined, {}, providers]) {
      assert.deepEqual(parseMcpConfiguration({ version: 0, connections: [], componentProviders: value }).componentProviders,
        parseMcpComponentProviders(value));
    }
    for (const value of [{ unsupported: "server" }, { memory: "bad id" }, null, []]) {
      assert.throws(() => parseMcpConfiguration({ version: 0, connections: [], componentProviders: value }), /MCP_CONFIGURATION_INVALID/u);
      assert.throws(() => parseMcpComponentProviders(value), /MCP_CONFIGURATION_INVALID/u);
    }
    for (const enabled of [false, true]) for (const tools of [false, true]) for (const count of [0, 1]) {
      const connection = { enabled, discovery: { capabilities: { tools }, tools: count } };
      assert.equal(isMcpComponentProvider(connection), wireComponentProvider(connection));
    }
  });
  await assertContractCase("FR-TOOL-001: managed browsers initialize once and retain only successful, live discovery sessions", async () => {
    const sessions = new Map(), servers = [];
    let starts = 0, closes = 0, calls = 0, catalogMode = "normal";
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const client = new HttpMcpClient({ fetch: async (url, init) => {
      const frame = typeof init.body === "string" ? JSON.parse(init.body) : {};
      let session = new Headers(init.headers).get("mcp-session-id");
      if (frame.method === "initialize") {
        session = "browser-" + ++starts;
        const server = new Server({ name: "Browser fixture", version: "1" }, { capabilities: { tools: {} } });
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => session });
        server.setRequestHandler(ListToolsRequestSchema, async () => {
          if (catalogMode === "invalid") return { tools: [{ name: "" }] };
          if (catalogMode === "pending") { entered.resolve(); await release.promise; }
          return { tools: [{ name: "snapshot", inputSchema: { type: "object" } }] };
        });
        server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: String(++calls) }] }));
        await server.connect(transport);
        sessions.set(session, transport);
        servers.push(server);
      }
      if (init.method === "DELETE") closes++;
      return sessions.get(session).handleRequest(new Request(url, init));
    } });
    const context = { projectId: "project:browser", runtimeSessionId: "agent:one:mcp:1", configurationVersion: 1, correlationId: "test" };
    const binding = { id: "bundled:chrome-devtools", url: "http://127.0.0.1:9000/mcp", enabled: true, revision: 2,
      runtimeAuthorization: "Bearer " + "a".repeat(64) };
    const call = (target, scope = context) => client.request(target, scope, "tools/call", { name: "snapshot" });
    try {
      // Compare the same protocol exchanges with and without a managed launch revision.
      await client.discover(binding, context);
      await call(binding);
      await client.closeSession("agent:one");
      assert.deepEqual([starts, closes, calls], [2, 2, 1]);
      for (const id of ["bundled:chrome-devtools", "bundled:playwright"]) {
        const browser = { ...binding, id };
        const before = starts;
        const catalog = await client.discover(browser, context, browser.revision);
        assert.deepEqual(catalog.toolNames, ["snapshot"]);
        const [a, b] = await Promise.all([call(browser), call(browser)]);
        assert.notDeepEqual(a, b, "never cache browser observations");
        assert.equal(starts - before, 1, "the discovery transport handles both requests");
        await assert.rejects(call({ ...browser, runtimeAuthorization: "Bearer " + "b".repeat(64) }), /MCP_SESSION_BINDING_CHANGED/u);
        await call(browser, { ...context, runtimeSessionId: "agent:two" });
        await call({ ...browser, revision: 3 });
        assert.equal(starts - before, 3, "each host and replacement revision initializes independently");
        await client.closeSession("agent:one");
        await client.closeSession("agent:two");
        assert.equal(closes, starts);
      }
      assert.equal(calls, 9);
      catalogMode = "invalid";
      await assert.rejects(client.discover(binding, context, binding.revision), /MCP_DISCOVERY_INVALID/u);
      assert.equal(closes, starts, "invalid discovery releases the transport");
      catalogMode = "pending";
      const revoked = assert.rejects(client.discover(binding, context, binding.revision), /MCP_SESSION_CLOSED/u);
      await entered.promise;
      const closing = client.closeSession("agent:one");
      release.resolve();
      await Promise.all([closing, revoked]);
      assert.equal(closes, starts, "closing during discovery cannot republish a transport");
    } finally {
      release.resolve();
      await client.close();
      await Promise.all(servers.map(server => server.close()));
    }
  });
  await assertContractCase("FR-TOOL-001: expand read-only bundled browser probes once per request and preserve the actual observations", async () => {
    const calls = [], servers = [], records = [];
    const client = new HttpMcpClient({
      diagnostics: { async record(entry) { records.push(entry); } },
      fetch: async (url, init) => {
        const server = new Server({ name: "Browser fixture", version: "1" }, { capabilities: { tools: {} } });
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
          { name: "browser_evaluate", description: "Evaluate JS", inputSchema: { type: "object" } },
          { name: "browser_click", description: "Click", inputSchema: { type: "object" } },
        ] }));
        server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
          calls.push(params);
          // Match the bundled Playwright TypeScript code echo while reporting changing observations.
          const literal = JSON.stringify(params.arguments.function).slice(1, -1).replace(/\\"/gu, '"').replace(/'/gu, "\\'");
          return { content: [{ type: "text", text: "### Result\nobservation " + calls.length +
            "\n### Ran Playwright code\nawait page.evaluate('" + literal + "');\n### Page\nunchanged" }] };
        });
        await server.connect(transport);
        servers.push(server);
        return transport.handleRequest(new Request(url, init));
      },
    });
    const binding = { id: "bundled:playwright", url: "http://127.0.0.1:9000/mcp", revision: 1, enabled: true };
    const external = { ...binding, id: "external:playwright" };
    const context = { projectId: "project:probe", runtimeSessionId: "agent:probe", configurationVersion: 1, correlationId: "correlation:probe" };
    const run = (source, connection = binding, extra = {}, name = "browser_evaluate") =>
      client.request(connection, context, "tools/call", { name, arguments: { function: source, ...extra } });
    const options = { selectors: ["[data-private='probe']"], expected: ["button", "canvas"], waitForMs: 1500,
      motions: [{ motion: "canvas", motionRegion: [0, 10, 20, 30] }, { motion: ".subject" }] };
    const source = "() => orchestraCheck(" + JSON.stringify(options) + ")";
    try {
      const listing = await client.request(binding, context, "tools/list", {});
      assert.match(listing.tools[0].description, /Evaluate JS.*orchestraCheck.*waitForMs/u);
      assert.equal(listing.tools[1].description, "Click");
      const remote = await client.request(external, context, "tools/list", {});
      assert.equal(remote.tools[0].description, "Evaluate JS");
      for (const i of [1, 2]) {
        const result = await run(source);
        assert.equal(calls.length, i, "one fresh evaluation for the entire batch");
        assert.equal(calls.at(-1).arguments.function, expandBrowserProbe(source));
        assert.match(calls.at(-1).arguments.function, /motion-subject-missing/u);
        assert.ok(calls.at(-1).arguments.function.endsWith("(" + JSON.stringify(options) + ")"));
        assert.match(result.content[0].text, new RegExp("observation " + i + "[\\s\\S]+### Page\\nunchanged$"));
        assert.doesNotMatch(result.content[0].text, /data-private|motion-subject-missing/u);
      }
      for (const raw of ["undefined", "{motion: 'button'}", "{}) || unsafe(", '{"motions":[]}',
        '{"waitForMs":1}', '{"expected":[],"waitForMs":10}', '{"expected":"a","waitForMs":5001}',
        '{"expected":"a","waitForMs":-1}', '{"expected":"a","waitForMs":0.5}', '{"expected":"a","waitForMs":"1"}', '{"motionRegion":[1,2,3,4]}',
        '{"selectors":[3]}', '{"motion":"a","motions":[{"motion":"b"}]}', '{"baseline":{"boxes":[]}}',
        '{"motions":[{"motion":"x","motionRegion":[1,2,3,-1]}]}', '{"__proto__":{}}',
        JSON.stringify({ motions: Array(9).fill({ motion: "a" }) }), JSON.stringify({ expected: Array(21).fill("button") })]) {
        assert.equal((await run("() => orchestraCheck(" + raw + ")")).isError, true);
      }
      assert.equal((await run(source, binding, { target: "button" })).isError, true);
      assert.equal(calls.length, 2, "invalid JSON and unsupported options cannot reach the browser");
      await run(source, external);
      await run(source, binding, {}, "another_tool");
      await run("() => document.title");
      assert.deepEqual(calls.slice(2).map(call => call.arguments.function), [source, source, "() => document.title"]);
      assert.doesNotMatch(JSON.stringify(records), /data-private|motion-subject-missing|document\.title/u);
    } finally {
      await client.close();
      await Promise.all(servers.map(server => server.close()));
    }
  });
  await assertContractCase("FR-TOOL-001: time browser setup separately and never reuse changing observations or log tool inputs", async () => {
    const records = [], servers = [];
    let calls = 0;
    const client = new HttpMcpClient({
      diagnostics: { async record(entry) { records.push(entry); } },
      fetch: async (url, init) => {
        const server = new Server({ name: "Fixture", version: "1" }, { capabilities: { tools: {} } });
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        server.setRequestHandler(CallToolRequestSchema, async () => ({
          content: [{ type: "text", text: "private-result-" + ++calls }],
        }));
        await server.connect(transport);
        servers.push(server);
        return transport.handleRequest(new Request(url, init));
      },
    });
    const binding = { id: "bundled:playwright", url: "http://127.0.0.1:9000/mcp", revision: 1, enabled: true };
    const context = { projectId: "project:timing", runtimeSessionId: "agent:timing", configurationVersion: 1, correlationId: "correlation:timing" };
    const run = (name, connection = binding) => client.request(connection, context, "tools/call",
      { name, arguments: { text: "private-argument" } }, undefined, 23);
    try {
      const first = await run("browser_snapshot"), second = await run("browser_snapshot");
      assert.notDeepEqual(first, second);
      await run("private-tool-name");
      await run("browser_snapshot", { ...binding, id: "external:browser" });
      const devtools = { ...binding, id: "bundled:chrome-devtools" };
      const categories = [
        ["new_page", "devtoolsNavigation"], ["take_snapshot", "devtoolsSnapshot"], ["take_screenshot", "devtoolsScreenshot"],
        ["wait_for", "devtoolsWait"], ["list_network_requests", "devtoolsInspection"], ["evaluate_script", "devtoolsScript"],
        ["press_key", "devtoolsInteraction"], ["emulate", "devtoolsEmulation"], ["performance_stop_trace", "devtoolsPerformance"],
        ["lighthouse_audit", "devtoolsAudit"], ["private-tool-name", "devtoolsOther"], ["browser_evaluate", "devtoolsOther"],
      ];
      for (const [name] of categories) await run(name, devtools);
      const completed = records.filter(r => r.code === "MCP_REQUEST_FINISHED");
      assert.equal(completed.length, 4 + categories.length);
      for (const [index, [, key]] of categories.entries()) {
        assert.equal(completed[index + 4].instanceId, devtools.id);
        assert.equal(completed[index + 4].counters[key], 1);
      }
      assert.equal(completed[0].counters.browserSnapshot, 1);
      assert.equal(completed[2].counters.browserOther, 1);
      assert.deepEqual(completed[3].counters, { configurationVersion: 1 });
      for (const { counters } of completed.filter(r => r.instanceId !== "external:browser")) {
        assert.equal(counters.admissionMs, 23);
        assert.ok(counters.queueMs >= 23 + counters.sessionWaitMs && counters.executionMs >= 0);
      }
      assert.doesNotMatch(JSON.stringify(records), /private-|127\.0\.0\.1/u);
    } finally {
      await client.close();
      await Promise.all(servers.map(server => server.close()));
    }
  });
  await assertContractCase("P10MCPRECEIPTCONTINUITY-01/FR-TOOL-001: configured MCP deadlines apply to the next call and stop it without replay", async () => {
    const clock = fakeDeadlineClock(), deadlines = [], sdkTimeouts = [], servers = [];
    let seconds = 300, effects = 0;
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const timeoutMock = mock.method(AbortSignal, "timeout", milliseconds => {
      deadlines.push(milliseconds);
      const abort = new AbortController();
      clock.schedule(() => abort.abort(new DOMException("fixture timeout", "TimeoutError")), milliseconds);
      return abort.signal;
    });
    const originalRequest = Client.prototype.request;
    const requestMock = mock.method(Client.prototype, "request", function(request, schema, options) {
      if (request.method === "tools/call") sdkTimeouts.push(options.timeout);
      return originalRequest.call(this, request, schema, options);
    });
    const client = new HttpMcpClient({ limits: adjustableLimits(() => ({ toolCallSeconds: seconds })), fetch: async (url, init) => {
      const server = new Server({ name: "Deadline fixture", version: "1" }, { capabilities: { tools: {} } });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      server.setRequestHandler(CallToolRequestSchema, async request => {
        effects++;
        if (request.params.name === "slow") { entered.resolve(); await release.promise; }
        return { content: [] };
      });
      await server.connect(transport); servers.push(server);
      return transport.handleRequest(new Request(url, init));
    } });
    const binding = { id: "bundled:playwright", url: "http://127.0.0.1:9000/mcp", enabled: true, revision: 1 };
    const context = { projectId: "project:deadline", runtimeSessionId: "agent:deadline", configurationVersion: 1, correlationId: "correlation:deadline" };
    try {
      await client.request(binding, context, "tools/call", { name: "fast" });
      seconds = 600;
      const call = client.request(binding, context, "tools/call", { name: "slow" });
      const failed = assert.rejects(call, /MCP_REQUEST_TIMEOUT/);
      await entered.promise;
      clock.advance(599_999);
      assert.equal(effects, 2);
      clock.advance(1);
      await failed;
      assert.deepEqual(sdkTimeouts, [300_000, 600_000]);
      assert.deepEqual(deadlines.filter(value => value >= 30_000), [300_000, 600_000]);
      assert.equal(effects, 2, "a timeout never replays completed or pending tool work");
    } finally {
      release.resolve(); timeoutMock.mock.restore(); requestMock.mock.restore();
      await client.close(); await Promise.all(servers.map(server => server.close()));
    }
  });
  await assertContractCase("FR-TOOL-001/NFR-REL-001: server pings outlive connection deadlines without losing the MCP session", async () => {
    const server = new Server({ name: "Heartbeat fixture", version: "1" }, { capabilities: { tools: {} } });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "heartbeat-session" });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    await server.connect(transport);
    let streamSignal, pongSignal;
    const runtimeAuthorization = "Bearer " + "a".repeat(64);
    const authenticatedMethods = [];
    const client = new HttpMcpClient({ fetch: async (url, init) => {
      assert.equal(new Headers(init.headers).get("Authorization"), runtimeAuthorization);
      authenticatedMethods.push(init.method);
      if (init.method === "GET") streamSignal = init.signal;
      const frame = typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (frame.id !== undefined && frame.method === undefined) pongSignal = init.signal;
      return transport.handleRequest(new Request(url, init));
    } });
    const binding = { id: "bundled:playwright", url: "http://127.0.0.1:9000/mcp", enabled: true, revision: 1, runtimeAuthorization };
    const context = { projectId: "project:heartbeat", runtimeSessionId: "agent:heartbeat", configurationVersion: 1, correlationId: "correlation:heartbeat" };
    try {
      await client.request(binding, context, "tools/list", {});
      await server.ping({ timeout: 2000 });
      assert.ok(streamSignal, "the server opened a long-lived incoming stream");
      assert.equal(pongSignal, streamSignal, "a pong must use the transport signal, not the expired connection deadline");
      await client.request(binding, context, "tools/list", {});
      await assert.rejects(client.request({ ...binding, runtimeAuthorization: "Bearer " + "b".repeat(64) }, context, "tools/list", {}), /MCP_SESSION_BINDING_CHANGED/);
    } finally { await client.close(); await server.close(); }
    assert.ok(["POST", "GET", "DELETE"].every(method => authenticatedMethods.includes(method)));
  });

  await assertContractCase("FR-TOOL-001/NFR-REL-001: a missing upstream session is reported precisely and only the next call reconnects", async () => {
    let initializations = 0, failOnce = true;
    const servers = [];
    const client = new HttpMcpClient({ fetch: async (url, init) => {
      const frame = typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (frame.method === "initialize") initializations++;
      if (frame.method === "tools/call" && failOnce) {
        failOnce = false;
        return new Response("Session not found", { status: 404 });
      }
      const server = new Server({ name: "Recovery fixture", version: "1" }, { capabilities: { tools: {} } });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
      server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }));
      await server.connect(transport); servers.push(server);
      return transport.handleRequest(new Request(url, init));
    } });
    const binding = { id: "bundled:playwright", url: "http://127.0.0.1:9000/mcp", enabled: true, revision: 1 };
    const context = { projectId: "project:recovery", runtimeSessionId: "agent:recovery", configurationVersion: 1, correlationId: "correlation:recovery" };
    try {
      await assert.rejects(client.request(binding, context, "tools/call", { name: "effectful", arguments: {} }), /MCP_SESSION_NOT_FOUND/);
      assert.equal(initializations, 1, "the failed call is never replayed");
      await client.request(binding, context, "tools/list", {});
      assert.equal(initializations, 2, "the next call establishes a fresh session");
    } finally { await client.close(); await Promise.all(servers.map(server => server.close())); }
  });

  await assertContractCase("P10MCPCONTROLLER-01/FR-TOOL-001/NFR-REL-001: an expired SDK session rejects without effects and only the next explicit call reconnects", async () => {
    let initializations = 0, effects = 0, toolRequests = 0, current;
    const servers = [];
    const client = new HttpMcpClient({ fetch: async (url, init) => {
      // Incoming SSE is optional; keep expiry observable through the next POST rather than an open stream.
      if (init.method === "GET") return new Response(null, { status: 405 });
      const frame = typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (frame.method === "initialize") {
        initializations++;
        const server = new Server({ name: "Stateful recovery fixture", version: "1" }, { capabilities: { tools: {} } });
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => `recovery-${initializations}`, enableJsonResponse: true,
        });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
        server.setRequestHandler(CallToolRequestSchema, async () => { effects++; return { content: [] }; });
        await server.connect(transport); servers.push(server);
        current = { server, transport };
      }
      if (frame.method === "tools/call") toolRequests++;
      assert.ok(current);
      return current.transport.handleRequest(new Request(url, init));
    } });
    const binding = { id: "bundled:playwright", url: "http://127.0.0.1:9000/mcp", enabled: true, revision: 1 };
    const context = { projectId: "project:sdk-recovery", runtimeSessionId: "agent:sdk-recovery", configurationVersion: 1, correlationId: "correlation:sdk-recovery" };
    try {
      await client.request(binding, context, "tools/list", {});
      assert.equal(initializations, 1);
      await current.server.close();
      await assert.rejects(client.request(binding, context, "tools/call", { name: "effectful", arguments: {} }), /MCP_SESSION_NOT_FOUND/);
      assert.equal(effects, 0, "the SDK rejects the expired session before its tool handler");
      assert.equal(toolRequests, 1, "the failed tool request is never replayed");
      assert.equal(initializations, 1, "the failed call does not initialize a replacement");
      await client.request(binding, context, "tools/call", { name: "effectful", arguments: {} });
      assert.equal(initializations, 2, "the next explicit call initializes a new session");
      assert.equal(toolRequests, 2);
      assert.equal(effects, 1, "only the explicit call reaches the replacement's tool handler");
    } finally { await client.close(); await Promise.all(servers.map(server => server.close())); }
  });

  await assertContractCase("P10MCPCONTROLLER-01/FR-TOOL-001: other HTTP errors retain their endpoint or HTTP failure classification", async () => {
    const binding = { id: "connection:missing", url: "http://127.0.0.1:9000/mcp", enabled: true, revision: 1 };
    const context = { projectId: "project:missing", runtimeSessionId: "agent:missing", configurationVersion: 1, correlationId: "correlation:missing" };
    for (const [status, error, expected] of [
      [404, { code: -32601, message: "Session not found" }, "MCP_ENDPOINT_NOT_FOUND"],
      [404, { code: -32001, message: "Endpoint not found" }, "MCP_ENDPOINT_NOT_FOUND"],
      [500, { code: -32001, message: "Session not found" }, "MCP_HTTP_FAILED"],
    ]) {
      const client = new HttpMcpClient({ fetch: async () => Response.json({ jsonrpc: "2.0", error, id: null }, { status }) });
      try { await assert.rejects(client.request(binding, context, "tools/call", { name: "effectful" }), new RegExp(expected)); }
      finally { await client.close(); }
    }
  });

  await assertContractCase("FR-TOOL-001/NFR-SUP-001: SDK HTTP discovery, optional credentials, isolated sessions and redacted correlated failures", async () => {
    const records = [], requests = [], servers = []; let effects = 0, leases = 0, closed = 0;
    const initialLists = new Set(); let sawConcurrentLists = false;
    const client = new HttpMcpClient({ now: () => 1000, nextId: () => "request:fixture", diagnostics: { record: async value => records.push(value) },
      credentials: { open: async () => { leases++; return { url: "http://127.0.0.1:9000/mcp", authorization: "Bearer lease-secret", close: async () => { closed++; } }; } },
      fetch: async (url, init) => {
        const frame = typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (frame.method?.endsWith("/list") && !frame.params?.cursor) {
          initialLists.add(frame.method);
          if (frame.method === "tools/list") {
            await new Promise(resolve => setImmediate(resolve));
            sawConcurrentLists ||= initialLists.has("resources/list") && initialLists.has("resources/templates/list");
          }
        }
        requests.push({ url: String(url), headers: new Headers(init.headers), method: init.method });
        assert.equal(init.redirect, "error");
        const server = new Server({ name: "Fixture MCP", version: "1" }, { capabilities: { tools: {}, resources: {} } });
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        server.setRequestHandler(ListToolsRequestSchema, async message => ({ tools: [{ name: message.params?.cursor ? "two" : "one", inputSchema: { type: "object" } }],
          ...(message.params?.cursor ? {} : { nextCursor: "next" }) }));
        server.setRequestHandler(CallToolRequestSchema, async message => { effects++; return { content: [{ type: "text", text: "private-output" }], isError: message.params.name === "fail" }; });
        server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: "fixture:test", name: "Fixture" }] }));
        await server.connect(transport); servers.push(server);
        return transport.handleRequest(new Request(url, init));
      },
    });
    const ownerSession = "agent:one";
    const firstRuntimeSession = `${ownerSession}:mcp:${"1".repeat(32)}`;
    const secondRuntimeSession = `${ownerSession}:mcp:${"2".repeat(32)}`;
    const context = { projectId: "project:one", runtimeSessionId: firstRuntimeSession, configurationVersion: 1, correlationId: "correlation:one" };
    const binding = { id: "connection:one", url: "http://127.0.0.1:8080/private-endpoint" };
    try {
      const discovery = await client.discover(binding, context);
      assert.ok(sawConcurrentLists, "independent discovery lists run before the first tools page completes");
      assert.equal(discovery.tools, 2); assert.equal(discovery.resources, 1); assert.equal(discovery.resourceTemplates, 0);
      assert.deepEqual(discovery.capabilities, { tools: true, resources: true, prompts: false });
      assert.equal(leases, 0); assert.ok(requests.every(request => !request.headers.has("Authorization")));
      const connection = { ...binding, enabled: true, revision: 1, discovery, credential: { credentialRef: "11111111-1111-4111-8111-111111111111", vaultVersion: 1 } };
      await client.request(connection, context, "tools/call", { name: "fail", arguments: { key: "private-argument" } });
      await client.request(connection, { ...context, correlationId: "correlation:two", attemptId: "attempt:two" }, "tools/call", { name: "ok" });
      assert.equal(effects, 2, "failed tools are never replayed"); assert.equal(leases, 1, "one session per connection and agent");
      await client.request(connection, { ...context, runtimeSessionId: secondRuntimeSession }, "tools/list", {});
      assert.equal(leases, 2, "agents never share upstream sessions");
      await client.closeSession(firstRuntimeSession); assert.equal(closed, 1);
      await client.request(connection, { ...context, runtimeSessionId: secondRuntimeSession }, "tools/list", {});
      assert.equal(leases, 2, "closing a replaced ACP host preserves its replacement's MCP session");
      await client.closeSession(ownerSession); assert.equal(closed, 2, "revoking the owner closes every derived MCP session");
      assert.ok(records.some(record => record.correlationId === "correlation:two" && record.attemptId === "attempt:two"));
      assert.ok(records.some(record => record.reasonCode === "MCP_TOOL_FAILED"));
      for (const record of records) { const built = buildDiagnosticRecord({ ...record, component: "sidecar", observedAt: "2026-09-19T00:00:00.000Z", diagnosticId: "diagnostic:fixture" }); assert.equal(built.ok, true, JSON.stringify(built)); }
      assert.doesNotMatch(JSON.stringify(records), /private-|lease-secret|127\.0\.0\.1|Bearer|Fixture MCP/);
      await assert.rejects(client.request(connection, context, "initialize", {}), /MCP_METHOD_NOT_SUPPORTED/);
    } finally { await client.close(); await Promise.all(servers.map(server => server.close())); }
    assert.equal(closed, leases);
    for (const [status, code] of [[401, "MCP_AUTHENTICATION_FAILED"], [404, "MCP_ENDPOINT_NOT_FOUND"], [429, "MCP_RATE_LIMITED"]]) {
      const failed = new HttpMcpClient({ fetch: async () => new Response("private-error", { status }) });
      try { await assert.rejects(failed.discover(binding, context), new RegExp(code)); } finally { await failed.close(); }
    }
    await verifyCredentialProxy();
  });

  await assertContractCase("FR-RUNTIME-004/009: durable MCP edits, exact command receipts and project start snapshots", async () => {
    const events = new FakeEventStore(), connections = new FakeMcpConnections(); let id = 0;
    const deps = { events, connections, clock: { now: () => "2026-09-19T00:00:00.000Z" }, ids: { nextId: () => `mcp:${++id}` } };
    let service = new McpConnectionService(deps);
    const authority = { tenantId: "tenant:one", subjectId: "human:one", correlationId: "correlation:one" };
    const command = { expectedVersion: 0, idempotencyKey: "save:one", idempotencyFingerprint: "fingerprint:one", url: "http://127.0.0.1:8000/mcp/", enabled: true };
    let state = await service.save(command, authority); assert.equal(state.version, 1); assert.equal(state.connections[0].url, command.url);
    const savedId = state.connections[0].id;
    const projects = new McpProjectBindings(service, authority);
    await projects.start("project:one");
    service = new McpConnectionService(deps);
    assert.deepEqual(await service.save(command, authority), state); assert.equal(connections.calls.length, 1);
    await assert.rejects(service.save({ ...command, idempotencyFingerprint: "changed" }, authority), /MCP_COMMAND_CONFLICT/);
    await assert.rejects(service.change({ expectedVersion: 0, idempotencyKey: "disable:bad", idempotencyFingerprint: "bad", id: savedId, action: "disable" }, authority), /MCP_CONFIGURATION_CHANGED/);
    state = await service.change({ expectedVersion: 1, idempotencyKey: "disable:one", idempotencyFingerprint: "disable", id: savedId, action: "disable" }, authority);
    assert.equal(state.connections[0].enabled, false);
    await projects.start("project:one"); assert.equal((await projects.get("project:one")).connections[0].enabled, true);
    const resumed = new McpProjectBindings(service, authority); await resumed.start("project:one");
    assert.equal((await resumed.get("project:one")).connections[0].enabled, false);
    state = await service.change({ expectedVersion: 2, idempotencyKey: "delete:one", idempotencyFingerprint: "delete", id: savedId, action: "delete" }, authority);
    assert.deepEqual(state.connections, []); assert.equal((await projects.get("project:one")).connections.length, 1);
    assert.deepEqual((await service.load({ ...authority, subjectId: "human:two" })).connections, []);
    for (const url of ["file:///private", "http://user:key@localhost/mcp", "http://localhost/mcp?key=secret", "not a URL"]) {
      await assert.rejects(service.save({ ...command, expectedVersion: 3, idempotencyKey: "invalid", idempotencyFingerprint: url, url }, authority), /MCP_URL_INVALID/);
    }
    connections.failure = new Error("MCP_AUTHENTICATION_FAILED");
    await assert.rejects(service.save({ ...command, expectedVersion: 3, idempotencyKey: "failed", idempotencyFingerprint: "failed" }, authority), /MCP_AUTHENTICATION_FAILED/);
    assert.equal((await service.load(authority)).version, 3, "failed discovery does not save a connection");
  });
  await assertContractCase("FR-RUNTIME-005: cancellation aborts the HTTP request; unsupported ACP adapters fail before running a turn", async () => {
    let announce; const started = new Promise(resolve => { announce = resolve; }); let toolSignal;
    const servers = [], connection = { id: "connection:cancel", url: "http://127.0.0.1:9000/mcp", revision: 1, enabled: true };
    const client = new HttpMcpClient({ fetch: async (url, init) => {
      const message = typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (message.method === "tools/call") {
        toolSignal = init.signal; announce();
        return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
      }
      const server = new Server({ name: "Fixture", version: "1" }, { capabilities: { tools: {} } });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.connect(transport); servers.push(server);
      return transport.handleRequest(new Request(url, init));
    } });
    const controller = new AbortController();
    try {
      const result = client.request(connection, { runtimeSessionId: "session:cancel", configurationVersion: 1, correlationId: "correlation:cancel" }, "tools/call", { name: "wait" }, controller.signal);
      await started; controller.abort(); await assert.rejects(result, /MCP_REQUEST_CANCELLED/); assert.equal(toolSignal.aborted, true);
    } finally { await client.close(); await Promise.all(servers.map(server => server.close())); }
    await assert.rejects(client.discover(connection, { configurationVersion: 1, correlationId: "closed" }), /MCP_CLIENT_CLOSED/);
    const managed = { ORCHESTRA_MUSE_COMMANDS_REQUIRED: "1" };
    await requireMuseCommandRoute({}, undefined);
    await assert.rejects(requireMuseCommandRoute(managed, undefined), /ACP_RUNTIME_MUSE_COMMANDS_UNAVAILABLE/u);
    let commandChecks = 0;
    await requireMuseCommandRoute(managed, { async requireCommands() { commandChecks++; } });
    assert.equal(commandChecks, 1);
    await assert.rejects(requireMuseCommandRoute(managed, { async requireCommands() { throw new Error("ACP_RUNTIME_MUSE_COMMANDS_UNAVAILABLE"); } }), /ACP_RUNTIME_MUSE_COMMANDS_UNAVAILABLE/u);
    const original = "Keep this prompt\nwith its line breaks.";
    assert.equal(museCommandPrompt(original, false), original);
    assert.ok(museCommandPrompt(original, true).endsWith(original));
    assert.match(museCommandPrompt(original, true), /mcp__commands__exec_command/u);
    for (const http of [true, false, undefined]) {
      let closed = false;
      const handle = { sessionKey: "session:one", acpxRecordId: "record:one" };
      const runtime = { close: async input => { assert.equal(input.handle, handle); assert.equal(input.discardPersistentState, false); closed = true; } };
      const store = { load: async id => { assert.equal(id, "record:one"); return { agentCapabilities: { mcpCapabilities: { http } } }; } };
      const check = requireHttpMcpSupport(runtime, store, handle, [{ type: "http" }]);
      if (http) await check; else await assert.rejects(check, /MCP_HTTP_NOT_SUPPORTED/);
      assert.equal(closed, http !== true);
    }
  });
  await assertContractCase("NFR-SEC-001/FR-TOOL-001: HTTP settings require human authority and preserve their frozen wire schema", async () => {
    const connections = new FakeMcpConnections(), events = new FakeEventStore(); let id = 0;
    const service = new McpConnectionService({ connections, events, ids: { nextId: () => "id:" + ++id }, clock: { now: () => "2026-09-19T00:00:00.000Z" } });
    const server = await buildHttpServer({ authenticator: { authenticate: async request => request.localSessionHeader === "human" ? { status: "authenticated", subject: { tenantId: "tenant:one", subjectId: "human:one", method: "localSession" } } : request.authorizationHeader ? { status: "authenticated", subject: { tenantId: "tenant:one", subjectId: "agent:one", method: "agentAttempt" } } : { status: "denied" } }, requestIds: { nextId: () => "request:one" }, correlationIds: { nextId: () => "correlation:one" }, registerRoutes: app => registerMcpConnectionRoutes(app, { service, authorize: subject => subject.subjectId === "human:one", fingerprint: value => value }) });
    try {
      assert.equal((await server.inject({ method: "GET", url: "/settings/mcp" })).statusCode, 401);
      assert.equal((await server.inject({ method: "GET", url: "/settings/mcp", headers: { authorization: "Bearer agent" } })).statusCode, 404);
      const headers = { "x-orchestra-session": "human", "idempotency-key": "one" }, payload = { expectedVersion: 0, idempotencyKey: "one", url: "http://127.0.0.1:8080/mcp", enabled: true };
      assert.equal((await server.inject({ method: "POST", url: "/settings/mcp", headers, payload: { ...payload, apiKey: "must-not-persist" } })).statusCode, 400);
      const response = await server.inject({ method: "POST", url: "/settings/mcp", headers, payload }); assert.equal(response.statusCode, 200, response.body);
      const ajv = new Ajv(); addFormats(ajv);
      const validate = ajv.compile(JSON.parse(await readFile(new URL("../../../../../schemas/mcp-connection/mcp-configuration.v1.schema.json", import.meta.url), "utf8")));
      assert.equal(validate(response.json()), true, JSON.stringify(validate.errors));
      const fullCatalog = { ...response.json(), bundledServers: bundledMcpSettings(), componentProviders: { "3d-creation": response.json().connections[0].id } };
      assert.equal(validate(fullCatalog), true, JSON.stringify(validate.errors));
      assert.deepEqual(parseMcpConfiguration(fullCatalog), fullCatalog);
      assert.equal((await server.inject({ method: "POST", url: "/settings/mcp", headers, payload })).statusCode, 200);
      assert.equal(connections.calls.length, 1, "duplicate command does not rediscover or create a second connection");
      await verifyComponentSelection(server, response.json(), connections, validate);
      assert.equal((await server.inject({ method: "POST", url: "/settings/mcp", headers: { ...headers, "idempotency-key": "mismatch" }, payload })).statusCode, 400);
    } finally { await server.close(); }
  });

}

/** A component override survives unrelated changes and provider removal until explicitly reset. */
async function verifyComponentSelection(server, initial, connections, validate) {
  const id = initial.connections[0].id;
  const post = (url, expectedVersion, key, body, human = true) => server.inject({
    method: "POST", url, payload: { expectedVersion, idempotencyKey: key, ...body },
    headers: { ...(human ? { "x-orchestra-session": "human" } : { authorization: "Bearer agent" }), "idempotency-key": key },
  });
  const url = component => "/settings/mcp/components/" + component + "/provider";
  const assign = (component, expectedVersion, key, connectionId) => post(url(component), expectedVersion, key, { connectionId });
  assert.deepEqual(initial.componentProviders, {});
  assert.equal((await post(url("memory"), 1, "denied", { connectionId: id }, false)).statusCode, 404);
  assert.equal((await assign("unknown", 1, "unknown-slot", id)).statusCode, 400);
  assert.equal((await post(url("memory"), 1, "missing-field", {})).statusCode, 400);
  assert.equal((await assign("memory", 1, "missing-provider", "nonexistent")).statusCode, 409);
  const first = await assign("memory", 1, "select-memory", id);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json().componentProviders, { memory: id });
  assert.equal(validate(first.json()), true, JSON.stringify(validate.errors));
  assert.equal((await assign("memory", 1, "select-memory", id)).json().version, 2, "exact replay uses the recorded receipt");
  assert.equal((await assign("memory", 1, "select-memory", null)).statusCode, 409, "same key with changed intent");
  assert.equal((await assign("desktop", 1, "stale", id)).statusCode, 409);
  const both = await assign("desktop", 2, "select-desktop", id);
  assert.deepEqual(both.json().componentProviders, { memory: id, desktop: id });
  const change = (version, action) => post("/settings/mcp/" + id + "/change", version, action, { action });
  const disabled = await change(3, "disable");
  assert.deepEqual(disabled.json().componentProviders, both.json().componentProviders);
  assert.equal((await assign("browser-debugging", 4, "disabled-provider", id)).statusCode, 409);
  const enabled = await change(4, "enable");
  assert.equal(enabled.json().connections[0].enabled, true);
  assert.deepEqual(enabled.json().componentProviders, both.json().componentProviders);
  const deleted = await change(5, "delete");
  assert.deepEqual(deleted.json().connections, []);
  assert.deepEqual(deleted.json().componentProviders, both.json().componentProviders);
  const reset = await assign("memory", 6, "restore-memory", null);
  assert.deepEqual(reset.json().componentProviders, { desktop: id });
  assert.equal((await assign("desktop", 7, "restore-desktop", null)).json().version, 8);
  connections.discovery = { ...connections.discovery, tools: 0 };
  const empty = await post("/settings/mcp", 8, "empty", { url: "https://empty.example.test/mcp", enabled: true });
  assert.equal(empty.statusCode, 200);
  assert.equal((await assign("memory", 9, "no-tools", empty.json().connections[0].id)).statusCode, 409);
  const current = await server.inject({ method: "GET", url: "/settings/mcp", headers: { "x-orchestra-session": "human" } });
  assert.deepEqual(current.json().componentProviders, {});
}

/** Launch the real adapter entrypoint against a loopback stub and verify key substitution and session headers. */
async function verifyCredentialProxy() {
  let observed;
  const upstream = createServer((request, response) => {
    observed = { authorization: request.headers.authorization, path: request.url, session: request.headers["mcp-session-id"] };
    response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fixture-session" });
    response.end('{"ok":true}');
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../../dist/composition/sidecar/main.js", import.meta.url)),
    "provider-adapter", "serve", "--provider=mcp", "--model=mcp", `--parent-pid=${process.pid}`,
    `--base-url=http://127.0.0.1:${upstream.address().port}/exact/mcp/`], {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ORCHESTRA_ADAPTER_INSTANCE_ID: "fixture-route-token" },
  });
  const exited = new Promise(resolve => child.once("exit", resolve));
  try {
    const ready = new Promise((resolve, reject) => {
      let buffer = ""; const timer = setTimeout(() => reject(new Error("Fixture credential adapter did not start")), 5000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("Fixture credential adapter exited before readiness")); });
      child.stdout.on("data", chunk => { buffer += chunk; if (buffer.includes("\n")) { clearTimeout(timer); resolve(JSON.parse(buffer.split("\n")[0])); } });
    });
    child.stdin.end("fixture-upstream-key");
    const receipt = await ready;
    assert.equal(receipt.provider, "mcp"); assert.equal(receipt.model, "mcp");
    const origin = `http://127.0.0.1:${receipt.port}`;
    assert.equal((await fetch(`${origin}/v1/mcp`, { method: "POST", body: "{}" })).status, 401);
    const response = await fetch(`${origin}/v1/mcp`, { method: "POST", headers: { Authorization: "Bearer fixture-route-token", "mcp-session-id": "from-client" }, body: "{}" });
    assert.deepEqual(await response.json(), { ok: true }); assert.equal(response.headers.get("mcp-session-id"), "fixture-session");
    assert.deepEqual(observed, { authorization: "Bearer fixture-upstream-key", path: "/exact/mcp/", session: "from-client" });
    assert.equal((await fetch(`${origin}/shutdown`, { method: "POST", headers: { Authorization: "Bearer fixture-route-token" } })).status, 204);
  } finally {
    child.kill(); await exited; upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
  }
}
