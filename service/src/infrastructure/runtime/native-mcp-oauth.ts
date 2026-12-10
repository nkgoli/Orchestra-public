/** Provider-neutral OAuth custody. The service owns account adapters, not tokens or model-runtime lifetimes. */
import { randomUUID, createHash } from "node:crypto";
import { mcpError, normalizeMcpUrl, limitAmount, DEFAULT_ADJUSTABLE_LIMITS, type AdjustableLimitsPort, type McpCredentialReference } from "../../domain/index.js";
import type { McpOAuthPort, McpOAuthFlow, McpRequestContext, McpTransportBinding, OperationalDiagnosticsPort } from "../../ports/index.js";
import type { ProviderAdapterLauncherPort, ProviderAdapterLease, ProviderAdapterAuthority } from "./native-provider-adapter-launcher.js";

/** A stable account may serve many isolated upstream MCP sessions without being rebound by a refresh. */
export class NativeMcpOAuth implements McpOAuthPort {
  private readonly accounts = new Map<string, { url: string; lease: Promise<ProviderAdapterLease> }>();
  private readonly flows = new Map<string, { account: McpCredentialReference; lease: Promise<ProviderAdapterLease>; touched: number; context: McpRequestContext; lastStatus?: McpOAuthFlow["status"] }>();
  private readonly starts = new Map<string, { fingerprint: string; result: Promise<McpOAuthFlow> }>();
  private closed = false;
  constructor(private readonly options: { launcher: ProviderAdapterLauncherPort; lock: { executable: string; sha256: string } | (() => { executable: string; sha256: string }); diagnostics?: OperationalDiagnosticsPort; limits?: AdjustableLimitsPort; fetch?: typeof fetch; now?: () => number; nextId?: () => string; isAlive?: (processId: number) => boolean }) {}

  async start(input: { url: string; clientId?: string; account?: McpCredentialReference; requestId: string }, context: McpRequestContext): Promise<McpOAuthFlow> {
    this.assertOpen();
    const url = normalizeMcpUrl(input.url), fingerprint = createHash("sha256").update(JSON.stringify([url, input.clientId, input.account])).digest("hex");
    const prior = this.starts.get(input.requestId);
    if (prior) { if (prior.fingerprint !== fingerprint) throw mcpError("MCP_COMMAND_CONFLICT", 409); return prior.result; }
    // Only completed/expired flow receipts leave this bounded interactive working set.
    for (const [id, flow] of this.flows) if ((this.options.now?.() ?? Date.now()) - flow.touched > 1_800_000) this.flows.delete(id);
    if (this.starts.size >= 64) this.starts.delete(this.starts.keys().next().value!);
    if (this.flows.size >= 32 || this.accounts.size >= 32 && !input.account) throw mcpError("MCP_CONNECTION_LIMIT", 400);
    const result = this.begin(input, url, context);
    this.starts.set(input.requestId, { fingerprint, result });
    return result;
  }
  private async begin(input: { clientId?: string; account?: McpCredentialReference }, url: string, context: McpRequestContext): Promise<McpOAuthFlow> {
    const authority = adapterAuthority(context, input.account?.credentialRef ?? (this.options.nextId?.() ?? randomUUID()));
    const account = input.account ?? await this.options.launcher.createMcpOAuthAccount?.(url, authority);
    this.assertOpen();
    if (!account) throw mcpError("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE");
    const lease = this.liveAccount(url, account, context), flowId = (this.options.nextId?.() ?? randomUUID());
    const flow = { account, lease, context, touched: (this.options.now?.() ?? Date.now()) }; this.flows.set(flowId, flow);
    try {
      const status = await this.control(await lease, "start", "POST", { ...(input.clientId ? { clientId: input.clientId } : {}) });
      await this.trace(context, "MCP_OAUTH_SIGN_IN_STARTED", status.status === "failed" ? "failed" : "succeeded");
      return { flowId, account, ...status };
    } catch (error) { this.flows.delete(flowId); await this.trace(context, "MCP_OAUTH_SIGN_IN_FAILED", "failed"); throw error; }
  }
  async status(flowId: string): Promise<McpOAuthFlow> {
    this.assertOpen(); const flow = this.flows.get(flowId); if (!flow) throw mcpError("MCP_OAUTH_FLOW_NOT_FOUND", 404);
    flow.touched = (this.options.now?.() ?? Date.now());
    try {
      const status = await this.control(await flow.lease, "status", "GET");
      if (flow.lastStatus !== status.status) { flow.lastStatus = status.status; await this.trace(flow.context, `MCP_OAUTH_SIGN_IN_${status.status === "signInRequired" ? "REQUIRED" : status.status.toUpperCase()}`, status.status === "failed" ? "failed" : "succeeded"); }
      return { flowId, account: flow.account, ...status };
    }
    catch { return { flowId, account: flow.account, status: "signInRequired", code: "MCP_OAUTH_SIGN_IN_REQUIRED" }; }
  }
  async cancel(flowId: string): Promise<void> {
    const flow = this.flows.get(flowId); if (!flow) return;
    await this.control(await flow.lease, "cancel", "POST");
  }
  async disconnect(connection: McpTransportBinding, context: McpRequestContext): Promise<void> {
    this.assertOpen(); if (!connection.authentication) throw mcpError("MCP_OAUTH_ACCOUNT_INVALID", 400);
    await this.control(await this.liveAccount(normalizeMcpUrl(connection.url), connection.authentication.account, context), "disconnect", "POST");
    await this.trace(context, "MCP_OAUTH_ACCOUNT_SIGNED_OUT", "succeeded");
  }
  async open(connection: McpTransportBinding, context: McpRequestContext) {
    this.assertOpen(); if (!connection.authentication) throw mcpError("MCP_OAUTH_ACCOUNT_INVALID", 400);
    const lease = await this.liveAccount(normalizeMcpUrl(connection.url), connection.authentication.account, context);
    // Session disposal releases only protocol state. OAuth account custody lasts until service shutdown.
    return { url: `${lease.baseUrl}/mcp`, authorization: `Bearer ${lease.routeToken}`, async close() {} };
  }
  private async liveAccount(url: string, account: McpCredentialReference, context: McpRequestContext) {
    let lease = await this.account(url, account, context);
    try { await this.control(lease, "status", "GET"); }
    catch {
      // A slow/unreachable control response does not authorize killing another project's live tool execution.
      if ((this.options.isAlive ?? processAlive)(lease.processId)) throw mcpError("MCP_OAUTH_CONNECTION_UNAVAILABLE");
      // No MCP call has been dispatched and this process is gone. Recreate custody from the same reference.
      const id = `${account.credentialRef}:${account.vaultVersion}`; this.accounts.delete(id);
      lease = await this.account(url, account, context);
    }
    this.assertOpen(); return lease;
  }
  async close(): Promise<void> {
    this.closed = true; const accounts = [...this.accounts.values()]; this.accounts.clear(); this.flows.clear(); this.starts.clear();
    await Promise.allSettled(accounts.map(async account => (await account.lease).close()));
  }
  private account(url: string, account: McpCredentialReference, context: McpRequestContext): Promise<ProviderAdapterLease> {
    this.assertOpen();
    const id = `${account.credentialRef}:${account.vaultVersion}`, prior = this.accounts.get(id);
    if (prior) { if (prior.url !== url) throw mcpError("MCP_OAUTH_ACCOUNT_INVALID", 400); return prior.lease; }
    const limits = this.options.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
    let lock: { executable: string; sha256: string };
    try { lock = typeof this.options.lock === "function" ? this.options.lock() : this.options.lock; } catch { throw mcpError("MCP_OAUTH_NATIVE_CUSTODY_UNAVAILABLE"); }
    const lease = this.options.launcher.launch({ provider: "mcp", purpose: "oauth", modelId: "mcp", baseUrl: url, oauthLock: lock,
      oauthLimits: { loginMs: limitAmount(limits, "mcpOAuthLoginSeconds"), requestMs: limitAmount(limits, "mcpOAuthHttpSeconds"), toolMs: limitAmount(limits, "toolCallSeconds") },
      credential: { ...account, providerProfileId: account.credentialRef, profileRevision: 1 }, authority: adapterAuthority(context, account.credentialRef) });
    this.accounts.set(id, { url, lease });
    void lease.catch(() => { if (this.accounts.get(id)?.lease === lease) this.accounts.delete(id); });
    return lease;
  }
  private control(lease: ProviderAdapterLease, action: string, method: string, body?: object) { return control(lease, action, method, body, this.options.fetch ?? fetch); }
  private assertOpen(): void { if (this.closed) throw mcpError("MCP_CLIENT_CLOSED"); }
  private async trace(context: McpRequestContext, code: string, outcome: "succeeded" | "failed") {
    try { await this.options.diagnostics?.record({ subsystem: "runtime", stage: "mcpOAuth", code, outcome, severity: outcome === "failed" ? "warning" : "info", correlationId: context.correlationId, requestId: context.correlationId }); } catch { /* Diagnostics never gate sign-in. */ }
  }
}
function processAlive(processId: number): boolean { try { process.kill(processId, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; } }
function adapterAuthority(context: McpRequestContext, account: string): ProviderAdapterAuthority {
  return { tenantId: "local", projectId: context.projectId ?? "mcp-settings", runId: context.workItemId ?? "mcp-oauth", attemptId: context.attemptId ?? account, operationId: context.correlationId, dispatchFence: `mcp-oauth-${account}` };
}
async function control(lease: ProviderAdapterLease, action: string, method: string, body: object | undefined, fetchImpl: typeof fetch): Promise<Omit<McpOAuthFlow, "flowId" | "account">> {
  const response = await fetchImpl(`${lease.baseUrl}/oauth/${action}`, { method, headers: { authorization: `Bearer ${lease.routeToken}`, ...(body ? { "content-type": "application/json" } : {}) }, redirect: "error", signal: AbortSignal.timeout(90_000), ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw mcpError("MCP_OAUTH_CONNECTION_UNAVAILABLE");
  if (response.status === 204) return { status: "cancelled" };
  if (Number(response.headers.get("content-length")) > 16_384) throw mcpError("MCP_OAUTH_RECEIPT_INVALID");
  const reader = response.body?.getReader(); if (!reader) throw mcpError("MCP_OAUTH_RECEIPT_INVALID");
  const chunks: Uint8Array[] = []; let size = 0;
  try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > 16_384) throw mcpError("MCP_OAUTH_RECEIPT_INVALID"); chunks.push(value); } }
  finally { await reader.cancel().catch(() => undefined); }
  const text = Buffer.concat(chunks).toString("utf8");
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["status", "authorizationUrl", "redirectUrl", "code"].includes(key)) || !["preparing", "waiting", "connected", "cancelled", "expired", "signInRequired", "failed"].includes(value.status) ||
      value.authorizationUrl !== undefined && (typeof value.authorizationUrl !== "string" || value.authorizationUrl.length > 8192 || new URL(value.authorizationUrl).protocol !== "https:")) throw mcpError("MCP_OAUTH_RECEIPT_INVALID");
  return { status: value.status, ...(value.authorizationUrl ? { authorizationUrl: value.authorizationUrl } : {}), ...(typeof value.redirectUrl === "string" ? { redirectUrl: value.redirectUrl } : {}), ...(typeof value.code === "string" && /^MCP_OAUTH_[A-Z_]+$/u.test(value.code) ? { code: value.code } : {}) };
}
