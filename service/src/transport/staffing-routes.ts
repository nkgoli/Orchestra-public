/** Project-scoped staffing projections, human transition commands and agent suggestions (STAFF-102/120/121, ADR-040). Resolved actor authority separates suggestion emission from human assignment decisions; denied projects remain undisclosed. */

import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  StaffingAuthority,
  StaffingService,
  SuggestionAuthority,
  StaffingSuggestionService,
  RosterAssignment,
} from "../application/index.js";
import { previewRoleChange, projectRoster } from "../application/index.js";
import type {
  CanonicalValue,
  SafePointBoundary,
  TransitionCommand,
  TransitionModel,
} from "../domain/index.js";
import { canonicalize } from "../domain/index.js";

export interface StaffingRouteAuthorizer {
  authorize(input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly projectId: string;
  }): Promise<
    | { readonly status: "denied" }
    | {
        readonly status: "authorized";
        readonly staffing: StaffingAuthority;
        readonly suggestion: SuggestionAuthority;
      }
  >;
}

/** Reads the staffing state the projections are computed from. */
export interface StaffingReadModel {
  assignments(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<readonly RosterAssignment[]>;
  transitions(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<readonly TransitionModel[]>;
  /** Subjects other than the named one who hold the same duty (STAFF-114). */
  coOwners(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly scopeId: string;
    readonly excludingSubjectId: string;
  }): Promise<readonly string[]>;
}

export interface StaffingRouteDependencies {
  readonly staffing: StaffingService;
  readonly suggestions: StaffingSuggestionService;
  readonly readModel: StaffingReadModel;
  readonly authorizer: StaffingRouteAuthorizer;
  readonly digest: (preimage: string) => string;
}

const BOUNDARIES: readonly SafePointBoundary[] = [
  "idle",
  "endOfTurn",
  "checkpoint",
  "workItemComplete",
  "timeBoundary",
];

/** Register roster/preview reads, explicit transition commands and suggestion actions; no route chooses staffing changes automatically. */
export function registerStaffingRoutes(
  server: FastifyInstance,
  dependencies: StaffingRouteDependencies,
): void {
  // ---- STAFF-120: roster -------------------------------------------------
  server.get("/phase3/staffing/roster", async (request, reply) => {
    const query = object(request.query);
    exactKeys(query, ["projectId"]);
    const projectId = identifier(query["projectId"]);
    const { staffing } = await authorize(request, dependencies, projectId);

    const scope = { tenantId: staffing.tenantId, projectId };
    const entries = projectRoster(
      await dependencies.readModel.assignments(scope),
      await dependencies.readModel.transitions(scope),
    );
    await reply.send({ entries });
  });

  // ---- STAFF-121/114: change-role preview ---------------------------------
  //
  // POST rather than GET: the preview is computed from a body, and a preview URL that
  // could be shared or logged would carry subject identities in a query string.
  server.post("/phase3/staffing/role-change/preview", async (request, reply) => {
    const body = object(request.body);
    exactOptionalKeys(
      body,
      ["projectId", "scopeId", "subjectId", "toRoleVersion", "boundary",
       "successorSubjectId", "expectedFromRoleVersion"],
      ["successorSubjectId", "expectedFromRoleVersion"],
    );
    const projectId = identifier(body["projectId"]);
    const { staffing } = await authorize(request, dependencies, projectId);

    const scopeId = identifier(body["scopeId"]);
    const subjectId = identifier(body["subjectId"]);
    const successor = body["successorSubjectId"];
    const expectedFrom = body["expectedFromRoleVersion"];
    const scope = { tenantId: staffing.tenantId, projectId };

    const preview = previewRoleChange(
      {
        scopeId,
        subjectId,
        toRoleVersion: identifier(body["toRoleVersion"]),
        boundary: boundary(body["boundary"]),
        ...(successor === undefined ? {} : { successorSubjectId: identifier(successor) }),
        ...(expectedFrom === undefined
          ? {}
          : { expectedFromRoleVersion: identifier(expectedFrom) }),
      },
      {
        assignments: await dependencies.readModel.assignments(scope),
        transitions: await dependencies.readModel.transitions(scope),
        coOwnerSubjectIds: await dependencies.readModel.coOwners({
          ...scope,
          scopeId,
          excludingSubjectId: subjectId,
        }),
      },
    );
    await reply.send({ preview });
  });

  // ---- ADR-040 §2: transitions, human-authenticated only ------------------
  server.post("/phase3/staffing/transitions", async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, [
      "projectId", "transitionId", "scopeId", "predecessorAttemptId",
      "sourceRoleVersion", "targetRoleVersion", "boundary", "idempotencyKey",
    ]);
    const { staffing, suggestion } = await authorize(request, dependencies, identifier(body["projectId"]));
    requireHuman(suggestion);

    const transitionId = identifier(body["transitionId"]);
    const idempotencyKey = identifier(body["idempotencyKey"]);
    const proposal = {
      transitionId,
      scopeId: identifier(body["scopeId"]),
      // Replaced by the service with the authenticated subject; sent only so the
      // proposal type is complete.
      requestedBy: staffing.actor.id,
      predecessorAttemptId: identifier(body["predecessorAttemptId"]),
      sourceRoleVersion: identifier(body["sourceRoleVersion"]),
      targetRoleVersion: identifier(body["targetRoleVersion"]),
      boundary: boundary(body["boundary"]),
      idempotencyKey,
      expectedVersions: {},
    };
    const result = await dependencies.staffing.propose(
      {
        idempotencyKey,
        idempotencyFingerprint: staffingFingerprint(
          dependencies,
          staffing,
          "propose",
          {
            transitionId,
            scopeId: proposal.scopeId,
            predecessorAttemptId: proposal.predecessorAttemptId,
            sourceRoleVersion: proposal.sourceRoleVersion,
            targetRoleVersion: proposal.targetRoleVersion,
            boundary: proposal.boundary,
          },
        ),
        transitionId,
        proposal,
      },
      staffing,
    );
    if (!result.ok) throw conflict(result.rejection);
    await reply.code(201).send({ transition: result.model });
  });

  server.post("/phase3/staffing/transitions/:transitionId/commands", async (request, reply) => {
    const params = object(request.params);
    const body = object(request.body);
    exactOptionalKeys(body, ["projectId", "kind", "idempotencyKey", "reason", "outcome"],
      ["reason", "outcome"]);
    const { staffing, suggestion } = await authorize(request, dependencies, identifier(body["projectId"]));
    requireHuman(suggestion);

    const transitionId = identifier(params["transitionId"]);
    const idempotencyKey = identifier(body["idempotencyKey"]);
    const command = transitionCommand(body);
    const result = await dependencies.staffing.apply(
      {
        idempotencyKey,
        idempotencyFingerprint: staffingFingerprint(
          dependencies,
          staffing,
          "apply",
          { transitionId, command } as unknown as CanonicalValue,
        ),
        transitionId,
        command,
      },
      staffing,
    );
    if (!result.ok) throw conflict(result.rejection);
    await reply.code(202).send({ transition: result.model });
  });

  server.post("/phase3/staffing/transitions/:transitionId/cutover", async (request, reply) => {
    const params = object(request.params);
    const body = object(request.body);
    // No predecessor and no target role: both are read from committed state (P3-34 F1).
    exactKeys(body, ["projectId", "idempotencyKey"]);
    const { staffing, suggestion } = await authorize(request, dependencies, identifier(body["projectId"]));
    requireHuman(suggestion);

    const transitionId = identifier(params["transitionId"]);
    const idempotencyKey = identifier(body["idempotencyKey"]);
    const result = await dependencies.staffing.commitCutover(
      {
        idempotencyKey,
        idempotencyFingerprint: staffingFingerprint(
          dependencies,
          staffing,
          "cutover",
          { transitionId },
        ),
        transitionId,
      },
      staffing,
    );
    if (!result.ok) throw conflict(result.rejection);
    await reply.code(202).send({ transition: result.model, recovered: result.recovered });
  });

  // ---- STAFF-102: suggestions ---------------------------------------------
  server.get("/phase3/staffing/suggestions", async (request, reply) => {
    const query = object(request.query);
    exactKeys(query, ["projectId"]);
    const { suggestion } = await authorize(request, dependencies, identifier(query["projectId"]));
    const suggestions = await dependencies.suggestions.open(suggestion);
    await reply.send({
      suggestions: suggestions.map((item) => ({
        ...item,
        // Recipient-safe labels belong to the server projection. Until the directory and
        // work-item title projections are composed here, opaque IDs are the honest label.
        emittedByDisplayName: item.emittedByAgentId,
        affectedWorkItemTitle: item.affectedWorkItemId,
      })),
    });
  });

  server.get("/phase3/staffing/transitions", async (request, reply) => {
    const query = object(request.query);
    exactKeys(query, ["projectId"]);
    const projectId = identifier(query["projectId"]);
    const { staffing } = await authorize(request, dependencies, projectId);
    const transitions = await dependencies.readModel.transitions({
      tenantId: staffing.tenantId,
      projectId,
    });
    await reply.send({
      cards: transitions.map((model) => ({
        transitionId: model.transitionId,
        scopeLabel: model.scopeId,
        assignmentState: assignmentState(model),
        ownerBefore: model.predecessorAttemptId,
        ownerAfter: model.successorAttemptId ?? model.predecessorAttemptId,
        boundary: model.boundary,
        occurredAt: "recorded",
        ...(model.reason === undefined ? {} : { reason: model.reason }),
      })),
    });
  });

  server.post("/phase3/staffing/suggestions", async (request, reply) => {
    const body = object(request.body);
    // No emittedByAgentId: identity comes from authentication (P3-34 F1 on P3-33).
    exactKeys(body, [
      "projectId", "scopeId", "affectedWorkItemId", "suggestedRoleVersion",
      "reason", "idempotencyKey",
    ]);
    const { suggestion } = await authorize(request, dependencies, identifier(body["projectId"]));
    const created = await dependencies.suggestions.emit(
      {
        scopeId: identifier(body["scopeId"]),
        affectedWorkItemId: identifier(body["affectedWorkItemId"]),
        suggestedRoleVersion: identifier(body["suggestedRoleVersion"]),
        reason: boundedText(body["reason"], 4 * 1024),
        idempotencyKey: identifier(body["idempotencyKey"]),
      },
      suggestion,
    );
    await reply.code(201).send({ suggestion: created });
  });

  server.post("/phase3/staffing/suggestions/:suggestionId/assign", async (request, reply) => {
    const params = object(request.params);
    const body = object(request.body);
    exactKeys(body, ["projectId", "idempotencyKey"]);
    const { suggestion } = await authorize(request, dependencies, identifier(body["projectId"]));
    // Assign returns a composer prefill. It creates no transition — the human's own
    // submission to /transitions does that (ADR-040 §2).
    const result = await dependencies.suggestions.assign(
      {
        suggestionId: identifier(params["suggestionId"]),
        idempotencyKey: identifier(body["idempotencyKey"]),
      },
      suggestion,
    );
    await reply.code(202).send({ suggestion: result.suggestion, prefill: result.prefill });
  });

  server.post("/phase3/staffing/suggestions/:suggestionId/dismiss", async (request, reply) => {
    const params = object(request.params);
    const body = object(request.body);
    exactKeys(body, ["projectId", "idempotencyKey"]);
    const { suggestion } = await authorize(request, dependencies, identifier(body["projectId"]));
    const dismissed = await dependencies.suggestions.dismiss(
      {
        suggestionId: identifier(params["suggestionId"]),
        idempotencyKey: identifier(body["idempotencyKey"]),
      },
      suggestion,
    );
    await reply.code(202).send({ suggestion: dismissed });
  });
}

/** Bind a staffing replay fingerprint to operation, tenant/project, resolved actor and canonical payload. */
function staffingFingerprint(
  dependencies: Pick<StaffingRouteDependencies, "digest">,
  authority: StaffingAuthority,
  operation: "propose" | "apply" | "cutover",
  payload: CanonicalValue,
): string {
  return dependencies.digest(
    canonicalize([
      "orchestra.staffing-route-command.v1",
      operation,
      authority.tenantId,
      authority.projectId,
      authority.actor.kind,
      authority.actor.id,
      payload,
    ]),
  );
}

/** Resolve staffing and suggestion grants together while hiding denied projects. */
async function authorize(
  request: FastifyRequest,
  dependencies: StaffingRouteDependencies,
  projectId: string,
): Promise<{
  readonly staffing: StaffingAuthority;
  readonly suggestion: SuggestionAuthority;
}> {
  const decision = await dependencies.authorizer.authorize({
    tenantId: request.orchestraAuth.tenantId,
    subjectId: request.orchestraAuth.subjectId,
    projectId,
  });
  // 404, not 403: an inaccessible project is indistinguishable from a missing one.
  if (decision.status !== "authorized") throw notFound();
  return { staffing: decision.staffing, suggestion: decision.suggestion };
}

/** Require a human actor from resolved authority before reaching transition handlers; the service enforces the same rule (ADR-040). */
function requireHuman(suggestion: SuggestionAuthority): void {
  if (suggestion.actorKind !== "human") throw notFound();
}

/** Project transition state into roster status, giving an already-fenced predecessor priority. */
function assignmentState(model: TransitionModel):
  | "active"
  | "pendingAcceptance"
  | "pendingApproval"
  | "scheduled"
  | "quiescing"
  | "switching"
  | "fenced" {
  if (model.predecessorFenced) return "fenced";
  switch (model.state) {
    case "acceptanceRequired": return "pendingAcceptance";
    case "approvalRequired": return "pendingApproval";
    case "scheduled": return "scheduled";
    case "quiescing":
    case "pausedForDecision": return "quiescing";
    case "applying":
    case "verifying": return "switching";
    default: return "active";
  }
}

/** Parse supported transition decisions. cutoverCommitted is excluded because the dedicated cutover route derives predecessor/target coordinates from committed state. */
function transitionCommand(body: Record<string, unknown>): TransitionCommand {
  const kind = String(body["kind"]);
  const reason = body["reason"] === undefined ? undefined : boundedText(body["reason"], 4096);

  switch (kind) {
    case "evaluate":
    case "accept":
    case "approve":
    case "boundaryReached":
    case "quiesced":
    case "quiesceTimeout":
    case "verified":
    case "cancel":
      return { kind };
    case "decline":
    case "deny":
    case "verificationFailed":
      if (reason === undefined) throw invalid();
      return { kind, reason };
    case "evaluated": {
      const outcome = String(body["outcome"]);
      if (!["eligible", "needsAcceptance", "needsApproval", "ineligible"].includes(outcome)) {
        throw invalid();
      }
      return {
        kind,
        outcome: outcome as "eligible" | "needsAcceptance" | "needsApproval" | "ineligible",
        ...(reason === undefined ? {} : { reason }),
      };
    }
    default:
      throw invalid();
  }
}

/** Admit only the published safe-point boundary vocabulary. */
function boundary(value: unknown): SafePointBoundary {
  const candidate = String(value);
  if (!(BOUNDARIES as readonly string[]).includes(candidate)) throw invalid();
  return candidate as SafePointBoundary;
}

/** Require object staffing envelopes before accessing parameters or command fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Require precisely the fields of a fixed staffing operation. */
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length ||
      actual.some((key, index) => key !== wanted[index])) throw invalid();
}

/** Reject unknown fields and require the allowed fields that are not explicitly optional. */
function exactOptionalKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  optional: readonly string[],
): void {
  const actual = Object.keys(value);
  if (actual.some((key) => !allowed.includes(key)) ||
      allowed.some((key) => !optional.includes(key) && !actual.includes(key))) {
    throw invalid();
  }
}

/** Validate bounded project, assignment, transition and replay identifiers. */
function identifier(value: unknown): string {
  if (typeof value !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)) throw invalid();
  return value;
}

/** Bound authored reasons and reject NUL while preserving the original text. */
function boundedText(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max ||
      value.includes("\0")) throw invalid();
  return value;
}

/** Classify malformed staffing commands as request errors. */
function invalid(): Error {
  return Object.assign(new Error("invalid staffing request"), { statusCode: 400 });
}

/** Conceal unauthorized staffing state or actor access behind a missing-resource response. */
function notFound(): Error {
  return Object.assign(new Error("resource not found"), { statusCode: 404 });
}

/** Preserve a rejected transition’s reason internally while marking the command as a state conflict. */
function conflict(rejection: string): Error {
  return Object.assign(new Error(rejection), { statusCode: 409 });
}
