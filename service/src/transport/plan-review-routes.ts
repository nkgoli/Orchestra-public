/** Plan Version review transport: parse exact revision coordinates, optimistic versions and preview hashes before delegating the human decision. */
import type { FastifyInstance, FastifyRequest } from "fastify";

export interface PlanReviewRouteCommand {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly projectId: string;
  readonly planId: string;
  readonly versionId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export interface PlanReviewRouteDependencies {
  accept(command: PlanReviewRouteCommand & {
    readonly contentHash: string;
    readonly actionHash: string;
  }): Promise<void>;
  requestChanges(command: PlanReviewRouteCommand & {
    readonly reason: string;
  }): Promise<void>;
}

/** Human-only Plan Version review commands (REQ-105/106, PM-104/105). */
export function registerPlanReviewRoutes(
  server: FastifyInstance,
  dependencies: PlanReviewRouteDependencies,
): void {
  server.post(
    "/projects/:projectId/plans/:planId/versions/:versionId/accept",

    async (request, reply) => {
      const coordinates = coordinatesFrom(request);
      const body = object(request.body);
      exactKeys(body, [
        "expectedVersion",
        "contentHash",
        "actionHash",
        "idempotencyKey",
      ]);
      await dependencies.accept({
        ...coordinates,
        expectedVersion: positiveInteger(body["expectedVersion"]),
        contentHash: sha256(body["contentHash"]),
        actionHash: sha256(body["actionHash"]),
        idempotencyKey: identifier(body["idempotencyKey"]),
      });
      await reply.code(202).send({ accepted: true });
    },
  );
  server.post(
    "/projects/:projectId/plans/:planId/versions/:versionId/request-changes",

    async (request, reply) => {
      const coordinates = coordinatesFrom(request);
      const body = object(request.body);
      exactKeys(body, ["expectedVersion", "reason", "idempotencyKey"]);
      await dependencies.requestChanges({
        ...coordinates,
        expectedVersion: positiveInteger(body["expectedVersion"]),
        reason: boundedReason(body["reason"]),
        idempotencyKey: identifier(body["idempotencyKey"]),
      });
      await reply.code(202).send({ accepted: true });
    },
  );
}

/** Combine authenticated attribution with the exact project and Plan Version revision; command handlers enforce review authority. */
function coordinatesFrom(request: FastifyRequest) {
  const params = object(request.params);
  exactKeys(params, ["projectId", "planId", "versionId"]);
  return {
    tenantId: request.orchestraAuth.tenantId,
    subjectId: request.orchestraAuth.subjectId,
    projectId: identifier(params["projectId"]),
    planId: identifier(params["planId"]),
    versionId: identifier(params["versionId"]),
  };
}

/** Require object parameters and review bodies before checking their fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Reject missing or extra review fields so acceptance hashes and change-request reasons stay distinct. */
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw invalid();
  }
}

/** Require bounded review coordinates and replay identifiers instead of accepting arbitrary text. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)) {
    throw invalid();
  }
  return value;
}

/** Validate lowercase SHA-256 confirmation hashes, retaining an optional sha256: prefix for the command handler. */
function sha256(value: unknown): string {
  if (typeof value !== "string" || !/^(?:sha256:)?[a-f0-9]{64}$/u.test(value)) throw invalid();
  return value;
}

/** Require a positive aggregate version so a review cannot target an uncreated record. */
function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw invalid();
  return value as number;
}

/** Trim the authored repair reason after rejecting empty, oversized or NUL-containing text. */
function boundedReason(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 4_096 || value.includes("\0")) {
    throw invalid();
  }
  return value.trim();
}

/** Map malformed Plan Version review input to the server’s HTTP 400 envelope. */
function invalid(): Error {
  return Object.assign(new Error("invalid Plan Version review request"), { statusCode: 400 });
}
