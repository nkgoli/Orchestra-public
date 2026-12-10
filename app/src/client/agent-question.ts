/** ADR-323: send the human's answer to one of the Agent's questions, with caller-owned idempotency identity. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { AgentQuestionReply } from "../core/agent-question.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** HTTP adapter for answers; the answer appears in the conversation only once the service commits it. */
export class AgentQuestionClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Capture the supplied service base, session authorization and injectable fetch transport. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Post one answer and require the service's acceptance; returns the answer's message id. */
  async answer(projectId: string, reply: AgentQuestionReply, idempotencyKey: string): Promise<string> {
    const path = `/projects/${encodeURIComponent(projectId)}/questions/${encodeURIComponent(reply.questionId)}/answer`;
    const response = await this.#fetch(new URL(path, this.#base), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-Orchestra-Session": this.#session,
        "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ answer: reply.answer, idempotencyKey }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) throw serviceRequestFailure(response, await refusalCode(response));
    const value = await response.json() as { readonly accepted?: unknown; readonly messageId?: unknown };
    if (value.accepted !== true || typeof value.messageId !== "string") throw new Error("COCKPIT_AGENT_QUESTION_INVALID_RESPONSE");
    return value.messageId;
  }
}

/** Only the answer's own typed refusal, such as AGENT_QUESTION_ALREADY_ANSWERED, names the failure; no other body text reaches the app. */
async function refusalCode(response: Response): Promise<string> {
  try {
    const body = await response.text();
    const code = body.length > 4096 ? undefined : (JSON.parse(body) as { readonly code?: unknown } | null)?.code;
    if (typeof code === "string" && /^AGENT_QUESTION_[A-Z_]{2,48}$/u.test(code)) return code;
  } catch {
    // An unreadable body keeps the generic refusal.
  }
  return "COCKPIT_AGENT_QUESTION_REFUSED";
}
