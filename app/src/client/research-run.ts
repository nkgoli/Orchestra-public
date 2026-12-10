/** ADR-354/P10RESEARCH-01: authenticated client for a research run's journal and the human's controls. Responses are parsed by the shared wire contract; a refusal names only its typed reason. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { parseResearchJournalPage, parseResearchRunControlReceipt } from "@orchestra/schemas/wire/research-run";
import type { ResearchJournalPageView, ResearchRunAction, ResearchRunControlReceiptView, ResearchRunLimits } from "../core/research-run.js";
import { serviceRequestFailure } from "./service-request-error.js";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** Loopback HTTP implementation of the journal read and the run's controls; it never changes a run locally. */
export class ResearchRunClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Retain the service bootstrap and injected HTTP implementation. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** One page of the journal after the given step, oldest first. */
  async journal(projectId: string, workItemId: string, after?: number, signal?: AbortSignal): Promise<ResearchJournalPageView> {
    const query = after === undefined ? "" : `?after=${after}`;
    return parseResearchJournalPage(await this.#request(`${taskPath(projectId, workItemId)}/research${query}`, "GET", undefined, signal), workItemId);
  }

  /** Send one control; a lost response is replayed under the same key, which the caller keeps until the service confirms it. */
  async control(projectId: string, workItemId: string, action: ResearchRunAction, idempotencyKey: string,
    limits: ResearchRunLimits = {}): Promise<ResearchRunControlReceiptView> {
    return parseResearchRunControlReceipt(await this.#request(`${taskPath(projectId, workItemId)}/research/${action}`, "POST",
      { idempotencyKey, ...(action === "resume" ? limits : {}) }), workItemId, action);
  }

  /** Send one authenticated request, refusing redirects and caching, with a bounded response. */
  async #request(path: string, method: "GET" | "POST", body?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const key = body?.["idempotencyKey"];
    const response = await this.#fetch(new URL(path, this.#base), {
      method,
      headers: {
        Accept: "application/json",
        "X-Orchestra-Session": this.#session,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(typeof key === "string" ? { "Idempotency-Key": key } : {}),
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw serviceRequestFailure(response, await refusalCode(response));
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new Error("RESEARCH_RUN_RESPONSE_TOO_LARGE");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("RESEARCH_RUN_RESPONSE_INVALID");
    }
  }
}

/** The project-scoped path of one Task. */
function taskPath(projectId: string, workItemId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(workItemId)}`;
}

/** Only the run's own typed refusal names the failure; no other body text reaches the app. */
async function refusalCode(response: Response): Promise<string> {
  try {
    const body = await response.text();
    const code = body.length > 4096 ? undefined : (JSON.parse(body) as { readonly code?: unknown } | null)?.code;
    if (typeof code === "string" && /^(?:RESEARCH|MANAGED_LIFECYCLE)_[A-Z_]{2,64}$/u.test(code)) return code;
  } catch {
    // An unreadable body keeps the generic refusal.
  }
  return "RESEARCH_RUN_REFUSED";
}
