/** Requirement Set review transport: parse exact revision coordinates, optimistic versions and preview hashes before delegating the human decision. */
import type { FastifyInstance, FastifyRequest } from "fastify";

export interface RequirementReviewRouteCommand {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly projectId: string;
  readonly requirementSetId: string;
  readonly versionId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export interface RequirementReviewRouteDependencies {
  accept(command: RequirementReviewRouteCommand & {
    readonly semanticDiffHash: string;
    readonly impactHash: string;
    readonly actionHash: string;
  }): Promise<void>;
  requestChanges(command: RequirementReviewRouteCommand & {
    readonly reason: string;
  }): Promise<void>;
}

/** Human-only Requirement Set review commands (REQ-102/103/104). */
export function registerRequirementReviewRoutes(
  server: FastifyInstance,
  dependencies: RequirementReviewRouteDependencies,
): void {
  server.post(
    "/projects/:projectId/requirement-sets/:requirementSetId/versions/:versionId/accept",

    async (request, reply) => {
      const coordinates = coordinatesFrom(request);
      const body = object(request.body);
      exactKeys(body, [
        "expectedVersion",
        "semanticDiffHash",
        "impactHash",
        "actionHash",
        "idempotencyKey",
      ]);
      await dependencies.accept({
        ...coordinates,
        expectedVersion: positiveInteger(body["expectedVersion"]),
        semanticDiffHash: sha256(body["semanticDiffHash"]),
        impactHash: sha256(body["impactHash"]),
        actionHash: sha256(body["actionHash"]),
        idempotencyKey: identifier(body["idempotencyKey"]),
      });
      await reply.code(202).send({ accepted: true });
    },
  );
  server.post(
    "/projects/:projectId/requirement-sets/:requirementSetId/versions/:versionId/request-changes",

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

/** Combine authenticated attribution with the exact project and Requirement Set revision; command handlers enforce review authority. */
function coordinatesFrom(request: FastifyRequest) {
  const params = object(request.params);
  exactKeys(params, ["projectId", "requirementSetId", "versionId"]);
  return {
    tenantId: request.orchestraAuth.tenantId,
    subjectId: request.orchestraAuth.subjectId,
    projectId: identifier(params["projectId"]),
    requirementSetId: identifier(params["requirementSetId"]),
    versionId: identifier(params["versionId"]),
  };
}

/** Require object parameters and review bodies before checking their fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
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

/** Map malformed Requirement Set review input to the server’s HTTP 400 envelope. */
function invalid(): Error {
  return Object.assign(new Error("invalid Requirement Set review request"), { statusCode: 400 });
}
