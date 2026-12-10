/**
 * ADR-319: the human's answer to the Agent's request to hand a stalled Task to a fresh subagent. ADR-356: "agent" hands the
 * Task to a fresh subagent of the Agent, with or without a request. Only the local human decides; agent credentials never do.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthenticatedSubject } from "./auth.js";

export interface TaskTakeoverRouteDependencies {
  /** Allow or decline the pending takeover of the exact Task version the human saw. */
  decide(input: { readonly projectId: string; readonly workItemId: string; readonly expectedVersion: number;
    readonly decision: "allow" | "decline" | "agent"; readonly idempotencyKey: string }): Promise<{ readonly version: number }>;
  /** Local human session for a registered project. */
  authorize(subject: AuthenticatedSubject, projectId: string): boolean | Promise<boolean>;
}

/** Register the takeover decision route. */
export function registerTaskTakeoverRoutes(server: FastifyInstance, dependencies: TaskTakeoverRouteDependencies): void {
  server.post("/projects/:projectId/tasks/:workItemId/takeover/decision", async (request) => {
    const params = object(request.params);
    keys(params, ["projectId", "workItemId"]);
    const projectId = params["projectId"], workItemId = params["workItemId"];
    if (!identifier(projectId) || !identifier(workItemId)) throw invalid();
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
      throw failure("TASK_TAKEOVER_NOT_FOUND", 404);
    }
    const body = object(request.body);
    keys(body, ["expectedVersion", "decision", "idempotencyKey"]);
    const expectedVersion = body["expectedVersion"], decision = body["decision"];
    if (!Number.isSafeInteger(expectedVersion) || Number(expectedVersion) < 1 || (decision !== "allow" && decision !== "decline" && decision !== "agent")) throw invalid();
    const result = await dependencies.decide({ projectId, workItemId, expectedVersion: Number(expectedVersion), decision,
      idempotencyKey: replayKey(request, body) });
    return { accepted: true, version: result.version };
  });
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

/** Malformed takeover decisions are client errors. */
function invalid(): Error {
  return failure("TASK_TAKEOVER_REQUEST_INVALID", 400);
}
