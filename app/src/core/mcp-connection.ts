/** Validate MCP configuration received by the Settings client. Match schemas/mcp-connection while keeping vault secrets outside the renderer. */
import { bundledMcpSettings, parseMcpComponentProviders, type McpComponentProviders, type BundledMcpSetting } from "@orchestra/schemas/wire/mcp";
/** ADR-239: wire projection validated against schemas/mcp-connection in contract tests. */
/** Opaque native-vault coordinate; replacing a key creates a new versioned reference. */
export interface McpCredentialReference {
  readonly credentialRef: string;
  readonly vaultVersion: number;
}

export interface McpOAuthAuthentication { readonly type: "oauth"; readonly account: McpCredentialReference }

/** Bounded catalog metadata observed from a server, not an execution authority grant. */
export interface McpDiscovery {
  readonly capabilities: { readonly tools: boolean; readonly resources: boolean; readonly prompts: boolean };
  readonly name: string;
  readonly version: string;
  readonly tools: number;
  readonly resources: number;
  readonly resourceTemplates: number;
  readonly prompts: number;
  readonly observedAt: string;
}

/** One saved external HTTP endpoint and the discovery result recorded with its revision. */
export interface McpConnection {
  readonly id: string;
  readonly url: string;
  readonly enabled: boolean;
  readonly revision: number;
  readonly credential?: McpCredentialReference;
  readonly authentication?: McpOAuthAuthentication;
  readonly discovery: McpDiscovery;
}

/** Versioned human registry captured as a project snapshot at start/resume. */
export interface McpConfiguration {
  readonly version: number;
  readonly connections: readonly McpConnection[];
  readonly bundledServers?: readonly BundledMcpSetting[];
  readonly componentProviders?: McpComponentProviders;
}

/** Accept an explicit HTTP endpoint without embedded credentials; preserve its path and trailing slash. */
export function normalizeMcpUrl(value: string): string {
  try {
    if (typeof value !== "string" || value.length > 2048 || /[\x00-\x20\x7f]/u.test(value.trim())) throw new Error();
    const url = new URL(value.trim());
    if (url.href.length > 2048 || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash ||
        [...url.searchParams.keys()].some(key => /^(?:key|token|access_token|refresh_token|id_token|api_?key|client_secret|authorization|password|code_verifier)$/iu.test(key))) throw new Error();
    // Preserve the exact endpoint path, including a trailing slash. No inferred /mcp.
    return url.href;
  } catch { throw mcpError("MCP_URL_INVALID", 400); }
}

/** Check only the vault-reference shape; possession and secret retrieval remain native authority checks. */
export function validateMcpCredential(value: McpCredentialReference | undefined): void {
  if (value !== undefined && (!value || typeof value.credentialRef !== "string" ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(value.credentialRef) || !Number.isSafeInteger(value.vaultVersion) || value.vaultVersion < 1)) {
    throw mcpError("MCP_CREDENTIAL_INVALID", 400);
  }
}

/** Attach the stable reason and HTTP status consumed by the transport error envelope. */
export function mcpError(code: string, statusCode = 503): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Validate persisted and HTTP state before it becomes an execution binding. */
export function parseMcpDiscovery(value: unknown): McpDiscovery {
  const d = mcpObject(value), c = mcpObject(d.capabilities);
  if (![c.tools, c.resources, c.prompts].every(v => typeof v === "boolean") ||
      ![d.name, d.version].every(v => typeof v === "string" && v.length > 0 && v.length <= 128 && !/[\x00-\x1f\x7f]/u.test(v)) ||
      ![d.tools, d.resources, d.resourceTemplates, d.prompts].every(v => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= 4096) ||
      typeof d.observedAt !== "string" || !Number.isFinite(Date.parse(d.observedAt))) throw new Error("MCP_CONFIGURATION_INVALID");
  return structuredClone(value) as McpDiscovery;
}
/** Validate registry bounds and unique identities before cloning untrusted configuration into local state. */
export function parseMcpConfiguration(value: unknown): McpConfiguration {
  const state = mcpObject(value);
  if (!Number.isSafeInteger(state.version) || Number(state.version) < 0 || !Array.isArray(state.connections) || state.connections.length > 32) throw new Error("MCP_CONFIGURATION_INVALID");
  const ids = new Set<string>();
  for (const raw of state.connections) {
    const c = mcpObject(raw);
    if (typeof c.id !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(c.id) || ids.has(c.id) ||
        typeof c.enabled !== "boolean" || !Number.isSafeInteger(c.revision) || Number(c.revision) < 1 || typeof c.url !== "string") throw new Error("MCP_CONFIGURATION_INVALID");
    normalizeMcpUrl(c.url); validateMcpCredential(c.credential as McpCredentialReference | undefined);
    if (c.authentication !== undefined) {
      const auth = c.authentication as McpOAuthAuthentication;
      if (!auth || auth.type !== "oauth" || c.credential !== undefined || Object.keys(auth).some(key => !["type", "account"].includes(key)) || !auth.account) throw new Error("MCP_CONFIGURATION_INVALID");
      validateMcpCredential(auth.account);
    }
    parseMcpDiscovery(c.discovery); ids.add(c.id);
  }
  return {
    ...structuredClone(value) as McpConfiguration,
    ...(state.bundledServers === undefined ? {} : { bundledServers: bundledMcpSettings(state.bundledServers) }),
    ...(state.componentProviders === undefined ? {} : { componentProviders: parseMcpComponentProviders(state.componentProviders) }),
  };
}
/** Require an object before reading untrusted configuration fields. */
function mcpObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("MCP_CONFIGURATION_INVALID");
  return value as Record<string, unknown>;
}
