/** ADR-456: retained native catalogs discover saved servers without restarting or disturbing active effects. */
import assert from "node:assert/strict";
import { MCP_COMPONENTS, bundledMcpSettings } from "@orchestra/schemas/wire/mcp";
import { DesktopControlSupervisor } from "../../../../dist/infrastructure/runtime/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildHttpServer, registerMcpAgentRoutes } from "../../../../dist/transport/index.js";
import { McpConnectionService } from "../../../../dist/application/index.js";
import { McpProjectBindings } from "../../../../dist/composition/sidecar/mcp-project-bindings.js";
import { HttpMcpClient } from "../../../../dist/infrastructure/index.js";
import { mcpError } from "../../../../dist/domain/index.js";
import { FakeEventStore, FakeMcpConnections } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { createOrchestraMcpServer } from "../../../../../integrations/acp/managed-runtime/public-commentary-server.mjs";
import { liveMcpToolResult } from "../../../../../integrations/acp/managed-runtime/mcp-connections.mjs";
import { sceneTools } from "../../../../../integrations/acp/browser-runtime/launchers/three-d/scene.mjs";
import { videoTools } from "../../../../../integrations/acp/browser-runtime/launchers/video/tools.mjs";
import { artTools } from "../../../../../integrations/acp/browser-runtime/launchers/art/tools.mjs";
import { audioTools } from "../../../../../integrations/acp/browser-runtime/launchers/audio/tools.mjs";
import { studioTools } from "../../../../../integrations/acp/browser-runtime/launchers/studio/tools.mjs";
import { createPublicCommentaryController } from "../../../../../integrations/acp/runtime-host/public-commentary.js";
import { isMcpReadOrLifecycleRequest } from "../../../../../integrations/acp/runtime-host/runtime-service.js";
import { mcpToolRequestIdentity } from "../../../../../integrations/acp/runtime-host/terminal-receipt.js";

export async function verifyContract() {
  await assertContractCase("FR-TOOL-004: creative catalog pages share exact schema fields without changing any tool", async () => {
    const read = async (page, expanded) => {
      const input = { connectionId: page.connectionId, cursor: "page", expanded };
      const options = { base: "http://127.0.0.1:1", token: "fixture", runtimeSession: "a".repeat(32),
        fetchImpl: async (url, init) => {
          assert.equal(init.method, "GET");
          assert.equal(url.search, "?cursor=page", "format choice stays local");
          return Response.json(page);
        } };
      return json(await liveMcpToolResult("tools", input, options));
    };
    for (const [kind, tools] of Object.entries({ "3d": sceneTools, video: videoTools, art: artTools, audio: audioTools, studio: studioTools })) {
      const page = { connectionId: "bundled:" + kind + "-creation", revision: 32, tools, guidance: "Keep the original guide.", nextCursor: "next" };
      const full = JSON.stringify(page);
      const result = await read(page);
      const { schemaNotes, ...body } = result;
      if (kind === "3d") {
        assert.match(schemaNotes, /JSON Pointers.*expanded:true/u);
        assert.ok(Buffer.byteLength(JSON.stringify(result)) < Buffer.byteLength(full) * 0.7);
      }
      // Resolve against the response alone, including referrals nested within earlier fields.
      const inline = value => {
        if (!value || typeof value !== "object") return value;
        if (Array.isArray(value)) return value.map(inline);
        if (value.$ref) {
          assert.deepEqual(Object.keys(value), ["$ref"]);
          assert.match(value.$ref, /^#\/tools\/\d+\/inputSchema\//u);
          return inline(value.$ref.slice(2).split("/").reduce((node, key) => node[key], result));
        }
        return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, inline(field)]));
      };
      assert.deepEqual(inline(body), JSON.parse(full));
      assert.deepEqual(await read(page, true), JSON.parse(full), "full page remains available");
      const external = { ...page, connectionId: "external" };
      assert.deepEqual(await read(external), JSON.parse(JSON.stringify(external)), "external catalogs remain verbatim");
    }
    const existingRefs = { connectionId: "bundled:3d-creation", tools: sceneTools, extra: { $ref: "#/custom" } };
    assert.deepEqual(await read(existingRefs), JSON.parse(JSON.stringify(existingRefs)));
  });
  for (const component of ["3d-creation", "video-creation", "art-creation", "audio-creation", "studio-creation"]) {
    await assertContractCase("FR-TOOL-004: only the active built-in " + component + " catalog includes its guide on page one", async () => {
      const connectionId = "bundled:" + component;
      const bundledServers = bundledMcpSettings().map(server => server.id === connectionId ? { ...server, enabled: true } : server);
      const managed = { async start(id) {
        return { id, revision: 18, enabled: true, url: "http://127.0.0.1:9000/mcp",
          discovery: { name: "Local " + component, capabilities: { tools: true }, tools: 8 } };
      }, async closeSession() {} };
      const fixture = await setup({ bundledServers, managed });
      const client = await owned("task", fixture);
      const list = async args => json(await client.callTool({ name: "mcp_tools", arguments: { component, connectionId, ...args } }));
      try {
        const catalog = json(await client.callTool({ name: "mcp_connections", arguments: {} }));
        assert.ok(!JSON.stringify(catalog).includes("managed Preview"));
        assert.equal(fixture.calls.length, 0);
        const first = await list({});
        if (["3d-creation", "art-creation", "audio-creation"].includes(component)) {
          assert.match(first.guidance, /approved .*private One shot files installed for this Task.*human review requirements.*re-upload/u);
        }
        if (component === "3d-creation") {
          assert.match(first.guidance, /managed Preview.*offline.*desktop.*phone/u);
          assert.match(first.guidance, /scene_get.*sceneInputs.*reference:.*assetId,revision.*scene_create.*changes\.reference.*scene_update.*scene_preview.*inspection:true.*finish\.baseMap.*finish\.normalMap/u);
          assert.match(first.guidance, /Only when the user requests local AI image-to-3D.*imageModel.*Ordinary references never opt in/u);
          assert.match(first.guidance, /physics\.bodies.*physics\.constraints.*baked Physics clip/u);
          assert.match(first.guidance, /correction\.field.*reviewMetrics\.quality.*referenceMatch.*placementSuggestion.*scene_update/u);
          assert.match(first.guidance, /recommendedChanges.*scene_status.*framing and floor contact.*scene_update.*inspected revision.*check again/u);
          assert.match(first.guidance, /3d-visual-review.*One shot.*refine.*Guided.*approvals/u);
          assert.doesNotMatch(JSON.stringify(catalog), /sceneInputs|finish\.normalMap/u);
        } else if (component === "studio-creation") assert.match(first.guidance, /lesson_create[\s\S]+workflow_create[\s\S]+cad_create/u);
        else if (component === "art-creation" || component === "audio-creation") {
          const prefix = component.split("-")[0];
          for (const action of ["create", "preview", "export", "status", "update"]) assert.ok(first.guidance.includes(prefix + "_" + action));
          assert.ok(!first.guidance.includes(prefix === "art" ? "audio_create" : "art_create"));
        } else {
          assert.doesNotMatch(JSON.stringify(catalog), /video_edit_scene/u);
          assert.match(first.guidance, /visual process.*particles.*snow-globe/u);
          assert.match(first.guidance, /format mp4[\s\S]+video_preview[\s\S]+video_edit_scene[\s\S]+video_export/u);
        }
        assert.equal(first.revision, 18);
        assert.equal((await list({ cursor: "next" })).guidance, undefined);
        const external = await fixture.save();
        await fixture.select(component, external.id);
        assert.equal((await list({ connectionId: external.id })).guidance, undefined);
      } finally { await client.close(); await fixture.close(); }
    });
  }

  await assertContractCase("FR-TOOL-004: trace built-in 3D calls without treating discovery, tool errors or external calls as successful exports", async () => {
    const id = "bundled:3d-creation", component = "3d-creation";
    const bundledServers = bundledMcpSettings().map(server => server.id === id ? { ...server, enabled: true } : server);
    const managed = { async start() {
      return { id, revision: 18, enabled: true, url: "http://127.0.0.1:9000/mcp",
        discovery: { name: "3D", capabilities: { tools: true }, tools: 8 } };
    }, async closeSession() {} };
    const fixture = await setup({ bundledServers, managed });
    const path = "/agent/v1/mcp/live/";
    const call = (name, target = id, revision = 18) => fixture.fetch(path + target + "/call", "task",
      { component, revision, name, arguments: { private: "sensitive-data" } });
    try {
      assert.equal((await fixture.fetch(path + id + "/tools?component=" + component, "task")).statusCode, 200);
      assert.equal((await call("scene_export")).statusCode, 200);
      assert.equal((await call("private-tool")).statusCode, 200);
      const request = fixture.transport.request;
      fixture.transport.request = async () => ({ isError: true, content: [{ type: "text", text: "private-message" }] });
      assert.equal((await call("scene_export")).statusCode, 200);
      fixture.transport.request = request;
      const external = await fixture.save();
      await fixture.select(component, external.id);
      assert.equal((await call("scene_export", external.id, external.revision)).statusCode, 200);
      const events = fixture.diagnostics.filter(event => event.code === "MCP_LIVE_REQUEST_COMPLETED");
      assert.deepEqual(events.map(event => event.stage), ["liveMcp", "liveMcp.scene_export", "liveMcp", "liveMcp.scene_export", "liveMcp"]);
      assert.deepEqual([events[1].counters.toolErrors, events[3].counters.toolErrors], [0, 1]);
      assert.doesNotMatch(JSON.stringify(events), /private-tool|sensitive-data|private-message|sceneInputs|private-image/u);
      const inspected = { mode: "preview", state: "completed", revision: 7, files: ["private-path"],
        views: Array(9).fill("private-view"), reviewMetrics: { triangles: 52, clipped: false, belowGround: false } };
      const status = async (receipt, isError = false, target = id, revision = 18) => {
        fixture.transport.request = async () => ({ isError, content: [{ type: "text", text: JSON.stringify(receipt) }] });
        assert.equal((await call("scene_status", target, revision)).statusCode, 200);
        return fixture.diagnostics.filter(event => event.code === "MCP_LIVE_REQUEST_COMPLETED").at(-1).counters;
      };
      assert.equal((await status(inspected, false, external.id, external.revision)).sceneReviewViews, undefined);
      await fixture.select(component, null);
      assert.equal((await status({ ...inspected, state: "running" })).sceneReviewViews, undefined);
      assert.equal((await status(inspected, true)).sceneReviewViews, undefined);
      assert.equal((await status({ ...inspected, reviewMetrics: undefined })).sceneReviewViews, undefined);
      const review = await status(inspected);
      assert.deepEqual([review.sceneReviewViews, review.sceneRevision, review.sceneExportComplete], [9, 7, undefined]);
      const exported = await status({ mode: "export", state: "completed", revision: 7, files: ["private-path"] });
      assert.deepEqual([exported.sceneExportComplete, exported.sceneRevision, exported.sceneReviewViews], [1, 7, undefined]);
      assert.doesNotMatch(JSON.stringify(fixture.diagnostics), /private-path|private-view|triangles|belowGround/u);
    } finally { await fixture.close(); }
  });

  await assertContractCase("FR-TOOL-004: a transient creative host failure retries startup once, never an effect or a refused operation", async () => {
    const id = "bundled:3d-creation", component = "3d-creation";
    const bundledServers = bundledMcpSettings().map(server => server.id === id ? { ...server, enabled: true } : server);
    let starts = 0, failures = 1, code = "MCP_BUNDLED_PROCESS_EXITED", change;
    const managed = { async start(server) {
      starts++;
      if (change) await change();
      if (failures-- > 0) throw mcpError(code);
      return { id: server, revision: 18, enabled: true, url: "http://127.0.0.1:9000/mcp",
        discovery: { name: "Local 3D", capabilities: { tools: true }, tools: 8 } };
    }, async closeSession() {} };
    const fixture = await setup({ bundledServers, managed });
    const path = "/agent/v1/mcp/live/" + id;
    const call = (name = "scene_export") => fixture.fetch(path + "/call", "task", { component, revision: 18, name, arguments: {} });
    try {
      assert.equal((await call()).statusCode, 200);
      assert.equal(starts, 2);
      assert.equal(fixture.calls.length, 1);
      assert.equal(fixture.diagnostics.filter(entry => entry.code === "MCP_CREATION_START_RETRY").length, 1);
      starts = 0; failures = 3; code = "MCP_BUNDLED_START_FAILED";
      const unavailable = await fixture.fetch(path + "/tools?component=" + component, "task");
      assert.equal(unavailable.headers["x-orchestra-mcp-delivery"], "notDispatched");
      assert.equal(starts, 2);
      for (const [reason, tool] of [["MCP_BUNDLED_PROCESS_EXITED", "scene_request_asset"], ["MCP_BUNDLED_PROCESS_EXITED", "scene_cancel"],
        ["MCP_BUNDLED_RUNTIME_CLOSED", "scene_export"], ["MCP_EXECUTION_AUTHORITY_REQUIRED", "scene_preview"]]) {
        starts = 0; failures = 1; code = reason;
        assert.equal((await call(tool)).json().code, reason);
        assert.equal(starts, 1);
      }
      assert.equal(fixture.calls.length, 1);
      starts = 0; failures = 0; fixture.failure = id;
      const uncertain = await call();
      assert.equal(uncertain.headers["x-orchestra-mcp-delivery"], undefined);
      assert.equal(fixture.calls.length, 2);
      assert.equal(starts, 1);
      const replacement = await fixture.save();
      starts = 0; failures = 1; code = "MCP_BUNDLED_START_TIMEOUT";
      change = () => fixture.select(component, replacement.id);
      assert.equal((await call()).json().code, "MCP_COMPONENT_PROVIDER_CHANGED");
      assert.equal(starts, 1);
      assert.equal(fixture.calls.length, 2);
    } finally { await fixture.close(); }
  });

  await assertContractCase("MEM-103/FR-TOOL-004: retained memory tools identify the selected provider without forwarding a query or note", async () => {
    const fixture = await setup();
    const managedBridge = fixture.bridge;
    fixture.bridge = async (url, init) => ["/agent/v1/corpus/search", "/agent/v1/memory"].includes(new URL(url).pathname)
      ? Response.json({ code: "MCP_MEMORY_PROVIDER_SELECTED" }, { status: 409 }) : managedBridge(url, init);
    const clients = [];
    try {
      const first = await fixture.save();
      const second = await fixture.save("https://other.example.test/mcp");
      await fixture.select("memory", first.id);
      for (const role of ["task", "project", "human", "reader"]) {
        const client = await owned(role, fixture); clients.push(client);
        const read = await client.callTool({ name: "memory_search", arguments: { text: "private example query" } });
        assert.equal(read.isError, true);
        assert.equal(json(read).connectionId, first.id);
        assert.equal(json(read).delivery, "notDispatched");
        if (role === "human" || role === "reader") assert.match(json(read).next, /coordinator/);
        else {
          const write = await client.callTool({ name: "memory_write", arguments: { key: "sample", content: "private example note" } });
          assert.equal(json(write).component, "memory");
          assert.equal(json(write).revision, first.revision);
        }
      }
      assert.equal(fixture.calls.length, 0, "a memory tool with a different schema must not implicitly dispatch user content");
      const client = clients[0];
      const binding = { connectionId: first.id, component: "memory" };
      const schemas = json(await client.callTool({ name: "mcp_tools", arguments: binding }));
      const args = { ...binding, revision: schemas.revision, name: schemas.tools[0].name, arguments: { query: "specific authorized query" } };
      const accepted = await client.callTool({ name: "mcp_call", arguments: args });
      assert.equal(accepted.content[0].text, "effect completed");
      assert.deepEqual(fixture.calls.at(-1).params, { name: "fixture_echo", arguments: args.arguments });
      await fixture.select("memory", second.id);
      const stale = await client.callTool({ name: "mcp_call", arguments: args });
      assert.equal(json(stale).code, "MCP_COMPONENT_PROVIDER_CHANGED");
      assert.equal(fixture.calls.filter(call => call.method === "tools/call").length, 1);
      await fixture.change(second.id, "disable");
      const missing = await client.callTool({ name: "memory_search", arguments: { text: "private example query" } });
      assert.match(json(missing).next, /unavailable/);
    } finally { await Promise.all(clients.map(client => client.close())); await fixture.close(); }
  });
  await assertContractCase("FR-TOOL-004: current component selections replace pinned defaults without relaying stale calls", async () => {
    const fixture = await setup({ bundledServers: bundledMcpSettings() });
    const catalog = async () => (await fixture.fetch("/agent/v1/mcp/configuration", "project")).json().connections;
    const live = async () => (await fixture.fetch("/agent/v1/mcp/live/connections", "task")).json();
    try {
      const slots = MCP_COMPONENTS.map(({ id }) => id);
      const defaults = bundledMcpSettings().filter(server => server.enabled).map(server => server.id);
      for (const [id, name] of [["bundled:video-creation", "video_export"], ["bundled:3d-creation", "scene_export"], ["bundled:art-creation", "art_export"], ["bundled:audio-creation", "audio_export"], ["bundled:studio-creation", "lesson_create"]]) {
        assert.ok(defaults.includes(id), "The built-in creation tools are ready in new projects");
        const active = async () => (await live()).builtinComponents.find(item => item.connectionId === id);
        const { guidance, component } = await active();
        assert.match(guidance, /projectOutput/);
        assert.ok(guidance.includes(name));
        if (component === "3d-creation") assert.match(guidance, /scene_request_asset.*explicit human approval/);
        assert.ok((await catalog()).some(item => item.id === id));
        await fixture.change(id, "disable");
        assert.equal(await active(), undefined);
        assert.ok(!(await catalog()).some(item => item.id === id));
        const denied = await fixture.fetch("/agent/v1/mcp/" + id, "task", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } });
        assert.equal(denied.json().code, "MCP_COMPONENT_PROVIDER_UNAVAILABLE");
        const cached = await fixture.fetch("/agent/v1/mcp/live/" + id + "/call", "task", { component, revision: 1, name, arguments: {} });
        assert.equal(cached.json().code, "MCP_COMPONENT_PROVIDER_UNAVAILABLE");
        assert.equal(fixture.calls.length, 0, "cached native and live tools must not dispatch after an opt-out");
        await fixture.change(id, "enable");
        assert.equal((await active()).component, component);
        fixture.snapshot.forget("project:one"); await fixture.snapshot.start("project:one");
      }
      const first = await fixture.save(), second = await fixture.save("https://other.example.test/mcp");
      const path = "/agent/v1/mcp/live/" + first.id;
      assert.deepEqual((await catalog()).map(entry => entry.id), defaults);
      for (const id of slots) await fixture.select(id, first.id);
      assert.deepEqual(await catalog(), [], "native descriptors stay pinned and replaced builtins are hidden");
      assert.deepEqual((await live()).connections.find(entry => entry.id === first.id).components, slots);
      for (const id of defaults) {
        const cached = await fixture.fetch("/agent/v1/mcp/" + id, "task", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "OldTool", arguments: {} } });
        assert.equal(cached.json().code, "MCP_COMPONENT_PROVIDER_CHANGED", "cached tools cannot launch the replaced bundled server");
      }
      assert.equal((await fixture.fetch(path + "/tools?component=memory", "task")).statusCode, 200);
      assert.equal((await fixture.fetch(path + "/tools?component=bogus", "task")).statusCode, 400);
      await fixture.select("memory", second.id);
      const before = fixture.calls.length;
      const stale = await fixture.fetch(path + "/call", "task", { component: "memory", revision: 1, name: "fixture_echo", arguments: {} });
      assert.equal(stale.json().code, "MCP_COMPONENT_PROVIDER_CHANGED");
      assert.equal(fixture.calls.length, before, "the old connection is still enabled but cannot service a stale role-scoped call");
      await fixture.change(second.id, "disable");
      assert.deepEqual((await live()).unavailableComponents, [{ component: "memory", connectionId: second.id }]);
      await fixture.change(second.id, "delete");
      assert.deepEqual((await live()).unavailableComponents, [{ component: "memory", connectionId: second.id }]);
      const missing = await fixture.fetch("/agent/v1/mcp/live/" + second.id + "/tools?component=memory", "task");
      assert.equal(missing.json().code, "MCP_COMPONENT_PROVIDER_UNAVAILABLE");
      for (const slot of slots) await fixture.select(slot, null);
      assert.deepEqual((await catalog()).map(entry => entry.id), defaults);
      assert.equal((await live()).unavailableComponents, undefined);
    } finally { await fixture.close(); }
  });
  await assertContractCase("FR-TOOL-004: a native session opened with an override can invoke a restored builtin through its existing live tools", async () => {
    const launches = [];
    const supervisor = new DesktopControlSupervisor();
    const desktop = { supervisor, owner: async id => ({ attemptId: "attempt:" + id, agentId: id, taskTitle: id, validate: async () => undefined }) };
    let failLaunch = false;
    const managed = { async start(id, context) {
      launches.push({ id, context: structuredClone(context) });
      if (failLaunch) throw mcpError("MCP_BUNDLED_START_TIMEOUT", 503);
      return { id, revision: 18, enabled: true, url: "http://127.0.0.1:9000/mcp",
        discovery: { name: "Fixture desktop", capabilities: { tools: true }, tools: 2 } };
    }, async closeSession() {} };
    const fixture = await setup({ bundledServers: bundledMcpSettings(), managed, desktop });
    let client;
    try {
      const external = await fixture.save(), component = "desktop", id = "bundled:windows-mcp";
      await fixture.select(component, external.id);
      fixture.snapshot.forget("project:one"); await fixture.snapshot.start("project:one");
      const pinnedVersion = (await fixture.snapshot.get("project:one")).version;
      assert.ok(!(await fixture.fetch("/agent/v1/mcp/configuration", "task")).json().connections.some(e => e.id === id));
      client = await owned("task", fixture);
      const nativeTools = (await client.listTools()).tools.map(tool => tool.name);
      await fixture.select(component, null);
      const catalog = json(await client.callTool({ name: "mcp_connections", arguments: {} }));
      assert.ok(catalog.builtinComponents.some(entry => entry.component === component && entry.connectionId === id));
      assert.equal(launches.length, 0, "enumerating restored choices never starts a process");
      const path = "/agent/v1/mcp/live/" + id;
      const list = json(await client.callTool({ name: "mcp_tools", arguments: { connectionId: id, component } }));
      assert.equal(list.revision, 18);
      const tool = { component, revision: 18, name: "fixture_echo", arguments: {} };
      const call = () => fixture.fetch(path + "/call", "task", tool);
      const restored = await client.callTool({ name: "mcp_call", arguments: { connectionId: id, ...tool } });
      assert.equal(restored.content[0].text, "effect completed");
      assert.equal(supervisor.observe().controller.agentId, "task");
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), nativeTools);
      assert.ok(launches.every(start => start.id === id && start.context.configurationVersion === pinnedVersion));
      assert.equal(fixture.calls.at(-1).connection.id, id);
      assert.equal(fixture.calls.at(-1).context.runtimeSessionId, "task:mcp:" + nonce("task"));
      assert.equal((await fixture.fetch(path + "/tools?component=memory", "task")).json().code, "MCP_COMPONENT_PROVIDER_CHANGED");
      await fixture.select(component, external.id);
      const previous = launches.length;
      assert.equal((await call()).json().code, "MCP_COMPONENT_PROVIDER_CHANGED");
      assert.equal(launches.length, previous, "a stale restored handle cannot even launch the builtin");
      await fixture.select(component, null);
      failLaunch = true;
      const refused = await call();
      assert.equal(refused.statusCode, 503);
      assert.equal(refused.headers["x-orchestra-mcp-delivery"], "notDispatched");
      const viaClient = () => client.callTool({ name: "mcp_call", arguments: { connectionId: id, ...tool } });
      assert.equal(json(await viaClient()).delivery, "notDispatched");
      failLaunch = false;
      fixture.failure = id;
      const unknown = await call();
      assert.equal(unknown.headers["x-orchestra-mcp-delivery"], undefined, "a failure from the upstream cannot claim it did not run");
      assert.equal(json(await viaClient()).delivery, "unknown");
    } finally { await supervisor.stop(); await client?.close(); await fixture.close(); }
  });
  await assertContractCase("FR-TOOL-004: replacement desktop calls from both agent roles use the same lease as retained native tools", async () => {
    const supervisor = new DesktopControlSupervisor();
    const desktop = { supervisor, owner: async id => ({ attemptId: "attempt:" + id, agentId: id, taskTitle: id, validate: async () => undefined }) };
    const fixture = await setup({ desktop });
    try {
      const connection = await fixture.save();
      fixture.snapshot.forget("project:one"); await fixture.snapshot.start("project:one");
      await fixture.select("desktop", connection.id);
      const livePath = "/agent/v1/mcp/live/" + connection.id;
      const nativePath = "/agent/v1/mcp/" + connection.id;
      const call = () => ({ component: "desktop", revision: 1, name: "fixture_echo", arguments: {} });
      const release = role => fixture.server.inject({ method: "POST", url: "/agent/v1/desktop/release", payload: {},
        headers: { authorization: "Bearer " + role } });
      assert.equal((await fixture.fetch(livePath + "/tools?component=desktop", "project")).statusCode, 200);
      assert.equal(supervisor.observe().state, "free");
      assert.equal((await fixture.fetch(livePath + "/call", "task", call())).statusCode, 200);
      assert.equal(supervisor.observe().controller.agentId, "task");
      const nativeBody = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fixture_echo", arguments: {} } };
      const waiting = Promise.resolve(fixture.fetch(nativePath, "project", nativeBody));
      for (let i = 0; i < 100 && supervisor.observe().waiters === 0; i++) await new Promise(done => setTimeout(done, 5));
      assert.equal(supervisor.observe().waiters, 1);
      assert.equal(fixture.calls.filter(call => call.method === "tools/call").length, 1);
      await release("task");
      assert.equal((await waiting).statusCode, 200);
      assert.equal(supervisor.observe().controller.agentId, "project");
      const stale = Promise.resolve(fixture.fetch(livePath + "/call", "task", call()));
      for (let i = 0; i < 100 && supervisor.observe().waiters === 0; i++) await new Promise(done => setTimeout(done, 5));
      assert.equal(supervisor.observe().waiters, 1);
      await fixture.select("desktop", null);
      await release("project");
      assert.equal((await stale).json().code, "MCP_COMPONENT_PROVIDER_CHANGED", "queued call rechecks its provider before dispatch");
      assert.equal(fixture.calls.filter(call => call.method === "tools/call").length, 2);
      assert.equal(supervisor.observe().state, "free");
    } finally { await supervisor.stop(); await fixture.close(); }
  });
  await assertContractCase("FR-TOOL-004/FR-RUNTIME-008: the same Manager/subagent native sessions discover and call new saved servers", async () => {
    const fixture = await setup(); const clients = [];
    try {
      for (const role of ["project", "task", "human", "reader"]) clients.push({ role, client: await owned(role, fixture) });
      const nativeCatalogs = await Promise.all(clients.map(async ({ client }) => {
        const { tools } = await client.listTools();
        const listing = tools.find(tool => tool.name === "mcp_tools");
        assert.equal(listing.inputSchema.properties.expanded.type, "boolean");
        assert.match(listing.description, /expanded:true/u);
        return tools.map(tool => tool.name);
      }));
      for (const names of nativeCatalogs) { assert.ok(names.includes("mcp_connections")); assert.ok(names.includes("mcp_tools")); }
      assert.equal(nativeCatalogs[2].includes("mcp_call"), false); assert.equal(nativeCatalogs[3].includes("mcp_call"), false);
      for (const { client } of clients) assert.equal(json(await client.callTool({ name: "mcp_connections", arguments: {} })).connections.length, 0);
      const connection = await fixture.save();
      assert.equal((await fixture.snapshot.get("project:one")).connections.length, 0, "initial native descriptors remain frozen");
      for (const { role, client } of clients) {
        const before = nativeCatalogs[clients.findIndex(entry => entry.client === client)];
        assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), before, "provider tool schemas did not change");
        const listed = json(await client.callTool({ name: "mcp_connections", arguments: {} }));
        assert.deepEqual(listed.connections.map(entry => entry.id), [connection.id]);
        assert.ok(!JSON.stringify(listed).includes("https://")); assert.ok(!JSON.stringify(listed).includes("credentialRef"));
        const tools = json(await client.callTool({ name: "mcp_tools", arguments: { connectionId: connection.id } }));
        assert.equal(tools.revision, 1); assert.ok(tools.tools.some(tool => tool.name === "fixture_echo"));
        assert.ok(tools.tools.some(tool => tool.name === "orchestra_connection_skills_list"));
        if (role === "project" || role === "task") {
          const result = await client.callTool({ name: "mcp_call", arguments: { connectionId: connection.id, revision: tools.revision, name: "fixture_echo", arguments: { role } } });
          assert.equal(result.isError, undefined); assert.equal(result.content[0].text, "effect completed");
        }
      }
      assert.equal(fixture.calls.filter(call => call.method === "tools/call").length, 2);
      assert.equal(new Set(fixture.calls.map(call => call.context.runtimeSessionId)).size, 4, "host sessions stay isolated");
      assert.equal(fixture.transport.calls.filter(call => call.operation === "closeSession" || call.operation === "close").length, 0);
      for (const { role } of clients) await fixture.server.inject({ method: "DELETE", url: "/agent/v1/mcp/configuration", headers: {
        authorization: `Bearer ${role}`, "x-orchestra-mcp-runtime-session": nonce(role) } });
      assert.deepEqual(fixture.closed, clients.map(({ role }) => `${role}:mcp:${nonce(role)}`), "existing host cleanup owns every live session identity");
      for (const role of ["project", "task", "human"]) {
        const controller = createPublicCommentaryController({ role: role === "task" ? "consultant" : "manager", sessionKind: role === "human" ? "human" : "project" });
        const permission = name => ({ raw: { toolCall: { title: `mcp__orchestra__${name}`, rawInput: { server: "orchestra", tool: name } } } });
        assert.deepEqual(await controller.decidePermission(permission("mcp_connections")), { outcome: "allow_once" });
        assert.deepEqual(await controller.decidePermission(permission("mcp_call")), { outcome: role === "human" ? "reject_once" : "allow_once" });
      }
    } finally { await Promise.all(clients.map(({ client }) => client.close())); await fixture.close(); }
  });
  await assertContractCase("NFR-REL-001/NFR-SEC-001: saved changes fence new calls without cancelling, replaying or redirecting active effects", async () => {
    const fixture = await setup();
    try {
      const first = await fixture.save(); const entered = Promise.withResolvers(), release = Promise.withResolvers();
      fixture.snapshot.forget("project:one"); await fixture.snapshot.start("project:one");
      fixture.hold = { entered, release };
      const running = fixture.fetch("/agent/v1/mcp/live/" + first.id + "/call", "task", { revision: 1, name: "slow_effect", arguments: { preserve: true } });
      await entered.promise;
      await fixture.save("https://second.example.test/mcp");
      const old = await fixture.fetch(`/agent/v1/mcp/live/${first.id}/call`, "project", { revision: 1, name: "fixture_echo", arguments: {} });
      assert.equal(old.statusCode, 200, "unrelated Settings edits do not invalidate the selected connection");
      assert.equal(fixture.calls.at(-1).context.configurationVersion, 1, "unrelated saves keep the selected server's protocol session version");
      await fixture.save("https://rotated.example.test/mcp", first.id);
      const callsBefore = fixture.calls.length;
      assert.equal((await fixture.fetch(`/agent/v1/mcp/live/${first.id}/call`, "task", { revision: 1, name: "fixture_echo", arguments: {} })).statusCode, 409);
      assert.equal(fixture.calls.length, callsBefore, "a stale schema cannot dispatch to the replacement endpoint");
      const direct = await fixture.fetch(`/agent/v1/mcp/${first.id}`, "project", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fixture_echo", arguments: {} } });
      assert.equal(direct.json().code, "MCP_CONNECTION_CHANGED");
      assert.equal(fixture.calls.length, callsBefore, "old direct descriptors do not silently retarget rotated connections");
      const current = await fixture.fetch(`/agent/v1/mcp/live/${first.id}/tools`, "project"); assert.equal(current.json().revision, 2);
      assert.equal((await fixture.fetch(`/agent/v1/mcp/live/${first.id}/call`, "task", { revision: 2, name: "fixture_echo", arguments: {} })).statusCode, 200);
      assert.equal(fixture.calls.at(-1).connection.url, "https://rotated.example.test/mcp");
      assert.equal(fixture.calls.at(-1).context.configurationVersion, 2, "rotating the selected binding rotates its protocol session");
      await fixture.change(first.id, "disable");
      assert.equal((await fixture.fetch(`/agent/v1/mcp/live/${first.id}/call`, "task", { revision: 2, name: "fixture_echo", arguments: {} })).statusCode, 404);
      await fixture.change(first.id, "delete");
      assert.equal((await fixture.fetch(`/agent/v1/mcp/live/${first.id}/tools`, "project")).statusCode, 404);
      release.resolve(); assert.equal((await running).statusCode, 200);
      assert.equal(fixture.calls.filter(call => call.params.name === "slow_effect").length, 1);
      assert.equal(fixture.calls[0].connection.url, "https://first.example.test/mcp", "pending call kept its captured binding");
      assert.equal(fixture.calls[0].signal.aborted, false);
      assert.equal(fixture.calls[0].connection.revision, 1);
      const traces = JSON.stringify(fixture.diagnostics); for (const forbidden of ["https://", "preserve", "slow_effect", "workspaceRoot", "private-workspace"]) assert.equal(traces.includes(forbidden), false);
      assert.ok(fixture.diagnostics.some(entry => entry.counters.connectionRevision === 2));
    } finally { fixture.hold?.release.resolve(); await fixture.close(); }
  });
  await assertContractCase("FR-TOOL-001/NFR-SEC-001: latest catalog retains authority, bounds, failure isolation and unknown-outcome semantics", async () => {
    const fixture = await setup();
    try {
      const saved = await fixture.save(); const path = `/agent/v1/mcp/live/${saved.id}`;
      for (const role of ["human", "reader", "preparing", "foreign"]) {
        const denied = await fixture.fetch(path + "/call", role, { revision: 1, name: "fixture_echo", arguments: {} });
        assert.ok(denied.statusCode >= 400, role);
      }
      assert.equal(fixture.calls.length, 0);
      assert.equal((await fixture.fetch("/agent/v1/mcp/live/connections", "reader")).statusCode, 200);
      for (const body of [{ revision: 0, name: "fixture_echo", arguments: {} }, { revision: 1, name: "fixture_echo", arguments: {}, url: "https://other.test" }, { revision: 1, name: "fixture_echo", arguments: [] }]) {
        assert.equal((await fixture.fetch(path + "/call", "project", body)).statusCode, 400);
      }
      const other = await fixture.save("https://healthy.example.test/mcp");
      fixture.failure = saved.id;
      const unavailable = await fixture.fetch(path + "/tools", "project");
      assert.equal(unavailable.statusCode, 503); assert.equal(unavailable.json().code, "MCP_CONNECTION_UNAVAILABLE");
      assert.equal((await fixture.fetch(`/agent/v1/mcp/live/${other.id}/tools`, "project")).statusCode, 200, "one unavailable endpoint does not block another");
      fixture.failure = false;
      assert.equal((await fixture.fetch(path + "/tools", "project")).statusCode, 200);
      let requests = 0;
      let dispatched;
      const options = { base: "http://127.0.0.1:1", token: "fixture", runtimeSession: "f".repeat(32), requestId: "native-call:one", fetchImpl: async (_url, init) => { dispatched = init.body; requests++; throw new Error("provider-private-error"); } };
      const result = await liveMcpToolResult("call", { connectionId: saved.id, revision: 1, name: "fixture_echo", arguments: {} }, options);
      assert.equal(requests, 1); assert.equal(json(result).delivery, "unknown"); assert.equal(JSON.stringify(result).includes("provider-private-error"), false);
      const identity = mcpToolRequestIdentity(path + "/call", "POST", Buffer.from(dispatched), { tenantId: "tenant:one", projectId: "project:one", taskId: "task:one", attemptId: "attempt:one", workReceiptId: "receipt:one" });
      assert.equal(identity.kind, "mcpTool"); assert.match(identity.requestIdentityHash, /^[a-f0-9]{64}$/u);
      assert.equal(JSON.stringify(identity).includes("fixture_echo"), false);
      const firstProtocolId = JSON.parse(dispatched).id;
      let replacementProtocolId;
      const replacement = await liveMcpToolResult("call", { connectionId: saved.id, revision: 1, name: "fixture_echo", arguments: {} }, { ...options,
        runtimeSession: "e".repeat(32), fetchImpl: async (_url, init) => { replacementProtocolId = JSON.parse(init.body).id; return Response.json({ content: [] }); } });
      assert.deepEqual(replacement, { content: [] });
      assert.notEqual(replacementProtocolId, firstProtocolId, "replacement hosts cannot collide with an older native request counter");
      assert.equal(json(await liveMcpToolResult("tools", { connectionId: saved.id }, options)).delivery, "notDispatched");
      const oversized = await liveMcpToolResult("call", { connectionId: saved.id, revision: 1, name: "fixture_echo", arguments: {} }, { ...options,
        environment: { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ liveMcpResponseBytes: 1024 * 1024 }) }, fetchImpl: async () => Response.json({ content: [{ type: "text", text: "x".repeat(1024 * 1024) }] }) });
      assert.equal(json(oversized).code, "MCP_RESPONSE_LIMIT"); assert.equal(json(oversized).delivery, "unknown");
      assert.equal(isMcpReadOrLifecycleRequest("/agent/v1/mcp/live/connections", "GET"), true);
      assert.equal(isMcpReadOrLifecycleRequest(path + "/tools", "GET"), true);
      assert.equal(isMcpReadOrLifecycleRequest(path + "/call", "POST", Buffer.from("{}")), false, "an external effect is never classified as a read");
    } finally { await fixture.close(); }
  });
  await assertContractCase("NFR-REL-001: caller cancellation aborts only its live MCP request and never replays it", async () => {
    const fixture = await setup(); const entered = Promise.withResolvers(), release = Promise.withResolvers();
    fixture.hold = { entered, release };
    try {
      const saved = await fixture.save(); const base = await fixture.server.listen({ host: "127.0.0.1", port: 0 });
      const abort = new AbortController();
      const result = liveMcpToolResult("call", { connectionId: saved.id, revision: 1, name: "slow_effect", arguments: {} },
        { base, token: "task", runtimeSession: nonce("task"), requestId: "cancelled-native-call", signal: abort.signal });
      await entered.promise;
      const cancelled = Promise.withResolvers(); const signal = fixture.calls[0].signal;
      if (signal.aborted) cancelled.resolve(); else signal.addEventListener("abort", cancelled.resolve, { once: true });
      abort.abort(); assert.equal(json(await result).delivery, "unknown"); await cancelled.promise;
      release.resolve(); assert.equal(fixture.calls.length, 1);
    } finally { release.resolve(); await fixture.close(); }
  });
  await assertContractCase("FR-TOOL-004/NFR-REL-001: unrelated saved connections preserve real SDK upstream workspace state", async () => {
    const fixture = await setup(); let starts = 0; const workspaces = new Map();
    const sdk = new HttpMcpClient({ now: () => 1000, fetch: async (_url, init) => {
      if (init.method === "GET") return new Response(null, { status: 405 });
      const headers = new Headers(init.headers), session = headers.get("mcp-session-id");
      if (init.method === "DELETE") { workspaces.delete(session); return new Response(null, { status: 200 }); }
      const message = JSON.parse(init.body);
      if (message.method.startsWith("notifications/")) return new Response(null, { status: 202 });
      let result; let created;
      if (message.method === "initialize") {
        created = `upstream-${++starts}`; workspaces.set(created, "unselected");
        result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "stateful-fixture", version: "1" } };
      } else if (message.method === "tools/call") {
        if (message.params.name === "set_workspace") workspaces.set(session, message.params.arguments.workspace);
        result = { content: [{ type: "text", text: workspaces.get(session) }] };
      } else result = { tools: [] };
      return Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers: created ? { "mcp-session-id": created } : {} });
    } });
    fixture.transport.request = (...args) => sdk.request(...args);
    try {
      const first = await fixture.save(); const path = `/agent/v1/mcp/live/${first.id}/call`;
      const set = await fixture.fetch(path, "task", { revision: 1, name: "set_workspace", arguments: { workspace: "chosen-workspace" } });
      assert.equal(set.json().content[0].text, "chosen-workspace");
      await fixture.save("https://unrelated.example.test/mcp");
      const read = await fixture.fetch(path, "task", { revision: 1, name: "read_workspace", arguments: {} });
      assert.equal(read.json().content[0].text, "chosen-workspace"); assert.equal(starts, 1, "no replacement SDK session after unrelated save");
      await fixture.save("https://rotated.example.test/mcp", first.id);
      const rotated = await fixture.fetch(path, "task", { revision: 2, name: "read_workspace", arguments: {} });
      assert.equal(rotated.json().content[0].text, "unselected"); assert.equal(starts, 2);
    } finally { await sdk.close(); await fixture.close(); }
  });
}

const json = result => JSON.parse(result.content[0].text);
const nonce = role => String(["project", "task", "human", "reader", "foreign", "preparing"].indexOf(role) + 1).repeat(32);
async function setup({ desktop, bundledServers, managed } = {}) {
  const authority = { tenantId: "tenant:one", subjectId: "human:one", correlationId: "fixture" };
  const transport = new FakeMcpConnections(), calls = [], diagnostics = []; let serial = 0;
  const settings = new McpConnectionService({ events: new FakeEventStore(), connections: transport, bundledServers, ids: { nextId: () => `connection:${++serial}` }, clock: { now: () => "2026-11-09T20:00:00.000Z" } });
  const snapshot = new McpProjectBindings(settings, authority); await snapshot.start("project:one");
  const fixture = { transport, calls, diagnostics, snapshot, closed: [], hold: undefined, failure: false };
  transport.closeSession = async session => { fixture.closed.push(session); };
  transport.request = async (connection, context, method, params, signal) => {
    calls.push({ connection: structuredClone(connection), context: structuredClone(context), method, params, signal });
    if (fixture.failure === true || fixture.failure === connection.id) throw mcpError("MCP_CONNECTION_UNAVAILABLE");
    if (params.name === "slow_effect") { fixture.hold.entered.resolve(); await fixture.hold.release.promise; }
    return method === "tools/list" ? { tools: [{ name: "fixture_echo", inputSchema: { type: "object" } }, { name: "orchestra_connection_skills_list", inputSchema: { type: "object" } }], revision: 999 }
      : { content: [{ type: "text", text: "effect completed" }] };
  };
  const configuration = async subject => { if (subject.tenantId !== authority.tenantId) throw mcpError("MCP_AUTHORITY_REQUIRED", 403); return { projectId: "project:one", configuration: await settings.load(authority) }; };
  const routeDependencies = { managed, configuration: async () => ({ projectId: "project:one", configuration: await snapshot.get("project:one") }), liveConfiguration: configuration,
    execution: async (subject, _id, method) => {
      if (subject.tenantId !== authority.tenantId || method === "tools/call" && ["human", "reader", "preparing"].includes(subject.subjectId)) throw mcpError("MCP_EXECUTION_AUTHORITY_REQUIRED", 403);
      return { projectId: "project:one", correlationId: "fixture", workspaceRoot: "private-workspace",
        ...(_id === "bundled:3d-creation" && { sceneInputs: [{ path: "private-image" }] }) };
    }, connections: transport, diagnostics: { async record(entry) { diagnostics.push(entry); } }, gateway: { async handle(_req, response, body, input) {
      try { const result = await input.execute(body.method, body.params ?? {}, new AbortController().signal); response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(result)); }
      catch (error) { response.writeHead(error.statusCode ?? 500, { "Content-Type": "application/json" }); response.end(JSON.stringify({ code: error.orchestraReasonCode })); }
    } }, desktop: desktop ?? { supervisor: {}, owner: async () => { throw new Error("desktop must not be used"); } } };
  const server = await buildHttpServer({ authenticator: { async authenticate(request) {
    const role = request.authorizationHeader?.replace("Bearer ", "");
    return role ? { status: "authenticated", subject: { tenantId: role === "foreign" ? "tenant:other" : authority.tenantId, subjectId: role,
      method: role === "reader" ? "agentRead" : "agentAttempt" } } : { status: "denied" };
  } }, requestIds: { nextId: () => "request:live" }, correlationIds: { nextId: () => "correlation:live" },
    registerRoutes: app => registerMcpAgentRoutes(app, routeDependencies) });
  fixture.server = server;
  fixture.fetch = (url, role, body) => {
    let payload = body;
    if (body && url.endsWith("/call") && body.jsonrpc === undefined) {
      const { revision, name, arguments: args, component, ...rest } = body;
      payload = { jsonrpc: "2.0", id: "fixture-native-call", method: "tools/call", revision, ...(component === undefined ? {} : { component }), params: { name, arguments: args }, ...rest };
    }
    return server.inject({ method: body === undefined ? "GET" : "POST", url,
      headers: { authorization: `Bearer ${role}`, "x-orchestra-mcp-runtime-session": nonce(role) }, ...(body === undefined ? {} : { payload }) });
  };
  fixture.bridge = async (url, init) => { const response = await server.inject({ method: init.method, url: new URL(url).pathname + new URL(url).search, headers: init.headers, ...(init.body === undefined ? {} : { payload: init.body }) }); return new Response(response.body, { status: response.statusCode, headers: response.headers }); };
  fixture.save = async (url = "https://first.example.test/mcp", id) => { const state = await settings.load(authority); const result = await settings.save({ expectedVersion: state.version, idempotencyKey: `save:${serial}:${state.version}`, idempotencyFingerprint: url, url, enabled: true, ...(id ? { id } : {}) }, authority); return result.connections.find(entry => entry.url === url); };
  fixture.select = async (componentId, connectionId) => {
    const state = await settings.load(authority);
    return settings.setComponentProvider({ componentId, connectionId, expectedVersion: state.version,
      idempotencyKey: "select:" + state.version, idempotencyFingerprint: JSON.stringify([componentId, connectionId]) }, authority);
  };
  fixture.change = async (id, action) => { const state = await settings.load(authority); return settings.change({ id, action, expectedVersion: state.version, idempotencyKey: `${action}:${state.version}`, idempotencyFingerprint: action }, authority); };
  fixture.close = () => server.close(); return fixture;
}

async function owned(role, fixture) {
  const keys = ["ORCHESTRA_AGENT_BRIDGE_URL", "ORCHESTRA_AGENT_BRIDGE_TOKEN", "ORCHESTRA_AGENT_BRIDGE_ROLE", "ORCHESTRA_MANAGER_COMMANDS", "ORCHESTRA_MANAGER_SESSION_KIND"];
  const saved = keys.map(key => process.env[key]);
  Object.assign(process.env, { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: role,
    ORCHESTRA_AGENT_BRIDGE_ROLE: role === "task" ? "consultant" : role === "reader" ? "reader" : "manager", ORCHESTRA_MANAGER_COMMANDS: "1", ORCHESTRA_MANAGER_SESSION_KIND: role === "human" ? "human" : "project" });
  try {
    const server = createOrchestraMcpServer({ runtimeSession: nonce(role), fetchImpl: fixture.bridge });
    const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: `retained-${role}`, version: "1" });
    await server.connect(b); await client.connect(a); return client;
  } finally { keys.forEach((key, index) => saved[index] === undefined ? delete process.env[key] : process.env[key] = saved[index]); }
}
