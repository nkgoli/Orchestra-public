/** Human MCP settings over HTTP: validate versioned commands and vault references before discovery or connection configuration changes. */
import { MCP_COMPONENTS } from "@orchestra/schemas/wire/mcp";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { MCP_CHANGE_ACTIONS, type McpConnectionService, type McpAuthority, type McpCommand, type McpChangeAction } from "../application/index.js";
import { mcpError, validateMcpCredential, validateMcpAuthentication, type McpCredentialReference, type McpOAuthAuthentication } from "../domain/index.js";
import type { McpOAuthPort } from "../ports/index.js";
import type { AuthenticatedSubject } from "./auth.js";

/** Human-only administration; configured servers cannot administer other connections. */
export function registerMcpConnectionRoutes(server: FastifyInstance, dependencies: {
  service: McpConnectionService;
  authorize: (subject: AuthenticatedSubject) => boolean | Promise<boolean>;
  fingerprint: (value: string) => string;
  oauth?: McpOAuthPort;
}) {
  /** Require the local human session plus settings permission; agent endpoint credentials cannot edit this catalog. */
  const authorize = async (request: FastifyRequest): Promise<McpAuthority> => {
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth)) throw mcpError("MCP_SETTINGS_AUTHORITY_REQUIRED", 403);
    return { ...request.orchestraAuth, correlationId: request.orchestraCorrelationId };
  };
  /** Bind matching header/body replay keys to a nonnegative version and the route, path parameters and sorted body fields. */
  const command = (request: FastifyRequest, body: Record<string, unknown>): McpCommand => {
    if (!Number.isSafeInteger(body.expectedVersion) || Number(body.expectedVersion) < 0 ||
        typeof body.idempotencyKey !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(body.idempotencyKey) ||
        request.headers["idempotency-key"] !== body.idempotencyKey) throw mcpError("MCP_REQUEST_INVALID", 400);
    return { expectedVersion: Number(body.expectedVersion), idempotencyKey: body.idempotencyKey,
      idempotencyFingerprint: dependencies.fingerprint(JSON.stringify({ route: request.routeOptions.url, params: request.params,
        body: Object.fromEntries(Object.entries(body).sort(([a], [b]) => a.localeCompare(b))) })) };
  };
  server.get("/settings/mcp", async request => dependencies.service.load(await authorize(request)));
  server.post("/settings/mcp", async request => {
    const authority = await authorize(request), body = object(request.body);
    keys(body, ["expectedVersion", "idempotencyKey", "id", "url", "enabled", "credential", "authentication"]);
    if (typeof body.url !== "string" || typeof body.enabled !== "boolean" || (body.id !== undefined && !identifier(body.id))) throw mcpError("MCP_REQUEST_INVALID", 400);
    // Only a vault reference crosses this route; credential material is resolved by the connection infrastructure.
    let credential: McpCredentialReference | undefined;
    if (body.credential !== undefined) {
      const value = object(body.credential); keys(value, ["credentialRef", "vaultVersion"]);
      credential = value as unknown as McpCredentialReference; validateMcpCredential(credential);
    }
    const authentication = body.authentication as McpOAuthAuthentication | undefined;
    validateMcpAuthentication(authentication, credential);
    return dependencies.service.save({ ...command(request, body), url: body.url, enabled: body.enabled,
      ...(typeof body.id === "string" ? { id: body.id } : {}), ...(credential ? { credential } : {}), ...(authentication ? { authentication } : {}) }, authority);
  });
  server.post("/settings/mcp/components/:componentId/provider", async request => {
    const authority = await authorize(request), body = object(request.body);
    keys(body, ["expectedVersion", "idempotencyKey", "connectionId"]);
    const component = MCP_COMPONENTS.find(entry => entry.id === object(request.params).componentId);
    if (!component) throw mcpError("MCP_COMPONENT_UNKNOWN", 400);
    if (body.connectionId !== null && !identifier(body.connectionId)) throw mcpError("MCP_REQUEST_INVALID", 400);
    return dependencies.service.setComponentProvider({
      ...command(request, body), componentId: component.id, connectionId: body.connectionId,
    }, authority);
  });
  server.post("/settings/mcp/oauth/start", async request => {
    const authority = await authorize(request), body = object(request.body);
    keys(body, ["url", "clientId", "account", "expectedVersion", "idempotencyKey"]);
    const intent = command(request, body), state = await dependencies.service.load(authority);
    if (state.version !== intent.expectedVersion) throw mcpError("MCP_CONFIGURATION_CHANGED", 409);
    if (typeof body.url !== "string" || (body.clientId !== undefined && (typeof body.clientId !== "string" || body.clientId.length > 2048))) throw mcpError("MCP_REQUEST_INVALID", 400);
    const account = body.account as McpCredentialReference | undefined;
    if (account) { keys(object(account), ["credentialRef", "vaultVersion"]); validateMcpCredential(account); }
    if (!dependencies.oauth) throw mcpError("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE");
    return dependencies.oauth.start({ url: body.url, requestId: intent.idempotencyKey, ...(typeof body.clientId === "string" ? { clientId: body.clientId } : {}), ...(account ? { account } : {}) }, { correlationId: authority.correlationId, configurationVersion: state.version });
  });
  server.get("/settings/mcp/oauth/:flowId", async request => {
    await authorize(request); const id = object(request.params).flowId;
    if (!identifier(id)) throw mcpError("MCP_REQUEST_INVALID", 400);
    if (!dependencies.oauth) throw mcpError("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE");
    return dependencies.oauth.status(id);
  });
  server.post("/settings/mcp/oauth/:flowId/cancel", async request => {
    await authorize(request); const id = object(request.params).flowId;
    if (!identifier(id) || Object.keys(object(request.body)).length) throw mcpError("MCP_REQUEST_INVALID", 400);
    await dependencies.oauth?.cancel(id); return { cancelled: true };
  });
  server.post("/settings/mcp/:connectionId/test", async request => {
    const authority = await authorize(request), id = object(request.params).connectionId;
    if (!identifier(id) || Object.keys(object(request.body)).length) throw mcpError("MCP_REQUEST_INVALID", 400);
    return dependencies.service.test(id, authority);
  });
  server.post("/settings/mcp/:connectionId/oauth/sign-out", async request => {
    const authority = await authorize(request), body = object(request.body), id = object(request.params).connectionId;
    keys(body, ["expectedVersion", "idempotencyKey"]); const intent = command(request, body), state = await dependencies.service.load(authority);
    if (state.version !== intent.expectedVersion) throw mcpError("MCP_CONFIGURATION_CHANGED", 409);
    const connection = state.connections.find(entry => entry.id === id);
    if (!connection?.authentication) throw mcpError("MCP_OAUTH_ACCOUNT_INVALID", 400);
    if (!dependencies.oauth) throw mcpError("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE");
    await dependencies.oauth.disconnect(connection, { configurationVersion: state.version, correlationId: authority.correlationId }); return { signedOut: true };
  });
  server.post("/settings/mcp/:connectionId/change", async request => {
    const authority = await authorize(request), body = object(request.body), id = object(request.params).connectionId;
    keys(body, ["expectedVersion", "idempotencyKey", "action"]);
    // ADR-481: showWindow/hideWindow switch a bundled browser server's windows.
    if (!identifier(id) || !(MCP_CHANGE_ACTIONS as readonly string[]).includes(String(body.action))) throw mcpError("MCP_REQUEST_INVALID", 400);
    return dependencies.service.change({ ...command(request, body), id, action: body.action as McpChangeAction }, authority);
  });
}
/** Require a JSON object before reading request fields; arrays and null are invalid envelopes. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw mcpError("MCP_REQUEST_INVALID", 400);
  return value as Record<string, unknown>;
}
/** Reject unrecognized fields so misspelled configuration options cannot be silently ignored. */
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw mcpError("MCP_REQUEST_INVALID", 400);
}
/** Admit bounded connection identifiers, including namespaced bundled-server IDs. */
function identifier(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9:._-]{1,128}$/u.test(value); }
