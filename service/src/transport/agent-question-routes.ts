/** ADR-323: the human's answer to one of the Agent's questions. Only the local human answers; agent credentials never do. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthenticatedSubject } from "./auth.js";

/** A picked choice with an optional note, a written answer, or a skip. */
export type AgentQuestionAnswerInput =
  | { readonly kind: "choice"; readonly choice: string; readonly note?: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "skip" };

export interface AgentQuestionRouteDependencies {
  /** Answers the open question once; a retried answer returns the same message. */
  answer(input: { readonly projectId: string; readonly questionId: string; readonly answer: AgentQuestionAnswerInput;
    readonly idempotencyKey: string }): Promise<{ readonly messageId: string }>;
  /** Local human session for a registered project. */
  authorize(subject: AuthenticatedSubject, projectId: string): boolean | Promise<boolean>;
}

/** Register the answer route. */
export function registerAgentQuestionRoutes(server: FastifyInstance, dependencies: AgentQuestionRouteDependencies): void {
  server.post("/projects/:projectId/questions/:questionId/answer", { bodyLimit: 16 * 1024 }, async (request) => {
    const params = object(request.params);
    keys(params, ["projectId", "questionId"]);
    const projectId = params["projectId"], questionId = params["questionId"];
    if (!identifier(projectId) || typeof questionId !== "string" || !/^question:[a-f0-9]{32}$/u.test(questionId)) throw invalid();
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
      throw failure("AGENT_QUESTION_NOT_FOUND", 404);
    }
    const body = object(request.body);
    keys(body, ["answer", "idempotencyKey"]);
    const result = await dependencies.answer({ projectId, questionId, answer: answer(body["answer"]), idempotencyKey: replayKey(request, body) });
    return { accepted: true, messageId: result.messageId };
  });
}

/** One well-formed answer; the service checks it against the question. */
function answer(value: unknown): AgentQuestionAnswerInput {
  const input = object(value);
  const text = (field: string, required: boolean): string | undefined => {
    const entry = input[field];
    if (entry === undefined && !required) return undefined;
    if (typeof entry !== "string" || entry.length > 2_000) throw invalid();
    return entry;
  };
  if (input["kind"] === "skip") {
    keys(input, ["kind"]);
    return { kind: "skip" };
  }
  if (input["kind"] === "text") {
    keys(input, ["kind", "text"]);
    return { kind: "text", text: text("text", true)! };
  }
  if (input["kind"] === "choice") {
    keys(input, ["kind", "choice", "note"]);
    const choice = text("choice", true)!, note = text("note", false);
    return note === undefined ? { kind: "choice", choice } : { kind: "choice", choice, note };
  }
  throw invalid();
}

/** The header and body replay keys must match. */
function replayKey(request: FastifyRequest, body: Record<string, unknown>): string {
  const key = body["idempotencyKey"];
  if (typeof key !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(key) || request.headers["idempotency-key"] !== key) throw invalid();
  return key;
}

/** Require a JSON object. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Reject unrecognized fields. */
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid();
}

/** A bounded identifier. */
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value);
}

/** Typed request failure. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Malformed answers are client errors. */
function invalid(): Error {
  return failure("AGENT_QUESTION_REQUEST_INVALID", 400);
}
