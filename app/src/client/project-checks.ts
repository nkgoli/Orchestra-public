/** ADR-344/P10CHECKS-01: authenticated client for the human's check list. Responses are parsed by the shared wire contract; a refusal names only its typed reason. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { parseProjectChecks, type ProjectChecksView, type ProjectCheckSettingsView } from "@orchestra/schemas/wire/checks";
import type { ProjectChecksClientPort } from "../core/project-checks-port.js";
export type { ProjectChecksClientPort } from "../core/project-checks-port.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** Loopback HTTP implementation of the check list client. */
export class ProjectChecksClient implements ProjectChecksClientPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Retain the service bootstrap and injected HTTP implementation. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  async load(projectId: string, signal?: AbortSignal): Promise<ProjectChecksView> {
    return parseProjectChecks(await this.#request(projectId, "GET", undefined, signal));
  }

  async save(projectId: string, expectedVersion: number, settings: ProjectCheckSettingsView): Promise<ProjectChecksView> {
    return parseProjectChecks(await this.#request(projectId, "PUT", { expectedVersion, idempotencyKey: crypto.randomUUID(), settings }));
  }

  /** Send one authenticated request, refusing redirects and caching. */
  async #request(projectId: string, method: "GET" | "PUT", body?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const response = await this.#fetch(new URL(`/projects/${encodeURIComponent(projectId)}/checks`, this.#base), {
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

/** Only the checks' own typed refusal, such as PROJECT_CHECKS_NAME_REPEATED, names the failure; no other body text reaches the app. */
async function refusalCode(response: Response): Promise<string> {
  try {
    const body = await response.text();
    const code = body.length > 4096 ? undefined : (JSON.parse(body) as { readonly code?: unknown } | null)?.code;
    if (typeof code === "string" && /^PROJECT_CHECKS_[A-Z_]{2,48}$/u.test(code)) return code;
  } catch {
    // An unreadable body keeps the generic refusal.
  }
  return "PROJECT_CHECKS_REFUSED";
}
