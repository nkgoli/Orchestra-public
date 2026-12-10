/** ADR-354: the human's research run routes — read a run's journal, and Pause, Resume, Finish or Stop it — for the local session only. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ResearchJournalPageView, ResearchRunControlReceiptView } from "@orchestra/schemas/wire/research-run";
import type { AuthenticatedSubject } from "./auth.js";

export type ResearchRunControlAction = ResearchRunControlReceiptView["action"];

export interface ResearchRunRouteDependencies {
  /** One page of the Task's journal after a step, with the run's brief, evaluator and questions. */
  journal(input: { readonly projectId: string; readonly workItemId: string; readonly after: number }): Promise<ResearchJournalPageView>;
  /** Applies the human's control and starts the owner again when Resume or Finish needs it. */
  control(input: { readonly projectId: string; readonly workItemId: string; readonly action: ResearchRunControlAction;
    readonly maxMinutes?: number; readonly maxAttempts?: number; readonly idempotencyKey: string;
    readonly subjectId: string; readonly correlationId: string }): Promise<ResearchRunControlReceiptView>;
  /** Local human session only; the project must be registered. */
  authorize(subject: AuthenticatedSubject, projectId: string): boolean | Promise<boolean>;
}

const ACTIONS: readonly ResearchRunControlAction[] = ["pause", "resume", "finish", "stop"];

/** Register the journal and control routes. */
export function registerResearchRunRoutes(server: FastifyInstance, dependencies: ResearchRunRouteDependencies): void {
  /** Agent credentials never read or steer a run through these routes; another project reads as not found. */
  const authorize = async (request: FastifyRequest, projectId: string): Promise<void> => {
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
      throw failure("RESEARCH_RUN_NOT_FOUND", 404);
    }
  };
  server.get("/projects/:projectId/tasks/:workItemId/research", async (request) => {
    const { projectId, workItemId } = taskParams(request);
    await authorize(request, projectId);
    const query = object(request.query ?? {});
    keys(query, ["after"]);
    const after = query["after"] === undefined ? 0 : typeof query["after"] === "string" && /^(?:0|[1-9][0-9]{0,4})$/u.test(query["after"]) ? Number(query["after"]) : -1;
    if (after < 0) throw invalid();
    return dependencies.journal({ projectId, workItemId, after });
  });
  server.post("/projects/:projectId/tasks/:workItemId/research/:action", async (request) => {
    const params = object(request.params);
    const action = params["action"];
    if (!ACTIONS.includes(action as ResearchRunControlAction)) throw invalid();
    const { projectId, workItemId } = taskParams(request, ["projectId", "workItemId", "action"]);
    await authorize(request, projectId);
    const body = object(request.body);
    keys(body, action === "resume" ? ["idempotencyKey", "maxMinutes", "maxAttempts"] : ["idempotencyKey"]);
    const limit = (name: "maxMinutes" | "maxAttempts") => {
      const value = body[name];
      if (value === undefined) return {};
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw invalid();
      return { [name]: value };
    };
    return dependencies.control({ projectId, workItemId, action: action as ResearchRunControlAction, ...limit("maxMinutes"), ...limit("maxAttempts"),
      idempotencyKey: replayKey(request, body), subjectId: request.orchestraAuth.subjectId, correlationId: request.orchestraCorrelationId });
  });
}

/** Read and validate the project and Task path parameters. */
function taskParams(request: FastifyRequest, allowed: readonly string[] = ["projectId", "workItemId"]): { readonly projectId: string; readonly workItemId: string } {
  const params = object(request.params);
  keys(params, allowed);
  if (!identifier(params["projectId"]) || !identifier(params["workItemId"])) throw invalid();
  return { projectId: params["projectId"] as string, workItemId: params["workItemId"] as string };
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
function identifier(value: unknown): boolean {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,511}$/u.test(value);
}

/** A typed request failure with its reason code. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Malformed research requests are client errors. */
function invalid(): Error {
  return failure("RESEARCH_RUN_REQUEST_INVALID", 400);
}
