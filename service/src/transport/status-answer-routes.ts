/** ADR-379, ADR-408: the project status the human's /status opens, written from the project view without waking the Agent. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ProjectIntelligenceView } from "@orchestra/schemas/wire/project-intelligence";
import type { StatusAnswerView } from "@orchestra/schemas/wire/status-answer";
import type { AuthenticatedSubject } from "./auth.js";

export interface StatusAnswerRouteDependencies {
  /** The quick status of a registered project, or undefined when there is no such project. */
  statusAnswer(scope: { readonly tenantId: string; readonly projectId: string; readonly question?: string }): Promise<StatusAnswerView | undefined>;
  intelligence?(projectId: string): Promise<ProjectIntelligenceView | undefined>;
  /** Local human session only; the project must be registered. */
  authorize(subject: AuthenticatedSubject, projectId: string): boolean | Promise<boolean>;
}

/** The longest question the quick status reads; it only picks which Tasks come first. */
const MAX_QUESTION_CHARS = 500;

/** Register the quick status read. An unknown project, or another reader, is not found; it reads and changes nothing else. */
export function registerStatusAnswerRoutes(server: FastifyInstance, dependencies: StatusAnswerRouteDependencies): void {
  server.get("/projects/:projectId/intelligence", async request => {
    const projectId = projectParam(request);
    if (Object.keys(object(request.query ?? {})).length) throw invalid();
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) throw notFound();
    const view = await dependencies.intelligence?.(projectId);
    if (view?.projectId !== projectId) throw notFound();
    return view;
  });
  server.get("/projects/:projectId/status-answer", async (request): Promise<StatusAnswerView> => {
    const projectId = projectParam(request);
    const question = questionParam(request.query);
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) throw notFound();
    const answer = await dependencies.statusAnswer({ tenantId: request.orchestraAuth.tenantId, projectId,
      ...(question === undefined ? {} : { question }) });
    if (answer === undefined) throw notFound();
    return answer;
  });
}

/** Read and validate the project path parameter. */
function projectParam(request: FastifyRequest): string {
  const params = object(request.params);
  const projectId = params["projectId"];
  if (Object.keys(params).some((key) => key !== "projectId") || typeof projectId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(projectId)) throw invalid();
  return projectId;
}

/** The optional question `q`, trimmed; anything else in the query is a client error. */
function questionParam(query: unknown): string | undefined {
  const fields = object(query ?? {});
  if (Object.keys(fields).some((key) => key !== "q")) throw invalid();
  const value = fields["q"];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_QUESTION_CHARS) throw invalid();
  const question = value.trim();
  return question.length === 0 ? undefined : question;
}

/** Require a JSON object. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** A malformed read is a client error. */
function invalid(): Error {
  return failure("STATUS_ANSWER_REQUEST_INVALID", 400);
}

/** One answer for an unknown project and for another reader, so the route reveals nothing. */
function notFound(): Error {
  return failure("STATUS_ANSWER_NOT_FOUND", 404);
}

/** A typed refusal the error envelope carries. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}
