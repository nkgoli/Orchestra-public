/** ADR-319: send the human's answer to the Agent's request to hand a stalled Task to a fresh subagent, with the Task version they saw and caller-owned idempotency identity. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { TaskTakeoverDecision } from "../core/task-takeover.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** HTTP adapter for takeover answers; it never changes the Task locally. */
export class TaskTakeoverClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Capture the supplied service base, session authorization and injectable fetch transport. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Post one answer and require the service's acceptance; returns the Task's new version. */
  async decide(projectId: string, decision: TaskTakeoverDecision, idempotencyKey: string): Promise<number> {
    const path = `/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(decision.taskId)}/takeover/decision`;
    const response = await this.#fetch(new URL(path, this.#base), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Orchestra-Session": this.#session,
        "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ expectedVersion: decision.expectedVersion, decision: decision.decision, idempotencyKey }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) throw serviceRequestFailure(response, await refusalCode(response));
    const value = await response.json() as { readonly accepted?: unknown; readonly version?: unknown };
    if (value.accepted !== true || typeof value.version !== "number") throw new Error("COCKPIT_TASK_TAKEOVER_INVALID_RESPONSE");
    return value.version;
  }
}

/** Only the takeover's own typed refusal, such as TASK_TAKEOVER_NOT_PENDING, names the failure; no other body text reaches the app. */
async function refusalCode(response: Response): Promise<string> {
  try {
    const body = await response.text();
    const code = body.length > 4096 ? undefined : (JSON.parse(body) as { readonly code?: unknown } | null)?.code;
    if (typeof code === "string" && /^TASK_(TAKEOVER|RETRY|RECOVERY)_[A-Z_]{2,48}$/u.test(code)) return code;
  } catch {
    // An unreadable body keeps the generic refusal.
  }
  return "COCKPIT_TASK_TAKEOVER_REFUSED";
}
