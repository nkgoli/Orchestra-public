/** Start authenticated loopback HTTP endpoints for Orchestra-owned MCP tools and attach the fixed project MCP snapshot. External connections use the bridge proxy and its current attempt authority. */
import { runtimeGitHubServers } from "./runtime-github-server.js";
import { createServer } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createGitHubMcpServer } from "./github-mcp-relay.js";
import { CommandSessions } from "./command-sessions.js";
import { createCommandMcpServer } from "./command-mcp-server.js";
import { runtimeLimits } from "./runtime-limits.js";
import { emitMcpCallTrace, mcpTraceCallId, MCP_CALL_TRACE_HEADER } from "./mcp-call-trace.js";

const MAX_DISCOVERED_TOOLS = 256;
const MAX_TOOL_NAME_LENGTH = 256;
const MCP_RUNTIME_SESSION_HEADER = "X-Orchestra-MCP-Runtime-Session";

/** Native HTTP endpoints for owned tools plus the project's fixed MCP snapshot. */
export async function startRuntimeMcp({
  runtimeRoot,
  environment = process.env,
  fetchImpl = fetch,
  createCommands = options => new CommandSessions(options),
  onTrace,
  gitInspector,
}) {
  const bridgeUrl = environment.ORCHESTRA_AGENT_BRIDGE_URL;
  const bridgeToken = environment.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  const humanSession = environment.ORCHESTRA_AGENT_BRIDGE_ROLE === "manager" && environment.ORCHESTRA_MANAGER_SESSION_KIND === "human";
  const bridge = bridgeUrl && bridgeToken ? new URL(bridgeUrl) : undefined;
  if (
    bridge &&
    (bridge.protocol !== "http:" ||
      bridge.hostname !== "127.0.0.1" ||
      !bridge.port ||
      bridge.username ||
      bridge.password)
  )
    throw new Error("MCP_BRIDGE_INVALID");
  // A replacement host can overlap the process it supersedes. Give each host
  // its own MCP lifecycle binding so the older host's cleanup cannot close the
  // newer host's protocol sessions or bundled child processes.
  const runtimeSession = randomBytes(16).toString("hex");
  const bridgeHeaders = {
    Authorization: `Bearer ${bridgeToken}`,
    [MCP_RUNTIME_SESSION_HEADER]: runtimeSession,
  };
  // ADR-254: MCP servers are tools, never a gate on ACP. A catalog that cannot
  // be read (unreachable, rejected or malformed) leaves the owned tools in
  // place; affected tool calls fail on their own and a later session start may
  // refresh the catalog.
  let configuration = { version: 0, connections: [] };
  let configurationState = { state: bridge ? "available" : "notConfigured" };
  // The human session uses its owned read/forward tools. Project server discovery belongs to the coordinator.
  if (bridge && !humanSession) {
    try {
      configuration = await readProjectConfiguration(bridge, bridgeHeaders, fetchImpl);
    } catch (error) {
      configurationState = { state: "unavailable", reasonCode: error?.message ?? "MCP_CONFIGURATION_UNAVAILABLE" };
    }
  }
  const { createOrchestraMcpServer } = await import(
    pathToFileURL(path.join(runtimeRoot, "public-commentary-server.mjs")).href
  );
  const limits = runtimeLimits(environment);
  const commands = !humanSession && environment.ORCHESTRA_ACP_WORKSPACE_ACCESS === "readWrite" &&
    environment.ORCHESTRA_ACP_STATE_DIR && environment.ORCHESTRA_ACP_DEFAULT_CWD
    ? createCommands({ root: path.join(environment.ORCHESTRA_ACP_STATE_DIR, "commands"),
      cwd: environment.ORCHESTRA_ACP_DEFAULT_CWD, environment, limits }) : undefined;
  const factories = new Map([
    // ADR-410: a desktop the session takes is bound to this host's lifecycle, so the host's closing gives it up.
    ["/orchestra", tracing => createOrchestraMcpServer({ runtimeSession, gitInspector, ...tracing })],
    ...(commands ? [["/commands", () => createCommandMcpServer(commands, limits)]] : []),
    ...(bridge && !humanSession && environment.ORCHESTRA_AGENT_BRIDGE_ROLE !== "reader"
      ? [["/github", () => createGitHubMcpServer({ environment, fetchImpl })]]
      : []),
  ]);
  // ACP adapters receive only random-token loopback descriptors. The relay
  // retains bridge credentials and the host-lifecycle nonce.
  const bridgeRoutes = new Map();
  const token = randomBytes(32).toString("hex");
  const active = new Set();
  const requests = new Map();
  const traces = new Map();
  const http = createServer((request, response) => {
    /** Terminate a rejected HTTP request without replacing headers already sent by the transport. */
    const fail = (status) => {
      if (!response.headersSent) response.writeHead(status);
      response.end();
    };
    void (async () => {
      const actual = Buffer.from(request.headers.authorization ?? ""),
        expected = Buffer.from(`Bearer ${token}`);
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected) ||
        request.headers.origin
      )
        return fail(401);
      const factory = factories.get(request.url);
      const bridgePath = bridgeRoutes.get(request.url);
      if ((!factory && !bridgePath) || !["GET", "POST", "DELETE"].includes(request.method))
        return fail(404);
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) return fail(413);
        chunks.push(chunk);
      }
      const body = bytes
        ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
        : undefined;
      const traceRequestKey = id => JSON.stringify([request.url, typeof id, id]);
      if (body?.method === "notifications/cancelled") for (const entry of traces.values()) {
        if (entry.requestKey === traceRequestKey(body.params?.requestId)) entry.stopTrace("MCP_PROTOCOL_CANCELLED");
      }
      const callId = body?.method === "tools/call" ? mcpTraceCallId(request.headers[MCP_CALL_TRACE_HEADER.toLowerCase()]) ?? randomUUID() : undefined;
      const beganAt = Date.now();
      let stopped = false, settled = false;
      const trace = (stage, outcome, reasonCode, delivery) => {
        if (callId === undefined) return;
        emitMcpCallTrace(onTrace, { callId, boundary: "mcpServer", stage, outcome, reasonCode, delivery,
          durationMs: Math.min(86_400_000, Math.max(0, Date.now() - beganAt)), deadlineMs: limits.toolCallMs });
      };
      const stopTrace = reasonCode => {
        if (stopped || settled) return;
        stopped = true; trace("stopped", ["MCP_CLIENT_DISCONNECTED", "MCP_TURN_ENDED"].includes(reasonCode) ? "failed" : "cancelled", reasonCode, "unknown");
      };
      trace("started", "started", "MCP_CALL_STARTED", "notDispatched");
      if (callId !== undefined) {
        const entry = { stopTrace, requestKey: traceRequestKey(body.id) }; traces.set(callId, entry);
        response.once("finish", () => {
          settled = true;
          trace("completed", response.statusCode < 400 ? "succeeded" : "failed",
            response.statusCode < 400 ? "MCP_RESPONSE_DELIVERED" : "MCP_CALL_FAILED", "observed");
          if (traces.get(callId) === entry) traces.delete(callId);
        });
        response.once("close", () => {
          if (!response.writableFinished) stopTrace("MCP_CLIENT_DISCONNECTED");
          if (traces.get(callId) === entry) traces.delete(callId);
        });
      }
      if (bridgePath) {
        await relayBridgeRequest({
          request, response, body: bytes ? Buffer.concat(chunks) : undefined,
          bridge, bridgePath, bridgeHeaders: callId === undefined ? bridgeHeaders : { ...bridgeHeaders, [MCP_CALL_TRACE_HEADER]: callId }, fetchImpl,
        });
        return;
      }
      /** Scope cancellation to the route and JSON-RPC ID type. */
      const requestKey = (id) => JSON.stringify([request.url, typeof id, id]);
      if (body?.method === "notifications/cancelled")
        await Promise.allSettled([...(requests.get(requestKey(body.params?.requestId)) ?? [])].map((pending) => {
          pending.traceStop?.("MCP_PROTOCOL_CANCELLED"); return pending.close();
        }));
      const server = factory({ ...(callId === undefined ? {} : { callId }),
        onTrace: note => emitMcpCallTrace(onTrace, { ...note, boundary: note.boundary ?? "managerRequest" }) }),
        transport = new StreamableHTTPServerTransport({
          enableJsonResponse: true,
        });
      server.traceStop = stopTrace;
      if (active.size >= 256) return fail(429);
      // ADR-262: stateless MCP HTTP carries no client identity. Independent MCP
      // clients in this host (ACP sessions, the discovery probe) number their
      // requests alike, so an ID already in flight is not a duplicate to refuse.
      const key = body?.id === undefined ? undefined : requestKey(body.id);
      /** Forget this exchange's server once it settles. */
      const release = () => {
        active.delete(server);
        if (key === undefined) return;
        const pending = requests.get(key);
        pending?.delete(server);
        if (pending?.size === 0) requests.delete(key);
      };
      active.add(server);
      if (key !== undefined) requests.set(key, (requests.get(key) ?? new Set()).add(server));
      response.once("close", () => {
        release();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(request, response, body);
      } catch {
        release();
        await server.close();
        fail(502);
      }
    })().catch(() => fail(400));
  });
  await new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  const address = http.address();
  const owned = [...factories.keys()]
    .filter((route) => route !== "/github")
    .map((route) => ({
      type: "http",
      name: route.slice(1),
      url: `http://127.0.0.1:${address.port}${route}`,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    }));
  /** Build the bridge-proxied descriptor for one catalog entry. */
  const externalDescriptor = (entry) => {
    const route = `/bridge/${bridgeRoutes.size}`;
    bridgeRoutes.set(route, entry.path);
    return {
      type: "http",
      name: entry.name,
      url: `http://127.0.0.1:${address.port}${route}`,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    };
  };
  const external = configuration.connections.map(externalDescriptor);
  const servers = [
    ...owned,
    ...(humanSession ? [] : runtimeGitHubServers({
      baseUrl: `http://127.0.0.1:${address.port}`,
      token,
      environment,
    })),
    ...external,
  ];
  let closed = false;
  let closing;
  /** Release only this host's protocol state and bundled children; repeated shutdown signals are harmless. */
  const close = () => closing ??= (async () => {
    closed = true;
    for (const value of traces.values()) value.stopTrace("MCP_RUNTIME_SHUTDOWN");
    let commandFailure;
    try { await commands?.close(); } catch (error) { commandFailure = error; }
    await Promise.allSettled([...active].map((server) => server.close()));
    active.clear();
    requests.clear();
    http.close();
    http.closeAllConnections();
    if (bridge && !humanSession)
      await fetchImpl(new URL("/agent/v1/mcp/configuration", bridge), {
        method: "DELETE",
        headers: bridgeHeaders,
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      }).catch(() => undefined);
    if (commandFailure) throw commandFailure;
  })();
  // Discovery is warm-up and reporting only. Probing a bundled server makes the
  // service start it, so its first real tool call is less likely to wait; no
  // result of this probe can refuse or delay an ACP session (ADR-254).
  /** Probe one server into an inventory record; a failure describes that server only. */
  const probe = (server) => isProbeCandidate(server.name)
    ? discoverServer(server).catch((error) => ({
      ...unresolvedRecord(server.name, "unavailable"),
      reasonCode: error?.message === "MCP_TOOLS_NOT_EXPOSED" ? "MCP_TOOLS_NOT_EXPOSED" : "MCP_DISCOVERY_FAILED",
    }))
    : Promise.resolve(unresolvedRecord(server.name, "configured"));
  const summary = servers.map((server) =>
    unresolvedRecord(server.name, isProbeCandidate(server.name) ? "discovering" : "configured"));
  // Preserve the owned route's role-specific result separately so Muse need
  // not wait for unrelated external servers or trust their tool names.
  const orchestra = owned.find(server => server.name === "orchestra");
  const orchestraCatalog = probe(orchestra);
  let discovery = Promise.all(servers.map(server => server === orchestra ? orchestraCatalog : probe(server)));
  let refreshing;
  /**
   * Re-read an unavailable catalog once, within a short bound, before a new
   * session is created. New descriptors are appended to `servers` in place so
   * the ACP runtime sees them on its next session; existing ones never change.
   */
  const refreshConfiguration = (timeoutMs = 5_000) => {
    if (!bridge || configurationState.state !== "unavailable" || closed) return Promise.resolve(configurationState);
    refreshing ??= readProjectConfiguration(bridge, bridgeHeaders, fetchImpl, timeoutMs).then((next) => {
      const added = next.connections.filter((entry) => !servers.some((server) => server.name === entry.name)).map(externalDescriptor);
      servers.push(...added);
      configurationState = { state: "available" };
      const prior = discovery;
      discovery = Promise.all([prior, Promise.all(added.map(probe))]).then(([records, more]) => [...records, ...more]);
      return configurationState;
    }, (error) => {
      configurationState = { state: "unavailable", reasonCode: error?.message ?? "MCP_CONFIGURATION_UNAVAILABLE" };
      return configurationState;
    }).finally(() => { refreshing = undefined; });
    return refreshing;
  };
  return {
    servers,
    /** Reuse this host's authenticated Orchestra catalog, never a similarly named external descriptor. */
    async hasOrchestraTool(name) {
      const catalog = await orchestraCatalog;
      return !closed && servers.includes(orchestra) && catalog.state === "available" && catalog.discoveredToolNames.includes(name);
    },
    /** Observation only; native turn cancellation retains ownership of stopping actual work. */
    traceStop(reasonCode) {
      if (!["MCP_TURN_STOPPED", "MCP_TURN_ENDED", "MCP_RUNTIME_SHUTDOWN"].includes(reasonCode)) return;
      for (const value of traces.values()) value.stopTrace(reasonCode);
    },
    /** ADR-441: qualify the actual authenticated route, without executing a command. */
    async requireCommands() {
      const descriptor = owned.find(server => server.name === "commands");
      if (!commands || !descriptor || closed) throw new Error("ACP_RUNTIME_MUSE_COMMANDS_UNAVAILABLE");
      try {
        const { toolNames } = await discoverServerTools(descriptor);
        if (!["exec_command", "poll_command", "command_log", "kill_command"].every(name => toolNames.includes(name))) {
          throw new Error("ACP_RUNTIME_MUSE_COMMANDS_UNAVAILABLE");
        }
      } catch { throw new Error("ACP_RUNTIME_MUSE_COMMANDS_UNAVAILABLE"); }
    },
    cancelCommands: () => commands?.cancel(),
    get configuration() { return structuredClone(configurationState); },
    /** Immediate inventory: every probe candidate starts as `discovering`. */
    summary,
    /** Settles once every probe has finished; it never rejects. */
    get discovery() { return discovery; },
    refreshConfiguration,
    /** Close active MCP servers and sockets, then best-effort release the project configuration binding within a short timeout. */
    close,
  };
}


/** Forward MCP protocol traffic while keeping bridge credentials outside ACP configuration. */
async function relayBridgeRequest({ request, response, body, bridge, bridgePath, bridgeHeaders, fetchImpl }) {
  if (!bridge) throw new Error("MCP_BRIDGE_INVALID");
  const headers = new Headers(bridgeHeaders);
  for (const name of ["accept", "content-type", "last-event-id", "mcp-protocol-version", "mcp-session-id"]) {
    const value = request.headers[name];
    if (typeof value === "string") headers.set(name, value);
  }
  const controller = new AbortController();
  request.once("aborted", () => controller.abort());
  response.once("close", () => { if (!response.writableEnded) controller.abort(); });
  let upstream;
  try {
    upstream = await fetchImpl(new URL(bridgePath, bridge), {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: "error",
      signal: controller.signal,
    });
  } catch {
    if (!response.headersSent) response.writeHead(502);
    response.end();
    return;
  }
  const responseHeaders = {};
  for (const name of ["cache-control", "content-type", "mcp-session-id", "retry-after"]) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders[name] = value;
  }
  response.writeHead(upstream.status, responseHeaders);
  if (!upstream.body) {
    response.end();
    return;
  }
  await new Promise((resolve, reject) => {
    const stream = Readable.fromWeb(upstream.body);
    stream.once("error", reject);
    response.once("finish", resolve);
    stream.pipe(response);
  }).catch(() => { response.destroy(); });
}

/** Read and validate the project's fixed MCP snapshot through the attempt bridge. */
async function readProjectConfiguration(bridge, bridgeHeaders, fetchImpl, timeoutMs = 15_000) {
  let configuration;
  let response;
  try {
    response = await fetchImpl(
      new URL("/agent/v1/mcp/configuration", bridge),
      {
        headers: bridgeHeaders,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch (error) {
    throw new Error(
      error?.name === "TimeoutError"
        ? "MCP_REQUEST_TIMEOUT"
        : "MCP_CONFIGURATION_UNAVAILABLE",
    );
  }
  if (!response.ok)
    throw new Error(
      [401, 403].includes(response.status)
        ? "MCP_AUTHENTICATION_FAILED"
        : "MCP_CONFIGURATION_UNAVAILABLE",
    );
  try {
    configuration = await response.json();
  } catch {
    throw new Error("MCP_CONFIGURATION_INVALID");
  }
  // The maximal native catalog is 32 saved endpoints plus ten bundled servers. managed-mcp.checks verifies the release registry fits.
  if (
    !configuration ||
    !Number.isSafeInteger(configuration.version) ||
    !Array.isArray(configuration.connections) ||
    configuration.connections.length > 32 + 10 ||
    configuration.connections.some(
      (entry) =>
        typeof entry.name !== "string" ||
        !/^mcp_[A-Za-z0-9_]+$/u.test(entry.name) ||
        typeof entry.path !== "string" ||
        !/^\/agent\/v1\/mcp\/[A-Za-z0-9:._%-]+$/u.test(entry.path),
    )
  )
    throw new Error("MCP_CONFIGURATION_INVALID");
  return configuration;
}

/** Describe a server whose tool inventory is not (yet) known. */
function unresolvedRecord(name, state) {
  return { name, state, transport: "http", discoveredToolCount: null, discoveredToolNames: [], exposedToolCount: null, exposedToolNames: [] };
}

/**
 * Discover one server's bounded model-facing inventory. Bundled endpoints are
 * deliberately probed because the service starts them lazily on tools/list,
 * so the probe also warms them for ACP. Arbitrary external catalogs remain
 * configuration-only, so a dead third-party endpoint is never probed.
 */
async function discoverServer(server) {
  let discovered;
  try {
    discovered = await discoverServerTools(server);
  } catch {
    throw new Error("MCP_DISCOVERY_FAILED");
  }
  const exposedToolNames = discovered.toolNames.map((tool) => codexMcpToolName(server.name, tool));
  return assertMcpToolExposure({
    name: server.name,
    state: "available",
    transport: "http",
    discoveredToolCount: discovered.toolNames.length,
    discoveredToolNames: discovered.toolNames,
    exposedToolCount: exposedToolNames.length,
    exposedToolNames,
  });
}

/** Probe only Orchestra-owned routes and the lazily-started bundled catalog. */
function isProbeCandidate(name) {
  return name === "orchestra" || name === "github" || name.startsWith("mcp_bundled_");
}

/** Read the complete bounded tools/list inventory through the same HTTP transport ACP will use. */
async function discoverServerTools(server) {
  const client = new Client(
    { name: "orchestra-runtime-host", version: "1" },
    { capabilities: {} },
  );
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: {
      headers: Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])),
      signal: AbortSignal.timeout(15_000),
    },
  });
  try {
    await client.connect(transport);
    const names = [];
    let cursor;
    const seen = new Set();
    for (let pageNumber = 0; pageNumber < 32; pageNumber++) {
      if (cursor !== undefined) {
        if (seen.has(cursor)) throw new Error("MCP_DISCOVERY_INVALID");
        seen.add(cursor);
      }
      const page = await client.listTools(cursor === undefined ? {} : { cursor });
      if (!Array.isArray(page?.tools) || page.tools.length > MAX_DISCOVERED_TOOLS || names.length + page.tools.length > MAX_DISCOVERED_TOOLS) {
        throw new Error("MCP_DISCOVERY_LIMIT");
      }
      for (const tool of page.tools) {
        if (typeof tool?.name !== "string" || tool.name.length === 0 || tool.name.length > MAX_TOOL_NAME_LENGTH) {
          throw new Error("MCP_DISCOVERY_INVALID");
        }
        names.push(tool.name);
      }
      cursor = typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : undefined;
      if (cursor === undefined) return { toolNames: [...new Set(names)] };
    }
    throw new Error("MCP_DISCOVERY_LIMIT");
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** Codex's model-facing MCP name is stable, server-prefixed and free of tool arguments or schemas. */
export function codexMcpToolName(serverName, toolName) {
  if (typeof serverName !== "string" || !/^[-A-Za-z0-9_]+$/u.test(serverName) || typeof toolName !== "string" || toolName.length === 0) {
    throw new Error("MCP_TOOL_ID_INVALID");
  }
  return `mcp__${serverName}__${toolName}`;
}

/** Fail readiness when discovery found callable tools but the model-facing registration is empty. */
export function assertMcpToolExposure(summary) {
  if (summary?.discoveredToolCount > 0 && summary?.exposedToolCount === 0) {
    throw new Error("MCP_TOOLS_NOT_EXPOSED");
  }
  return summary;
}
