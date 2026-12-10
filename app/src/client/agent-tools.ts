/** ADR-346/P10TOOLCALLS-01: authenticated client for the servers a project blocks. Responses are parsed by the shared wire contract; a refusal names only its typed reason. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { parseProjectAgentTools, type ProjectAgentToolsView } from "@orchestra/schemas/wire/agent-tools";
import type { ProjectAgentToolsClientPort } from "../core/agent-tools-port.js";
export type { ProjectAgentToolsClientPort } from "../core/agent-tools-port.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** Loopback HTTP implementation of the blocked-servers client. */
export class ProjectAgentToolsClient implements ProjectAgentToolsClientPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Retain the service bootstrap and injected HTTP implementation. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  async load(projectId: string, signal?: AbortSignal): Promise<ProjectAgentToolsView> {
    return parseProjectAgentTools(await this.#request(projectId, "GET", undefined, signal));
  }

  async save(projectId: string, expectedVersion: number, blocked: readonly string[]): Promise<ProjectAgentToolsView> {
    return parseProjectAgentTools(await this.#request(projectId, "PUT", { expectedVersion, idempotencyKey: crypto.randomUUID(), blocked }));
  }

  /** Send one authenticated request, refusing redirects and caching. */
  async #request(projectId: string, method: "GET" | "PUT", body?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const response = await this.#fetch(new URL(`/projects/${encodeURIComponent(projectId)}/agent-tools`, this.#base), {
      method,
      headers: {
        Accept: "application/json",
        "X-Orchestra-Session": this.#session,
        ...(body === undefined ? {} : { "Content-Type": "application/json", "Idempotency-Key": String(body["idempotencyKey"]) }),
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw serviceRequestFailure(response, await refusalCode(response));
    return response.json();
  }
}

/** Only the list's own typed refusal, such as AGENT_TOOLS_NAME_RESERVED, names the failure; no other body text reaches the app. */
async function refusalCode(response: Response): Promise<string> {
  try {
    const body = await response.text();
    const code = body.length > 4096 ? undefined : (JSON.parse(body) as { readonly code?: unknown } | null)?.code;
    if (typeof code === "string" && /^AGENT_TOOLS_[A-Z_]{2,48}$/u.test(code)) return code;
  } catch {
    // An unreadable body keeps the generic refusal.
  }
  return "AGENT_TOOLS_REFUSED";
}
