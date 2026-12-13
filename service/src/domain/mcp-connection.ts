/** Validate MCP registry state against the mcp-configuration.v1 schema contract; no executable paths or secret values belong in this domain model. */
/** FR-TOOL-001/002, ADR-239/246: HTTP connections and bundled switches; no executable configuration. */
/** Stable component keys accepted in the persisted MCP registry. */
export const MCP_COMPONENT_IDS = ["memory", "desktop", "code-navigation", "code-scanning", "browser-automation", "browser-debugging", "video-creation", "3d-creation", "art-creation", "audio-creation", "studio-creation"] as const;
export type McpComponentId = typeof MCP_COMPONENT_IDS[number];
type McpComponentProviders = Readonly<Partial<Record<McpComponentId, string>>>;

export function isMcpComponentId(value: string): value is McpComponentId {
  return MCP_COMPONENT_IDS.some(id => id === value);
}

export function isMcpComponentProvider(connection: McpConnection | undefined): boolean {
  return connection?.enabled === true && connection.discovery.capabilities.tools && connection.discovery.tools > 0;
}

function parseMcpComponentProviders(value: unknown): McpComponentProviders {
  const providers: Partial<Record<McpComponentId, string>> = {};
  if (value === undefined) return providers;
  for (const [id, connectionId] of Object.entries(mcpObject(value))) {
    if (!isMcpComponentId(id) || typeof connectionId !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(connectionId)) {
      throw new Error("MCP_CONFIGURATION_INVALID");
    }
    providers[id] = connectionId;
  }
  return providers;
}

/** Opaque native-vault coordinate; replacing a key creates a new versioned reference. */
export interface McpCredentialReference {
  readonly credentialRef: string;
  readonly vaultVersion: number;
}

/** Stable native account-key reference; token renewal is private adapter state. */
export interface McpOAuthAuthentication {
  readonly type: "oauth";
  readonly account: McpCredentialReference;
}

/** Bounded catalog metadata observed from a server, not an execution authority grant. */
export interface McpDiscovery {
  readonly capabilities: { readonly tools: boolean; readonly resources: boolean; readonly prompts: boolean; readonly skills?: boolean };
  readonly name: string;
  readonly version: string;
  readonly tools: number;
  /** Bounded names observed from tools/list; optional for records written before P10 MCP exposure diagnostics. */
  readonly toolNames?: readonly string[];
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

/** ADR-481: `showWindow` is present only for a server that opens browser windows; false keeps them hidden. */
export interface BundledMcpSetting { readonly id: string; readonly name: string; readonly enabled: boolean; readonly showWindow?: boolean }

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

/** Authentication modes are mutually exclusive and carry references only. */
export function validateMcpAuthentication(value: McpOAuthAuthentication | undefined, credential?: McpCredentialReference): void {
  if (value === undefined) return;
  if (!value || value.type !== "oauth" || credential !== undefined || Object.keys(value).some(key => !["type", "account"].includes(key))) throw mcpError("MCP_AUTHENTICATION_INVALID", 400);
  validateMcpCredential(value.account);
  if (value.account === undefined || Object.keys(value.account).some(key => !["credentialRef", "vaultVersion"].includes(key))) throw mcpError("MCP_AUTHENTICATION_INVALID", 400);
}

/** Attach the stable reason and HTTP status consumed by the transport error envelope. */
export function mcpError(code: string, statusCode = 503): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Validate persisted and HTTP state before it becomes an execution binding. */
export function parseMcpDiscovery(value: unknown): McpDiscovery {
  const d = mcpObject(value), c = mcpObject(d.capabilities);
  if (![c.tools, c.resources, c.prompts].every(v => typeof v === "boolean") ||
      c.skills !== undefined && typeof c.skills !== "boolean" ||
      ![d.name, d.version].every(v => typeof v === "string" && v.length > 0 && v.length <= 128 && !/[\x00-\x1f\x7f]/u.test(v)) ||
      ![d.tools, d.resources, d.resourceTemplates, d.prompts].every(v => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= 4096) ||
      typeof d.observedAt !== "string" || !Number.isFinite(Date.parse(d.observedAt)) ||
      (d.toolNames !== undefined && (!Array.isArray(d.toolNames) || d.toolNames.length > 256 ||
        d.toolNames.some((name) => typeof name !== "string" || name.length === 0 || name.length > 256 || /[\x00-\x1f\x7f]/u.test(name))))) throw new Error("MCP_CONFIGURATION_INVALID");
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
    validateMcpAuthentication(c.authentication as McpOAuthAuthentication | undefined, c.credential as McpCredentialReference | undefined);
    parseMcpDiscovery(c.discovery); ids.add(c.id);
  }
  if (state.bundledServers !== undefined) {
    if (!Array.isArray(state.bundledServers) || state.bundledServers.length > 16) throw new Error("MCP_CONFIGURATION_INVALID");
    for (const item of state.bundledServers) {
      const server = mcpObject(item);
      if (typeof server.id !== "string" || !/^bundled:(?:[a-z][a-z0-9-]{1,64}|3d-creation)$/u.test(server.id) || ids.has(server.id) ||
          typeof server.name !== "string" || server.name.length === 0 || server.name.length > 128 || typeof server.enabled !== "boolean" ||
          (server.showWindow !== undefined && typeof server.showWindow !== "boolean")) throw new Error("MCP_CONFIGURATION_INVALID");
      ids.add(server.id);
    }
  }
  return { ...structuredClone(value) as McpConfiguration, componentProviders: parseMcpComponentProviders(state.componentProviders) };
}
/** Require an object before reading untrusted configuration fields. */
function mcpObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("MCP_CONFIGURATION_INVALID");
  return value as Record<string, unknown>;
}

/** Reserved local gateway tools; their names are never forwarded to an upstream server. */
export const MCP_SKILL_TOOLS = { list: "orchestra_connection_skills_list", read: "orchestra_connection_skills_read" } as const;
export function isMcpSkillCall(method: string, params: Record<string, unknown>): boolean {
  return method === "tools/call" && (params.name === MCP_SKILL_TOOLS.list || params.name === MCP_SKILL_TOOLS.read);
}
