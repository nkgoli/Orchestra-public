/** ADR-343: the human's undo of a request's merges. Only the local human session undoes; agent credentials never do. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuthenticatedSubject } from "./auth.js";

export interface RequestUndoRouteDependencies {
  /** Undo every merge of the request's results on the project branch, once. */
  undo(input: { readonly projectId: string; readonly requestId: string; readonly idempotencyKey: string }): Promise<{
    readonly status: "ready" | "undoing" | "undone" | "blocked";
    readonly commitSha?: string;
    readonly reasonCode?: string;
  }>;
  /** Local human session for a registered project. */
  authorize(subject: AuthenticatedSubject, projectId: string): boolean | Promise<boolean>;
}

/** Register the request undo route. */
export function registerRequestUndoRoutes(server: FastifyInstance, dependencies: RequestUndoRouteDependencies): void {
  server.post("/projects/:projectId/requests/:requestId/undo", async (request) => {
    const params = object(request.params);
    keys(params, ["projectId", "requestId"]);
    const projectId = params["projectId"], requestId = params["requestId"];
    if (!identifier(projectId) || !identifier(requestId)) throw invalid();
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
      throw failure("REQUEST_NOT_FOUND", 404);
    }
    const body = object(request.body);
    keys(body, ["idempotencyKey"]);
    const result = await dependencies.undo({ projectId, requestId, idempotencyKey: replayKey(request, body) });
    return {
      requestId, status: result.status,
      ...(result.commitSha === undefined ? {} : { commitSha: result.commitSha }),
      ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }),
    };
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

/** Malformed undo requests are client errors. */
function invalid(): Error {
  return failure("REQUEST_UNDO_REQUEST_INVALID", 400);
}
