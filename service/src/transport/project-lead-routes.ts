/** Human Project Lead designation and eligible-candidate projection. Server-resolved policy and assignment generations bind the decision; displayed candidate coordinates do not grant authority. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ProjectLeadAuthorizationError,
  ProjectLeadConflictError,
  ProjectLeadEligibilityError,
  type ProjectLeadAuthority,
  type ProjectLeadService,
} from "../application/index.js";
import type { ProjectLeadAssignmentRef } from "../domain/index.js";

export interface ProjectLeadCandidateProjection {
  readonly assignment: ProjectLeadAssignmentRef;
  readonly displayName: string;
}

export interface ProjectLeadCandidateReadModel {
  eligible(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<readonly ProjectLeadCandidateProjection[]>;
}

export interface ProjectLeadRouteAuthorization {
  readonly authority: ProjectLeadAuthority;
  readonly responsibilityCatalogVersion: string;
  readonly scopeVersion: string;
  readonly policyVersion: string;
}

export interface ProjectLeadRouteAuthorizer {
  authorize(input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly projectId: string;
  }): Promise<
    | { readonly status: "denied" }
    | ({ readonly status: "authorized" } & ProjectLeadRouteAuthorization)
  >;
}

export interface ProjectLeadRouteDependencies {
  readonly service: Pick<ProjectLeadService, "attention" | "designate">;
  readonly candidates: ProjectLeadCandidateReadModel;
  readonly authorizer: ProjectLeadRouteAuthorizer;
  readonly digest: (preimage: string) => string;
}

/**
 * Human staffing surface for ADR-053.
 *
 * The client echoes the assignment coordinates from the server projection. They carry no
 * authority: ProjectLeadService resolves and revalidates them before a first append.
 * Keeping them in the command also lets an exact retry recover its durable receipt before
 * a now-inactive candidate is reconsidered (baseline 14.2).
 */
export function registerProjectLeadRoutes(
  server: FastifyInstance,
  dependencies: ProjectLeadRouteDependencies,
): void {
  server.get("/phase4/project-lead", async (request, reply) => {
    const query = object(request.query);
    exactKeys(query, ["projectId"]);
    const projectId = identifier(query["projectId"]);
    const authorization = await authorize(
      request,
      dependencies,
      projectId,
    );
    const attention = await dependencies.service.attention(
      authorization.authority,
    );
    const candidates = attention.status === "needsProjectLead"
      ? await loadCandidates(dependencies, authorization.authority)
      : [];
    await reply.send({
      attention,
      candidates: candidates.map(({ assignment, displayName }) => ({
        assignmentId: assignment.assignmentId,
        logicalAgentId: assignment.logicalAgentId,
        displayName,
        assignmentGeneration: assignment.assignmentGeneration,
        responsibilityGeneration:
          assignment.responsibilityGeneration,
      })),
    });
  });

  server.post("/phase4/project-lead/designate", async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, [
      "projectId",
      "assignmentId",
      "assignmentGeneration",
      "responsibilityGeneration",
      "expectedVersion",
      "expectedGeneration",
      "idempotencyKey",
    ]);
    const projectId = identifier(body["projectId"]);
    const authorization = await authorize(
      request,
      dependencies,
      projectId,
    );
    requireHuman(authorization.authority);
    const assignmentId = identifier(body["assignmentId"]);
    const assignmentGeneration =
      positiveInteger(body["assignmentGeneration"]);
    const responsibilityGeneration =
      positiveInteger(body["responsibilityGeneration"]);
    const idempotencyKey = identifier(body["idempotencyKey"]);
    const expectedVersion = nonNegativeInteger(body["expectedVersion"]);
    const expectedGeneration =
      nonNegativeInteger(body["expectedGeneration"]);
    const fingerprint = dependencies.digest(
      JSON.stringify([
        "orchestra-project-lead-designate-http-v1",
        authorization.authority.tenantId,
        projectId,
        assignmentId,
        assignmentGeneration,
        responsibilityGeneration,
        authorization.responsibilityCatalogVersion,
        authorization.scopeVersion,
        authorization.policyVersion,
        expectedVersion,
        expectedGeneration,
      ]),
    );
    try {
      const result = await dependencies.service.designate(
        {
          assignmentId,
          expectedAssignmentGeneration: assignmentGeneration,
          expectedResponsibilityGeneration: responsibilityGeneration,
          designationReasonRef: `command:${idempotencyKey}`,
          responsibilityCatalogVersion:
            authorization.responsibilityCatalogVersion,
          scopeVersion: authorization.scopeVersion,
          policyVersion: authorization.policyVersion,
          idempotencyKey,
          idempotencyFingerprint: fingerprint,
          expectedVersion,
          expectedGeneration,
        },
        authorization.authority,
      );
      const attention = await dependencies.service.attention(
        authorization.authority,
      );
      await reply.code(result.recovered ? 200 : 201).send({
        attention,
        recovered: result.recovered,
      });
    } catch (error) {
      if (
        error instanceof ProjectLeadAuthorizationError ||
        error instanceof ProjectLeadConflictError ||
        error instanceof ProjectLeadEligibilityError
      ) {
        throw error instanceof ProjectLeadAuthorizationError
          ? notFound()
          : conflict();
      }
      throw error;
    }
  });
}

/** Resolve project authority plus current policy/catalog versions, concealing denied projects. */
async function authorize(
  request: FastifyRequest,
  dependencies: ProjectLeadRouteDependencies,
  projectId: string,
): Promise<ProjectLeadRouteAuthorization> {
  const decision = await dependencies.authorizer.authorize({
    tenantId: request.orchestraAuth.tenantId,
    subjectId: request.orchestraAuth.subjectId,
    projectId,
  });
  if (decision.status !== "authorized") throw notFound();
  return decision;
}

/** Bound the candidate projection and reject duplicate assignment IDs or invalid display-name lengths. */
async function loadCandidates(
  dependencies: ProjectLeadRouteDependencies,
  authority: ProjectLeadAuthority,
): Promise<readonly ProjectLeadCandidateProjection[]> {
  const candidates = await dependencies.candidates.eligible({
    tenantId: authority.tenantId,
    projectId: authority.projectId,
  });
  if (candidates.length > 1_000) throw new Error("candidate limit exceeded");
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (
      seen.has(candidate.assignment.assignmentId) ||
      candidate.displayName.length === 0 ||
      candidate.displayName.length > 256
    ) {
      throw new Error("invalid Project Lead candidate projection");
    }
    seen.add(candidate.assignment.assignmentId);
  }
  return candidates;
}

/** Permit designation only when resolved authority identifies a human/user actor. */
function requireHuman(authority: ProjectLeadAuthority): void {
  if (
    authority.actor.kind !== "human" &&
    authority.actor.kind !== "user"
  ) {
    throw notFound();
  }
}

/** Require object query/command envelopes before reading designation coordinates. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Require exactly the projected assignment, generation and replay fields expected by the command. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw invalid();
  }
}

/** Validate bounded project, assignment and replay identifiers. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
  ) {
    throw invalid();
  }
  return value;
}

/** Allow zero for an initial Lead aggregate version/generation while rejecting unsafe numeric values. */
function nonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw invalid();
  }
  return value as number;
}

/** Require an existing positive assignment or responsibility generation. */
function positiveInteger(value: unknown): number {
  const candidate = nonNegativeInteger(value);
  if (candidate < 1) throw invalid();
  return candidate;
}

/** Map malformed designation input to a request error. */
function invalid(): Error {
  return Object.assign(new Error("invalid Project Lead request"), {
    statusCode: 400,
  });
}

/** Conceal inaccessible Lead records and unauthorized actor kinds behind one result. */
function notFound(): Error {
  return Object.assign(new Error("resource not found"), {
    statusCode: 404,
  });
}

/** Report stale designation state or changed eligibility as a concurrency conflict. */
function conflict(): Error {
  return Object.assign(new Error("Project Lead state changed"), {
    statusCode: 409,
  });
}
