/** ADR-373: send the human's Reset and retry with caller-owned idempotency identity; the service restarts the stuck work. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { ProjectResetOutcome, ProjectResetRequest } from "../core/project-reset.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** HTTP adapter for the reset; it never changes Tasks locally. */
export class ProjectResetClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Capture the supplied service base, session authorization and injectable fetch transport. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Post one reset and return how many Tasks restarted and how many could not. */
  async reset(projectId: string, request: ProjectResetRequest, idempotencyKey: string): Promise<ProjectResetOutcome> {
    const response = await this.#fetch(new URL(`/projects/${encodeURIComponent(projectId)}/reset`, this.#base), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Orchestra-Session": this.#session },
      body: JSON.stringify({ idempotencyKey, ...(request.taskIds === undefined ? {} : { workItemIds: request.taskIds }),
        ...(request.providerRetry === undefined ? {} : { providerRetry: request.providerRetry }) }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) throw serviceRequestFailure(response, "COCKPIT_PROJECT_RESET_REFUSED");
    const value = await response.json() as { readonly status?: unknown; readonly restarted?: unknown; readonly failed?: unknown };
    if (value.status !== "reset" || !Array.isArray(value.restarted) || !Array.isArray(value.failed)) {
      throw new Error("COCKPIT_PROJECT_RESET_INVALID_RESPONSE");
    }
    return { restarted: value.restarted.length, failed: value.failed.length };
  }
}
