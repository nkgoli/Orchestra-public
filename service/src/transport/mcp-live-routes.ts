/** ADR-456: stable discovery/call tools read saved MCP connections at each request boundary. */
import { MCP_COMPONENTS, type McpComponentId } from "@orchestra/schemas/wire";
import { externalComponentConnection, requireLiveBuiltin, usesDesktopControl, type DesktopMcpCall } from "./mcp-component-routing.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { isMcpComponentProvider, mcpError, type McpConfiguration } from "../domain/index.js";
import type { McpConnectionPort, McpRequestContext, McpTransportConnection, OperationalDiagnosticsPort } from "../ports/index.js";
import type { AuthenticatedSubject } from "./auth.js";

// This is a launch recovery policy. New tools, cancellations and paid operations are excluded by default.
const transientLaunchErrors = new Set(["MCP_BUNDLED_START_FAILED", "MCP_BUNDLED_PROCESS_EXITED", "MCP_BUNDLED_START_TIMEOUT"]);
const recoverableCreationTools = new Set(["scene_create", "scene_update", "scene_get", "scene_preview", "scene_export", "scene_status"]);

/** Only opted-in built-ins advertise guidance. An external provider owns its own tool names and schemas. */
const creationGuidance: Partial<Record<McpComponentId, string>> = {
  "video-creation": "For a requested video use one local Task with artifactPolicy projectOutput. Draft scenes with video_create, call video_export and wait for video_status before checking and submitting the returned Output files.",
  "3d-creation": "For 3D work the Manager gives one owner the outcome and constraints in a local Task with artifactPolicy projectOutput. The owner reads mcp_tools for this component's guide, uses scene_export and verifies the result. Paid scene_request_asset needs explicit human approval each time.",
};

/** Return the detailed workflow only with the selected built-in's schema, never in unrelated catalog reads. */
const threeDCreationGuide = [
  "Work locally in a projectOutput Task. Use mcp_call with this component, connectionId and tool catalog revision. Keep sceneId and scene revision inside arguments. Orchestra downloads and verifies required free engines on demand. Respect installation restrictions.",
  "Use the project's visual direction or choose one from the brief. Plan a focal point, silhouette, scale and depth. Use directional light, contrasting materials and a deliberate palette. Frame the subject with room for motion.",
  "Resume with scene_get to reuse drafts and jobs. Use scene_create for new work. Save the recipe and revision. Stay in one session. Inspect scene_preview for framing, shadows and overlaps. Refine with scene_update.",
  "Run one job at a time. Poll scene_status with waitSeconds while running. Request only needed formats in scene_export. For interactive web work, extend a copy of the exported Three.js viewer. Keep the embedded model, modules and license. Add responsive controls and motion appropriate to the subject.",
  "Open the actual deliverable. For web, use managed Preview for browser checks. Also verify offline behavior, inspect desktop and phone layouts, exercise pointer, touch and keyboard controls and respect reduced motion. Fix issues before submitting verified Output files.",
  "Orchestra retries a transient local startup once before dispatch. If startup still fails with notDispatched, report it and preserve saved work. After refusal, cancellation or an uncertain outcome, never switch routes or replay. Check existing jobs and report any unresolved blocker.",
  "Never use a paid fallback. Use scene_request_asset only when the human requests paid Tripo generation. Each request requires explicit human approval and a fal API key in the native prompt. Never request keys in chat.",
].join("\n");

/** Existing sessions keep their native catalog; these stable tools reach newly saved endpoints without replacing it. */
export function registerLiveMcpRoutes(server: FastifyInstance, dependencies: {
  configuration(subject: AuthenticatedSubject): Promise<{ configuration: McpConfiguration; projectId: string }>;
  execution(subject: AuthenticatedSubject, id: string, method: string, params: Record<string, unknown>): Promise<Omit<McpRequestContext, "configurationVersion">>;
  connections: McpConnectionPort;
  desktopCall: DesktopMcpCall;
  openBuiltin(subject: AuthenticatedSubject, id: string, authority: Omit<McpRequestContext, "configurationVersion">,
    session: string): Promise<{ connection: McpTransportConnection; configurationVersion: number }>;
  diagnostics?: OperationalDiagnosticsPort;
}) {
  const read = async (request: FastifyRequest) => {
    const binding = await dependencies.configuration(request.orchestraAuth);
    const authority = await dependencies.execution(request.orchestraAuth, "", "tools/list", {});
    if (authority.projectId !== binding.projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
    return binding;
  };
  server.get("/agent/v1/mcp/live/connections", async request => {
    const { configuration } = await read(request);
    const selected = MCP_COMPONENTS.flatMap(({ id: component }) => {
      const connectionId = configuration.componentProviders?.[component];
      return connectionId === undefined ? [] : [{ component, connectionId }];
    });
    const enabled = configuration.connections.filter(entry => entry.enabled);
    const unavailable = selected.filter(provider => !isMcpComponentProvider(enabled.find(entry => entry.id === provider.connectionId)));
    const builtinComponents = MCP_COMPONENTS.flatMap(({ id: component, bundledId }) =>
      bundledId && configuration.componentProviders?.[component] === undefined &&
      configuration.bundledServers?.some(entry => entry.id === bundledId && entry.enabled)
        ? [{ component, connectionId: bundledId, ...(creationGuidance[component] ? { guidance: creationGuidance[component] } : {}) }] : []);
    return { version: configuration.version, ...(builtinComponents.length ? { builtinComponents } : {}), connections: enabled.map(entry => ({
      id: entry.id, name: entry.discovery.name, revision: entry.revision, tools: entry.discovery.tools,
      skills: entry.discovery.capabilities.skills === true,
      components: isMcpComponentProvider(entry) ? selected.filter(provider => provider.connectionId === entry.id).map(provider => provider.component) : [],
    })), ...(unavailable.length ? { unavailableComponents: unavailable } : {}) };
  });
  const execute = async (request: FastifyRequest, reply: FastifyReply, method: "tools/list" | "tools/call",
    params: Record<string, unknown>, revision?: number, component?: unknown) => {
    const { projectId, configuration } = await read(request);
    const id = (request.params as { connectionId: string }).connectionId;
    const builtin = id.startsWith("bundled:");
    if (builtin) requireLiveBuiltin(configuration, id, component);
    const external = builtin ? undefined : externalComponentConnection(configuration, id, revision, component);
    // Capture one immutable binding. Later edits affect later calls, never this request or another runtime.
    const authority = await dependencies.execution(request.orchestraAuth, id, method, params);
    if (authority.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
    const session = request.headers["x-orchestra-mcp-runtime-session"];
    if (typeof session !== "string" || !/^[a-f0-9]{32}$/u.test(session)) throw mcpError("MCP_RUNTIME_SESSION_REQUIRED", 400);
    const controller = new AbortController();
    request.raw.once("aborted", () => controller.abort());
    reply.raw.once("close", () => { if (!reply.raw.writableEnded) controller.abort(); });
    if (request.raw.aborted || reply.raw.destroyed) controller.abort();
    // Preserve upstream session state (for example Render's selected workspace)
    // when another connection changes. Only this connection's revision rotates it.
    const sessionId = `${request.orchestraAuth.subjectId}:mcp:${session}`;
    const recheckBuiltin = async () => {
      const current = await dependencies.execution(request.orchestraAuth, id, method, params);
      if (current.projectId !== projectId || current.attemptId !== authority.attemptId || current.workspaceRoot !== authority.workspaceRoot)
        throw mcpError("MCP_AUTHORITY_CHANGED", 409);
      const latest = await dependencies.configuration(request.orchestraAuth);
      if (latest.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
      requireLiveBuiltin(latest.configuration, id, component);
      if (controller.signal.aborted) throw mcpError("MCP_REQUEST_CANCELLED", 409);
    };
    // Retry only the local host launch. Once a request enters the transport, its effects may be uncertain.
    const openBuiltin = async () => {
      const start = () => dependencies.openBuiltin(request.orchestraAuth, id, authority, sessionId);
      try { return await start(); }
      catch (error) {
        if (id !== "bundled:3d-creation" || component !== "3d-creation" || controller.signal.aborted ||
          !(method === "tools/list" || typeof params.name === "string" && recoverableCreationTools.has(params.name)) ||
          !(error instanceof Error) || !transientLaunchErrors.has(error.message) ||
          !("orchestraReasonCode" in error && error.orchestraReasonCode === error.message && "statusCode" in error && error.statusCode === 503)) throw error;
        await recheckBuiltin();
        await dependencies.diagnostics?.record({ projectId, correlationId: request.orchestraCorrelationId, severity: "warning",
          subsystem: "toolGateway", stage: "liveMcp", code: "MCP_CREATION_START_RETRY", outcome: "started",
          reasonCode: error.message, instanceId: id }).catch(() => undefined);
        if (controller.signal.aborted) throw error;
        return start();
      }
    };
    const binding = external ? { connection: external, configurationVersion: external.revision }
      : await openBuiltin().catch(error => {
        // Only local startup can set this header. No tools/call reached the selected MCP.
        reply.header("X-Orchestra-MCP-Delivery", "notDispatched");
        throw error;
      });
    const { connection, configurationVersion } = binding;
    const context = { ...authority, projectId, runtimeSessionId: sessionId, configurationVersion, correlationId: request.orchestraCorrelationId };
    const checkCurrentBinding = async () => {
      if (builtin) return recheckBuiltin();
      const latest = await dependencies.configuration(request.orchestraAuth);
      if (latest.projectId !== projectId) throw mcpError("MCP_AUTHORITY_CHANGED", 409);
      externalComponentConnection(latest.configuration, id, connection.revision, component);
      if (usesDesktopControl(configuration, connection) && !usesDesktopControl(latest.configuration, connection))
        throw mcpError("MCP_COMPONENT_PROVIDER_CHANGED", 409);
    };
    try {
      // A cold start or process replacement can outlive an assignment or a saved component choice.
      if (builtin) {
        if (revision !== undefined && revision !== connection.revision) throw mcpError("MCP_CONNECTION_CHANGED", 409);
        await checkCurrentBinding();
      }
      const invoke = (signal: AbortSignal) => dependencies.connections.request(connection, context, method, params, signal);
      const result = method === "tools/call" && usesDesktopControl(configuration, connection)
        ? await dependencies.desktopCall(request.orchestraAuth.subjectId, context.runtimeSessionId, id, controller.signal, async signal => {
          await checkCurrentBinding();
          return invoke(signal);
        }) : await invoke(controller.signal);
      await trace("MCP_LIVE_REQUEST_COMPLETED", "succeeded");
      const includeGuide = builtin && component === "3d-creation" && method === "tools/list" && params.cursor === undefined;
      return { ...result, connectionId: id, revision: connection.revision, ...(includeGuide ? { guidance: threeDCreationGuide } : {}) };
    } catch (error) {
      await trace("MCP_LIVE_REQUEST_FAILED", "failed");
      throw error;
    }
    async function trace(code: string, outcome: "succeeded" | "failed") {
      const { workspaceRoot: _workspaceRoot, ...coordinates } = authority;
      await dependencies.diagnostics?.record({ ...coordinates, correlationId: context.correlationId, severity: outcome === "failed" ? "warning" : "info",
        subsystem: "toolGateway", stage: "liveMcp", code, outcome, instanceId: id,
        counters: { configurationVersion: configuration.version, connectionRevision: connection.revision } }).catch(() => undefined);
    }
  };
  server.get("/agent/v1/mcp/live/:connectionId/tools", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).some(key => key !== "cursor" && key !== "component") || query.cursor !== undefined && (typeof query.cursor !== "string" || query.cursor.length > 2048)) throw mcpError("MCP_REQUEST_INVALID", 400);
    return execute(request, reply, "tools/list", query.cursor === undefined ? {} : { cursor: query.cursor }, undefined, query.component);
  });
  server.post("/agent/v1/mcp/live/:connectionId/call", async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const params = body?.params as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["jsonrpc", "id", "method", "revision", "params", "component"].includes(key)) ||
      body.jsonrpc !== "2.0" || body.method !== "tools/call" || !(typeof body.id === "string" && body.id.length > 0 && body.id.length <= 128 || typeof body.id === "number" && Number.isFinite(body.id)) ||
      !Number.isSafeInteger(body.revision) || Number(body.revision) < 1 || !params || typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).some(key => !["name", "arguments"].includes(key)) || typeof params.name !== "string" || params.name.length < 1 || params.name.length > 256 ||
      !params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments)) throw mcpError("MCP_REQUEST_INVALID", 400);
    const result = await execute(request, reply, "tools/call", { name: params.name, arguments: params.arguments }, Number(body.revision), body.component);
    const { connectionId: _connectionId, revision: _revision, ...toolResult } = result;
    return toolResult;
  });
}
