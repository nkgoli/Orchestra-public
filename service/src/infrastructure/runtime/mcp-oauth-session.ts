/** Private OAuth state machine. SDK-owned discovery/PKCE/token semantics; no tokens cross its adapter boundary. */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { auth, extractWWWAuthenticateParams, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientMetadata, OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { McpOAuthStateStore, McpOAuthPrivateState } from "./mcp-oauth-state.js";

export type OAuthStage = "preparing" | "waiting" | "connected" | "cancelled" | "expired" | "signInRequired" | "failed";
export interface OAuthPublicStatus { status: OAuthStage; authorizationUrl?: string; code?: string; redirectUrl: string }
const SAFE_FAILURES = new Set(["MCP_OAUTH_SIGN_IN_REQUIRED", "MCP_OAUTH_SIGN_IN_CANCELLED", "MCP_OAUTH_CALLBACK_INVALID", "MCP_OAUTH_CLIENT_INVALID", "MCP_OAUTH_ISSUER_INVALID", "MCP_OAUTH_PKCE_REQUIRED", "MCP_OAUTH_DESTINATION_INVALID", "MCP_OAUTH_NETWORK_UNAVAILABLE", "MCP_OAUTH_CONNECTION_UNAVAILABLE", "MCP_OAUTH_METADATA_LIMIT", "MCP_OAUTH_TOKEN_INVALID", "MCP_OAUTH_TOKEN_TYPE_UNSUPPORTED"]);

/** One account and one interactive flow; token refresh is single-flight across every project/session. */
export class McpOAuthSession implements OAuthClientProvider {
  private saved: McpOAuthPrivateState = {};
  private flow: { state: string; verifier?: string; expires: number; used: boolean } | undefined;
  private visible: OAuthPublicStatus;
  private operation: Promise<void> | undefined;
  private rejected = false;
  private authorization: AbortController | undefined;
  constructor(private readonly options: { endpoint: string; redirectUrl: string; store: McpOAuthStateStore; fetch: typeof fetch; probeFetch?: typeof fetch; validateAuthorizationUrl?: (url: URL) => Promise<void>; loginMs: number; now?: () => number }) {
    this.visible = { status: "signInRequired", redirectUrl: options.redirectUrl };
  }
  async load(): Promise<void> { this.saved = await this.options.store.read(); }
  get redirectUrl(): string { return this.options.redirectUrl; }
  get clientMetadata(): OAuthClientMetadata { return { client_name: "Orchestra", redirect_uris: [this.redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }; }
  state(): string { if (!this.flow) throw new Error("MCP_OAUTH_SIGN_IN_REQUIRED"); return this.flow.state; }
  clientInformation(): OAuthClientInformationMixed | undefined {
    if (!this.flow && this.saved.client?.issuer && this.saved.discovery && new URL(this.saved.client.issuer).href !== new URL(String(this.saved.discovery.authorizationServerUrl)).href) throw new Error("MCP_OAUTH_SIGN_IN_REQUIRED");
    return this.saved.client;
  }
  async saveClientInformation(client: OAuthClientInformationMixed): Promise<void> { this.saved.client = client; await this.persist(); }
  tokens(): OAuthTokens | undefined { return this.saved.tokens; }
  async saveTokens(tokens: OAuthTokens): Promise<void> {
    if (this.authorization?.signal.aborted) throw new Error("MCP_OAUTH_SIGN_IN_CANCELLED");
    if (!tokens.access_token || /[\s\x00-\x1f\x7f]/u.test(tokens.access_token)) throw new Error("MCP_OAUTH_TOKEN_INVALID");
    if (tokens.token_type.toLowerCase() !== "bearer") throw new Error("MCP_OAUTH_TOKEN_TYPE_UNSUPPORTED");
    this.saved.tokens = tokens;
    if (tokens.expires_in === undefined) delete this.saved.expiresAt; else this.saved.expiresAt = this.now() + tokens.expires_in * 1000;
    this.rejected = false; await this.persist();
  }
  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.flow || this.flow.used || this.flow.expires <= this.now()) throw new Error("MCP_OAUTH_SIGN_IN_REQUIRED");
    if (url.protocol !== "https:" && new URL(this.options.endpoint).origin !== url.origin) throw new Error("MCP_OAUTH_DESTINATION_INVALID");
    await this.options.validateAuthorizationUrl?.(url);
    if (!this.flow || this.flow.used || this.flow.expires <= this.now()) throw new Error("MCP_OAUTH_SIGN_IN_REQUIRED");
    this.visible = { status: "waiting", authorizationUrl: url.href, redirectUrl: this.redirectUrl };
  }
  saveCodeVerifier(value: string): void { if (!this.flow) throw new Error("MCP_OAUTH_SIGN_IN_REQUIRED"); this.flow.verifier = value; }
  codeVerifier(): string { if (!this.flow?.verifier) throw new Error("MCP_OAUTH_CALLBACK_INVALID"); return this.flow.verifier; }
  discoveryState(): OAuthDiscoveryState | undefined { return this.saved.discovery; }
  async saveDiscoveryState(discovery: OAuthDiscoveryState): Promise<void> {
    const metadata = discovery.authorizationServerMetadata;
    const issuer = String(discovery.authorizationServerUrl);
    if (metadata && new URL(metadata.issuer).href !== new URL(issuer).href) throw new Error("MCP_OAUTH_ISSUER_INVALID");
    if (metadata?.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes("S256")) throw new Error("MCP_OAUTH_PKCE_REQUIRED");
    this.saved.discovery = discovery; await this.persist();
  }
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all") this.saved = this.saved.redirectPort === undefined ? {} : { redirectPort: this.saved.redirectPort };
    if (scope === "client") delete this.saved.client;
    if (scope === "tokens") { delete this.saved.tokens; delete this.saved.expiresAt; }
    if (scope === "verifier" && this.flow) delete this.flow.verifier;
    if (scope === "discovery") delete this.saved.discovery;
    await this.persist();
  }
  async start(clientId?: string): Promise<OAuthPublicStatus> {
    if (this.operation) throw new Error("MCP_OAUTH_BUSY");
    if (clientId !== undefined && (!clientId.trim() || clientId.length > 2048 || /[\x00-\x20\x7f]/u.test(clientId))) throw new Error("MCP_OAUTH_CLIENT_INVALID");
    if (!this.rejected && this.saved.tokens?.access_token && (clientId === undefined || clientId === this.saved.client?.client_id) && (this.saved.expiresAt === undefined || this.saved.expiresAt > this.now() + 30_000)) {
      this.visible = { status: "connected", redirectUrl: this.redirectUrl }; return this.status();
    }
    this.flow = { state: randomBytes(32).toString("base64url"), expires: this.now() + this.options.loginMs, used: false };
    this.visible = { status: "preparing", redirectUrl: this.redirectUrl };
    this.operation = (async () => {
      if (clientId && this.saved.client?.client_id !== clientId) {
        // The SDK stamps the first successful use with its discovered issuer.
        this.saved.client = { client_id: clientId }; delete this.saved.tokens; delete this.saved.expiresAt; await this.persist();
      }
      if (!this.flow) throw new Error("MCP_OAUTH_SIGN_IN_CANCELLED");
      await this.authorize();
    })().finally(() => { this.operation = undefined; });
    try { await this.operation; } catch (error) { this.fail(error); }
    return this.status();
  }
  status(): OAuthPublicStatus {
    if (["preparing", "waiting"].includes(this.visible.status) && this.flow && this.now() >= this.flow.expires) { this.flow = undefined; this.authorization?.abort(); this.visible = { status: "expired", redirectUrl: this.redirectUrl }; }
    return { ...this.visible };
  }
  async cancel(): Promise<void> {
    const interactive = this.flow !== undefined;
    this.flow = undefined; this.visible = { status: "cancelled", redirectUrl: this.redirectUrl };
    this.authorization?.abort(); await this.operation?.catch(() => undefined);
    if (interactive) { delete this.saved.tokens; delete this.saved.expiresAt; await this.persist(); }
  }
  async callback(state: string, code?: string, issuer?: string, denied = false): Promise<boolean> {
    const flow = this.flow;
    if (issuer !== undefined) { try { if (new URL(issuer).href !== new URL(String(this.saved.discovery?.authorizationServerUrl)).href) return false; } catch { return false; } }
    if (!flow || flow.used || flow.expires <= this.now() || !equal(state, flow.state) || this.operation ||
        (code !== undefined && (!code || code.length > 8192 || /[\x00-\x20\x7f]/u.test(code)))) return false;
    if (!denied && !code) return false;
    flow.used = true;
    if (denied) { await this.cancel(); return true; }
    if (!code || code.length > 8192 || /[\x00-\x20\x7f]/u.test(code)) return false;
    this.operation = this.authorize(code).finally(() => { this.operation = undefined; this.flow = undefined; });
    try { await this.operation; } catch (error) { this.fail(error); }
    return true;
  }
  /** Called before dispatch. A provider 401 is returned as-is; its tool request is never replayed. */
  async accessToken(): Promise<string> {
    if (!this.rejected && this.saved.tokens?.access_token && (this.saved.expiresAt === undefined || this.saved.expiresAt > this.now() + 30_000)) return this.saved.tokens.access_token;
    if (!this.saved.tokens) throw new Error("MCP_OAUTH_SIGN_IN_REQUIRED");
    if (this.flow && this.status().status === "waiting") throw new Error("MCP_OAUTH_SIGN_IN_REQUIRED");
    this.operation ??= this.authorize().finally(() => { this.operation = undefined; });
    try { await this.operation; } catch (error) {
      if (error instanceof Error && error.message === "MCP_OAUTH_CONNECTION_UNAVAILABLE") throw error;
      this.visible = { status: "signInRequired", redirectUrl: this.redirectUrl }; throw new Error("MCP_OAUTH_SIGN_IN_REQUIRED");
    }
    if (!this.saved.tokens?.access_token || this.visible.status !== "connected") throw new Error("MCP_OAUTH_SIGN_IN_REQUIRED");
    return this.saved.tokens.access_token;
  }
  async rejectToken(token?: string): Promise<void> {
    // A late 401 for an older token cannot invalidate a renewal another request already completed.
    if (token !== undefined && token !== this.saved.tokens?.access_token) return;
    this.rejected = true; delete this.saved.discovery; await this.persist();
  }
  async disconnect(): Promise<void> { await this.cancel(); this.saved = this.saved.redirectPort === undefined ? {} : { redirectPort: this.saved.redirectPort }; await this.persist(); }
  private async authorize(code?: string): Promise<void> {
    const controller = new AbortController(); this.authorization = controller;
    let transient = false;
    try {
      const fetchFn: typeof fetch = async (input, init) => {
        try { const response = await this.options.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal }); if (response.status === 429 || response.status >= 500) transient = true; return response; }
        catch (error) { if (!controller.signal.aborted && error instanceof Error && /(?:NETWORK_UNAVAILABLE|TimeoutError|AbortError)/u.test(`${error.name}:${error.message}`)) transient = true; throw error; }
      };
      let resourceMetadataUrl: URL | undefined, scope: string | undefined;
      if (!this.saved.discovery && code === undefined) {
        const probe = await (this.options.probeFetch ?? this.options.fetch)(this.options.endpoint, { headers: { accept: "application/json, text/event-stream" }, signal: controller.signal });
        try { if (probe.status === 401) { const challenge = extractWWWAuthenticateParams(probe); resourceMetadataUrl = challenge.resourceMetadataUrl; scope = challenge.scope; if (scope && scope.length > 4096) throw new Error("MCP_OAUTH_METADATA_LIMIT"); } }
        finally { await probe.body?.cancel(); }
      }
      const result = await auth(this, { serverUrl: this.options.endpoint, fetchFn, ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}), ...(scope ? { scope } : {}), ...(code === undefined ? {} : { authorizationCode: code }) });
      if (!controller.signal.aborted && result === "AUTHORIZED") this.visible = { status: "connected", redirectUrl: this.redirectUrl };
    } catch (error) { if (transient && !controller.signal.aborted) throw new Error("MCP_OAUTH_CONNECTION_UNAVAILABLE"); throw error; }
    finally { if (this.authorization === controller) this.authorization = undefined; }
  }
  private fail(error: unknown): void {
    if (this.visible.status === "cancelled" || this.visible.status === "expired") return;
    // Never retain SDK error text (it can contain token responses or redirect URLs).
    const known = error instanceof Error ? error.message : "";
    this.visible = { status: "failed", code: SAFE_FAILURES.has(known) ? known : !this.saved.client && this.saved.discovery && !this.saved.discovery.authorizationServerMetadata?.registration_endpoint ? "MCP_OAUTH_CLIENT_REGISTRATION_REQUIRED" : "MCP_OAUTH_SIGN_IN_FAILED", redirectUrl: this.redirectUrl };
    this.flow = undefined;
  }
  private persist(): Promise<void> { return this.options.store.save(this.saved); }
  private now(): number { return this.options.now?.() ?? Date.now(); }
}
function equal(a: string, b: string): boolean { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
