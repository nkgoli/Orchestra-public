/** ADR-456: stable discovery/call tools read saved MCP connections at each request boundary. */
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { mcpError, type McpConfiguration } from "../domain/index.js";
import type { McpConnectionPort, McpRequestContext, OperationalDiagnosticsPort } from "../ports/index.js";
import type { AuthenticatedSubject } from "./auth.js";

/** Existing sessions keep their native catalog; these stable tools reach newly saved endpoints without replacing it. */
export function registerLiveMcpRoutes(server: FastifyInstance, dependencies: {
  configuration(subject: AuthenticatedSubject): Promise<{ configuration: McpConfiguration; projectId: string }>;
  execution(subject: AuthenticatedSubject, id: string, method: string, params: Record<string, unknown>): Promise<Omit<McpRequestContext, "configurationVersion">>;
  connections: McpConnectionPort;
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
    return { version: configuration.version, connections: configuration.connections.filter(entry => entry.enabled).map(entry => ({
      id: entry.id, name: entry.discovery.name, revision: entry.revision, tools: entry.discovery.tools,
      skills: entry.discovery.capabilities.skills === true,
    })) };
  });
  const execute = async (request: FastifyRequest, reply: FastifyReply, method: "tools/list" | "tools/call", params: Record<string, unknown>, revision?: number) => {
    const { projectId, configuration } = await read(request);
    const id = (request.params as { connectionId: string }).connectionId;
    const connection = configuration.connections.find(entry => entry.id === id && entry.enabled);
    if (!connection) throw mcpError("MCP_CONNECTION_NOT_AVAILABLE", 404);
    if (revision !== undefined && connection.revision !== revision) throw mcpError("MCP_CONNECTION_CHANGED", 409);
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
    const context = { ...authority, projectId, runtimeSessionId: `${request.orchestraAuth.subjectId}:mcp:${session}`, configurationVersion: connection.revision, correlationId: request.orchestraCorrelationId };
    try {
      const result = await dependencies.connections.request(connection, context, method, params, controller.signal);
      await trace("MCP_LIVE_REQUEST_COMPLETED", "succeeded");
      return { ...result, connectionId: id, revision: connection.revision };
    } catch (error) {
      await trace("MCP_LIVE_REQUEST_FAILED", "failed");
      throw error;
    }
    async function trace(code: string, outcome: "succeeded" | "failed") {
      const { workspaceRoot: _workspaceRoot, ...coordinates } = authority;
      await dependencies.diagnostics?.record({ ...coordinates, correlationId: context.correlationId, severity: outcome === "failed" ? "warning" : "info",
        subsystem: "toolGateway", stage: "liveMcp", code, outcome, instanceId: id,
        counters: { configurationVersion: configuration.version, connectionRevision: connection!.revision } }).catch(() => undefined);
    }
  };
  server.get("/agent/v1/mcp/live/:connectionId/tools", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).some(key => key !== "cursor") || query.cursor !== undefined && (typeof query.cursor !== "string" || query.cursor.length > 2048)) throw mcpError("MCP_REQUEST_INVALID", 400);
    return execute(request, reply, "tools/list", query.cursor === undefined ? {} : { cursor: query.cursor });
  });
  server.post("/agent/v1/mcp/live/:connectionId/call", async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const params = body?.params as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["jsonrpc", "id", "method", "revision", "params"].includes(key)) ||
      body.jsonrpc !== "2.0" || body.method !== "tools/call" || !(typeof body.id === "string" && body.id.length > 0 && body.id.length <= 128 || typeof body.id === "number" && Number.isFinite(body.id)) ||
      !Number.isSafeInteger(body.revision) || Number(body.revision) < 1 || !params || typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).some(key => !["name", "arguments"].includes(key)) || typeof params.name !== "string" || params.name.length < 1 || params.name.length > 256 ||
      !params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments)) throw mcpError("MCP_REQUEST_INVALID", 400);
    const result = await execute(request, reply, "tools/call", { name: params.name, arguments: params.arguments }, Number(body.revision));
    const { connectionId: _connectionId, revision: _revision, ...toolResult } = result;
    return toolResult;
  });
}
