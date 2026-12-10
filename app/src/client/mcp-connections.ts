/** Authenticated Settings client for the shared MCP registry. Credentials cross this boundary as vault references; server launch and discovery remain service-owned. */
import { parseMcpConfiguration, parseMcpDiscovery } from "../core/mcp-connection.js";
import type { McpComponentId } from "@orchestra/schemas/wire/mcp";
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { McpConfiguration, McpCredentialReference, McpDiscovery, McpOAuthAuthentication } from "../core/mcp-connection.js";
import { parseMcpOAuthFlow } from "@orchestra/schemas/wire/mcp-oauth";
import type { McpOAuthFlow } from "@orchestra/schemas/wire/mcp-oauth";
export type { McpOAuthFlow } from "@orchestra/schemas/wire/mcp-oauth";

/** Lifecycle changes the service accepts; the window actions apply only to a bundled server that carries `showWindow`. */
export type McpChangeAction = "enable" | "disable" | "delete" | "showWindow" | "hideWindow";
/** Registry commands use optimistic versions; testing returns discovery without changing the project snapshot. */
export interface McpConnectionClientPort {
  /** Read the current Settings registry, respecting caller cancellation. */
  load(signal?: AbortSignal): Promise<McpConfiguration>;
  /** Create or revise an endpoint with the expected registry version and a fresh command identity. */
  save(input: { expectedVersion: number; id?: string; url: string; enabled: boolean; credential?: McpCredentialReference; authentication?: McpOAuthAuthentication }): Promise<McpConfiguration>;
  startOAuth?(input: { url: string; clientId?: string; account?: McpCredentialReference; expectedVersion: number }): Promise<McpOAuthFlow>;
  oauthStatus?(flowId: string, signal?: AbortSignal): Promise<McpOAuthFlow>;
  cancelOAuth?(flowId: string): Promise<void>;
  signOutOAuth?(id: string, expectedVersion: number): Promise<void>;
  /** Select a saved connection for one capability, or use null to restore its built-in implementation. */
  setComponentProvider?(componentId: McpComponentId, connectionId: string | null, expectedVersion: number): Promise<McpConfiguration>;
  /** Enable, disable or delete the exact saved connection, or show or hide a bundled browser's windows (ADR-481), under optimistic concurrency. */
  change(id: string, action: McpChangeAction, expectedVersion: number): Promise<McpConfiguration>;
  /** Request discovery for the saved server without exposing its credential to the renderer. */
  test(id: string): Promise<McpDiscovery>;
}
/** Send MCP Settings commands through the authenticated loopback service and validate returned registry/discovery data. */
export class McpConnectionClient implements McpConnectionClientPort {
  /** Refuse non-loopback bootstrap destinations and missing session authority before accepting requests. */
  constructor(
    private readonly bootstrap: ConnectionBootstrap,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    const base = new URL(bootstrap.serviceBaseUrl);
    if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || base.username || base.password || bootstrap.sessionAuthorization.length < 16) throw new Error("MCP_BOOTSTRAP_INVALID");
  }
  /** Observe the saved registry with caller cancellation. */
  load(signal?: AbortSignal) { return this.request<McpConfiguration>("", undefined, signal); }
  /** Submit endpoint settings with a fresh idempotency identity and the caller’s expected version. */
  save(input: Parameters<McpConnectionClientPort["save"]>[0]) { return this.request<McpConfiguration>("", { ...input, idempotencyKey: crypto.randomUUID() }); }
  setComponentProvider(componentId: McpComponentId, connectionId: string | null, expectedVersion: number) {
    return this.request<McpConfiguration>(`/components/${encodeURIComponent(componentId)}/provider`, {
      expectedVersion, connectionId, idempotencyKey: crypto.randomUUID(),
    });
  }
  /** Address one saved connection and retain the registry version fence for lifecycle changes. */
  change(id: string, action: McpChangeAction, expectedVersion: number) {
    return this.request<McpConfiguration>(`/${encodeURIComponent(id)}/change`, { expectedVersion, action, idempotencyKey: crypto.randomUUID() });
  }
  /** Ask the service to discover the saved endpoint and return the validated discovery result. */
  test(id: string) { return this.request<McpDiscovery>(`/${encodeURIComponent(id)}/test`, {}); }
  startOAuth(input: Parameters<NonNullable<McpConnectionClientPort["startOAuth"]>>[0]) { return this.request<McpOAuthFlow>("/oauth/start", { ...input, idempotencyKey: crypto.randomUUID() }); }
  oauthStatus(flowId: string, signal?: AbortSignal) { return this.request<McpOAuthFlow>(`/oauth/${encodeURIComponent(flowId)}`, undefined, signal); }
  async cancelOAuth(flowId: string) { await this.request(`/oauth/${encodeURIComponent(flowId)}/cancel`, {}); }
  async signOutOAuth(id: string, expectedVersion: number) { await this.request(`/${encodeURIComponent(id)}/oauth/sign-out`, { expectedVersion, idempotencyKey: crypto.randomUUID() }); }
  /** Bound each request, refuse redirects and admit only validated payloads or symbolic MCP error codes. */
  private async request<T>(path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const response = await this.fetchImpl(new URL(`/settings/mcp${path}`, this.bootstrap.serviceBaseUrl), {
      method: body === undefined ? "GET" : "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000),
      headers: { Accept: "application/json", "X-Orchestra-Session": this.bootstrap.sessionAuthorization,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(typeof body?.idempotencyKey === "string" ? { "Idempotency-Key": body.idempotencyKey } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({})) as { code?: string };
      throw new Error(typeof payload.code === "string" && /^MCP_[A-Z_]{1,64}$/u.test(payload.code) ? payload.code : "MCP_REQUEST_FAILED");
    }
    const payload: unknown = await response.json();
    return (path.endsWith("/cancel") || path.endsWith("/sign-out") ? payload : path.startsWith("/oauth/") ? parseMcpOAuthFlow(payload) : path.endsWith("/test") ? parseMcpDiscovery(payload) : parseMcpConfiguration(payload)) as T;
  }
}
