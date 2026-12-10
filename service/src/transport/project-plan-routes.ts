/** ADR-311/312 human plan commands over loopback: approve a phase or ask for another round, accept or decline the Agent's proposed change, and edit the plan (step 3). Commands are typed, version-fenced and idempotent; the renderer never changes the plan any other way (UI-157). */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ProjectPlanError } from "../domain/index.js";

export interface ProjectPlanRouteCommand {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly projectId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

export interface ProjectPlanRouteDependencies {
  decideStage(command: ProjectPlanRouteCommand & {
    readonly stageId: string;
    readonly approvalId: string;
    readonly decision: "approve" | "anotherRound";
    readonly feedback?: string;
  }): Promise<{ readonly version: number }>;
  decideProposal(command: ProjectPlanRouteCommand & {
    readonly proposalId: string;
    readonly decision: "accept" | "decline";
    readonly reason?: string;
  }): Promise<{ readonly version: number }>;
  /** One batch of the human's own edits; version 0 starts a plan, from a playbook or not. The domain validates each operation. */
  edit(command: ProjectPlanRouteCommand & { readonly ops: readonly unknown[] }): Promise<{ readonly version: number }>;
  /** The human's typed outline, applied as one edit (ADR-312); an unchanged outline records nothing. */
  editOutline(command: ProjectPlanRouteCommand & { readonly text: string }): Promise<{ readonly version: number }>;
}

const NOT_FOUND = new Set(["PLAN_NOT_FOUND", "PLAN_STAGE_NOT_FOUND", "PLAN_PROPOSAL_NOT_FOUND", "PLAN_TASK_NOT_FOUND", "PLAN_PLAYBOOK_NOT_FOUND"]);
/** Malformed operations are the request's fault; everything else about the plan's state is a conflict. */
const INVALID = /^PLAN_(EDIT_INVALID|TEXT_TOO_LONG|ID_INVALID|CHOICES_INVALID|CHOICE_INVALID|TASK_ORDER_INVALID|ROUND_LIMIT_INVALID|OUTLINE_INVALID|TOO_MANY_STAGES|TOO_MANY_TASKS)$/u;

/** Human-only plan decisions and edits (PM-104/135, UI-171). */
export function registerProjectPlanRoutes(server: FastifyInstance, dependencies: ProjectPlanRouteDependencies): void {
  server.post("/projects/:projectId/plan/stages/:stageId/decision", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "stageId"], []);
    const body = object(request.body);
    exactKeys(body, ["expectedVersion", "approvalId", "decision", "idempotencyKey"], ["feedback"]);
    const decision = body["decision"];
    if (decision !== "approve" && decision !== "anotherRound") throw invalid();
    // Another round carries the human's feedback; an approval carries none.
    if ((decision === "anotherRound") !== (body["feedback"] !== undefined)) throw invalid();
    const result = await planCommand(() => dependencies.decideStage({
      ...coordinates(request, params), expectedVersion: positiveInteger(body["expectedVersion"]),
      stageId: planId(params["stageId"]), approvalId: identifier(body["approvalId"]), decision,
      ...(body["feedback"] === undefined ? {} : { feedback: boundedText(body["feedback"]) }),
      idempotencyKey: identifier(body["idempotencyKey"]),
    }));
    await reply.code(202).send({ accepted: true, version: result.version });
  });
  server.post("/projects/:projectId/plan/proposals/:proposalId/decision", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "proposalId"], []);
    const body = object(request.body);
    exactKeys(body, ["expectedVersion", "decision", "idempotencyKey"], ["reason"]);
    const decision = body["decision"];
    if (decision !== "accept" && decision !== "decline") throw invalid();
    const result = await planCommand(() => dependencies.decideProposal({
      ...coordinates(request, params), expectedVersion: positiveInteger(body["expectedVersion"]),
      proposalId: identifier(params["proposalId"]), decision,
      ...(body["reason"] === undefined ? {} : { reason: boundedText(body["reason"]) }),
      idempotencyKey: identifier(body["idempotencyKey"]),
    }));
    await reply.code(202).send({ accepted: true, version: result.version });
  });
  server.post("/projects/:projectId/plan/edits", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId"], []);
    const body = object(request.body);
    exactKeys(body, ["expectedVersion", "ops", "idempotencyKey"], []);
    const ops = body["ops"];
    if (!Array.isArray(ops) || ops.length === 0 || ops.length > 64) throw invalid();
    const expectedVersion = body["expectedVersion"];
    if (!Number.isSafeInteger(expectedVersion) || (expectedVersion as number) < 0) throw invalid();
    const result = await planCommand(() => dependencies.edit({
      ...coordinates(request, params), expectedVersion: expectedVersion as number, ops, idempotencyKey: identifier(body["idempotencyKey"]),
    }));
    await reply.code(202).send({ accepted: true, version: result.version });
  });
  server.post("/projects/:projectId/plan/outline", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId"], []);
    const body = object(request.body);
    exactKeys(body, ["expectedVersion", "text", "idempotencyKey"], []);
    const text = body["text"];
    if (typeof text !== "string" || text.length > 16_000 || text.includes("\0")) throw invalid();
    const expectedVersion = body["expectedVersion"];
    if (!Number.isSafeInteger(expectedVersion) || (expectedVersion as number) < 0) throw invalid();
    const result = await planCommand(() => dependencies.editOutline({
      ...coordinates(request, params), expectedVersion: expectedVersion as number, text, idempotencyKey: identifier(body["idempotencyKey"]),
    }));
    await reply.code(202).send({ accepted: true, version: result.version });
  });
}

/** Maps typed plan rejections to their HTTP meaning, keeping the stable code. */
async function planCommand<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ProjectPlanError)) throw error;
    const statusCode = NOT_FOUND.has(error.code) ? 404 : error.code === "PLAN_HUMAN_DECISION_REQUIRED" ? 403
      : INVALID.test(error.code) ? 400 : 409;
    throw Object.assign(new Error(error.code), { statusCode, orchestraReasonCode: error.code });
  }
}

/** Authenticated attribution plus the addressed project; handlers enforce human authority. */
function coordinates(request: FastifyRequest, params: Record<string, unknown>) {
  return { tenantId: request.orchestraAuth.tenantId, subjectId: request.orchestraAuth.subjectId, projectId: identifier(params["projectId"]) };
}

/** Requires an object before checking its fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Rejects missing required fields and any field that is neither required nor optional. */
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[]): void {
  const keys = Object.keys(value);
  if (required.some(key => !keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key))) throw invalid();
}

/** Bounded coordinates and replay identifiers. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)) throw invalid();
  return value;
}

/** A plan phase identifier, as the plan stores it. */
function planId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(value)) throw invalid();
  return value;
}

/** A plan version the human saw; a decision never targets an absent plan. */
function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw invalid();
  return value as number;
}

/** The human's feedback or reason: nonblank, bounded and free of NUL. */
function boundedText(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2000 || value.includes("\0")) throw invalid();
  return value.trim();
}

/** Malformed plan commands get the server's 400 envelope. */
function invalid(): Error {
  return Object.assign(new Error("invalid plan command request"), { statusCode: 400 });
}
