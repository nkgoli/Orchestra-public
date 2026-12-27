/** Read the names of the MCP servers in the agents' own settings from the local service. Names are the only server detail it returns. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { serviceRequestFailure } from "./service-request-error.js";

const AGENTS = { "claude-code-cli": "Claude Code", "codex-cli": "Codex", "github-copilot-cli": "GitHub Copilot", opencode: "OpenCode" } as const;

/** One agent's own servers; `unreadable` means its settings exist but could not be read. */
export interface OwnMcpServerGroup {
  readonly agentName: string;
  readonly servers: readonly string[];
  readonly unreadable: boolean;
}

export interface OwnMcpServersClientPort {
  load(signal?: AbortSignal): Promise<readonly OwnMcpServerGroup[]>;
}

/** Loopback client; it sends no cookies, follows no redirects and keeps nothing. */
export class OwnMcpServersClient implements OwnMcpServersClientPort {
  readonly #bootstrap: ConnectionBootstrap;
  readonly #fetch: typeof fetch;

  /** Keep the authenticated service connection and an injectable transport. */
  constructor(bootstrap: ConnectionBootstrap, fetchPort: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#bootstrap = bootstrap;
    this.#fetch = fetchPort;
  }

  /** Group the servers by agent, leaving out agents with neither servers nor unreadable settings. Rejects a refusal or malformed reply. */
  async load(signal?: AbortSignal): Promise<readonly OwnMcpServerGroup[]> {
    const response = await this.#fetch(new URL("/runtime/own-mcp-servers", this.#bootstrap.serviceBaseUrl), {
      headers: { Accept: "application/json", "X-Orchestra-Session": this.#bootstrap.sessionAuthorization },
      cache: "no-store", credentials: "omit", redirect: "error",
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw serviceRequestFailure(response, "OWN_MCP_SERVERS_REQUEST_REFUSED");
    const body = await response.json() as { readonly servers?: unknown; readonly unreadable?: unknown } | null;
    if (!Array.isArray(body?.servers) || !Array.isArray(body.unreadable)) throw new Error("OWN_MCP_SERVERS_RESPONSE_INVALID");
    const { servers, unreadable } = body as { servers: unknown[]; unreadable: unknown[] };
    return Object.entries(AGENTS).map(([agent, agentName]) => ({
      agentName,
      servers: servers.flatMap((server) => {
        const { agent: owner, name } = (server ?? {}) as { readonly agent?: unknown; readonly name?: unknown };
        return owner === agent && typeof name === "string" && name.length <= 128 ? [name] : [];
      }),
      unreadable: unreadable.includes(agent),
    })).filter((group) => group.servers.length > 0 || group.unreadable);
  }
}
