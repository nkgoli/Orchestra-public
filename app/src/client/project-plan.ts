/** Send the human's plan decisions to the authenticated service with the plan version they saw and caller-owned idempotency identity. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { ProjectPlanDecision } from "../core/project-plan.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** HTTP adapter for phase and proposal decisions and the human's edits; it never advances the plan locally. */
export class ProjectPlanClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Capture the supplied service base, session authorization and injectable fetch transport. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Post one decision or edit batch to its route and require the service's acceptance. */
  async decide(projectId: string, decision: ProjectPlanDecision, idempotencyKey: string): Promise<number> {
    const segment = (value: string) => encodeURIComponent(value);
    const path = decision.kind === "stage"
      ? `/projects/${segment(projectId)}/plan/stages/${segment(decision.stageId)}/decision`
      : decision.kind === "proposal"
        ? `/projects/${segment(projectId)}/plan/proposals/${segment(decision.proposalId)}/decision`
        : `/projects/${segment(projectId)}/plan/${decision.kind === "edit" ? "edits" : "outline"}`;
    const body = decision.kind === "stage"
      ? { expectedVersion: decision.expectedVersion, approvalId: decision.approvalId, decision: decision.decision, idempotencyKey,
          ...(decision.decision === "anotherRound" ? { feedback: decision.feedback ?? "" } : {}) }
      : decision.kind === "proposal"
        ? { expectedVersion: decision.expectedVersion, decision: decision.decision, idempotencyKey,
            ...(decision.reason === undefined ? {} : { reason: decision.reason }) }
        : decision.kind === "edit"
          ? { expectedVersion: decision.expectedVersion, ops: decision.ops, idempotencyKey }
          : { expectedVersion: decision.expectedVersion, text: decision.text, idempotencyKey };
    const response = await this.#fetch(new URL(path, this.#base), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Orchestra-Session": this.#session },
      body: JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) throw serviceRequestFailure(response, await refusalCode(response));
    const value = await response.json() as { readonly accepted?: unknown; readonly version?: unknown };
    if (value.accepted !== true || typeof value.version !== "number") throw new Error("COCKPIT_PROJECT_PLAN_INVALID_RESPONSE");
    return value.version;
  }
}

/**
 * The plan's own typed refusal, such as PLAN_VERSION_CONFLICT, names the failure so its
 * diagnostic says why. Only that code family is admitted; any other code, title or detail in
 * the error body is never relayed into the app or its diagnostics.
 */
async function refusalCode(response: Response): Promise<string> {
  try {
    const body = await response.text();
    const code = body.length > 4096 ? undefined : (JSON.parse(body) as { readonly code?: unknown } | null)?.code;
    if (typeof code === "string" && /^PLAN_[A-Z_]{2,48}$/u.test(code)) return code;
  } catch {
    // An unreadable body keeps the generic refusal.
  }
  return "COCKPIT_PROJECT_PLAN_REFUSED";
}
