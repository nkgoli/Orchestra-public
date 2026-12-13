/** In-process Orchestra bridge to real, authenticated, packaged MCP children. No app, account or live project is used. */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { bundledMcpSettings } from "@orchestra/schemas/wire/mcp";
import { buildHttpServer } from "../../service/dist/transport/index.js";
import { registerLiveMcpRoutes } from "../../service/dist/transport/mcp-live-routes.js";
import { HttpMcpClient } from "../../service/dist/infrastructure/runtime/http-mcp-client.js";

/** Exercise the same discovery, schema and call flow as a local Task. Only fixture services hold the test credentials. */
export async function withCreativeFixture(work, servers = ["bundled:art-creation", "bundled:audio-creation"], videoInputs = []) {
  const root = resolve(import.meta.dirname, "../..");
  const runtimeRoot = join(root, "app/src-tauri/resources/agent-runtime");
  const { liveMcpToolResult } = await import(pathToFileURL(join(runtimeRoot, "mcp-connections.mjs")));
  const { launchManagedMcp } = await import(pathToFileURL(join(runtimeRoot, "orchestra-runtime-host/managed-mcp-launch.js")));
  const staging = join(root, "service/.live-evidence");
  await mkdir(staging, { recursive: true });
  const run = await mkdtemp(join(staging, "village-"));
  const output = join(run, "task", "output");
  await mkdir(output, { recursive: true });
  const runtimeSession = randomBytes(16).toString("hex");
  const token = randomBytes(32).toString("hex");
  const execution = { projectId: "village", workspaceRoot: output, workItemId: "task:winter", attemptId: "attempt:one", correlationId: "fixture" };
  const subject = { subjectId: "task", tenantId: "local", method: "agentAttempt" };
  const allowed = new Set(servers);
  const configuration = { version: 1, connections: [], bundledServers: bundledMcpSettings().map(s => ({ ...s, enabled: allowed.has(s.id) })) };
  const children = [], client = new HttpMcpClient(), sessions = new Map(), stages = [];
  async function openBuiltin(_, id) {
    assert.ok(allowed.has(id));
    if (sessions.has(id)) return sessions.get(id);
    const bearerToken = randomBytes(32).toString("hex");
    const { child, url } = await launchManagedMcp({ id, bearerToken, runtimeRoot, videoInputs,
      stateRoot: join(run, id.split(":")[1]), temporaryRoot: join(run, "scratch"), workspaceRoot: output, hasWorkspaceRoot: true });
    children.push(child);
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    const binding = { id, url, runtimeAuthorization: "Bearer " + bearerToken };
    const discovery = await client.discover(binding, { ...execution, runtimeSessionId: "fixture", configurationVersion: 1 });
    const session = { connection: { ...binding, discovery, enabled: true, revision: 1 }, configurationVersion: 1 };
    sessions.set(id, session);
    return session;
  }
  const server = await buildHttpServer({
    authenticator: { async authenticate(request) {
      return request.authorizationHeader === "Bearer " + token ? { status: "authenticated", subject } : { status: "denied" };
    } },
    requestIds: { nextId: randomUUID }, correlationIds: { nextId: randomUUID },
    registerRoutes: app => registerLiveMcpRoutes(app, {
      configuration: async () => ({ configuration, projectId: execution.projectId }),
      execution: async () => execution, connections: client, openBuiltin,
      diagnostics: { async record(entry) { stages.push(entry.stage); } },
      desktopCall: () => assert.fail("Local creation must not take desktop control"),
    }),
  });
  const fetchImpl = async (url, init) => {
    const response = await server.inject({ method: init.method, url: url.pathname + url.search, headers: init.headers,
      ...(init.body && { payload: init.body }) });
    return new Response(response.body, { status: response.statusCode, headers: response.headers });
  };
  async function mcp(action, input = {}) {
    const result = await liveMcpToolResult(action, input, { base: "http://127.0.0.1", token, requestId: randomUUID(), runtimeSession, fetchImpl });
    const value = JSON.parse(result.content[0].text);
    assert.ok(!result.isError, [value.code, value.message].filter(Boolean).join(" ") || "Tool failed");
    return result.content[1] ? { ...value, preview: result.content[1] } : value;
  }
  try {
    return await work({ mcp, run, output, stages });
  } finally {
    await server.close();
    await client.close();
    for (const child of children) child.kill();
  }
}
