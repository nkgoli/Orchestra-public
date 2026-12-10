/** Human-authored project decisions over HTTP. Routes bind caller attribution and project revision; injected command handlers validate the decision and its authority. */
import type { FastifyInstance } from "fastify";

/** PM-134: session-human commands use the same validated decision vocabulary as the Lead. */
export function registerHumanProjectCommandRoutes(server: FastifyInstance, dependencies: {
  readonly context: (input: { readonly tenantId: string; readonly subjectId: string; readonly projectId: string }) => Promise<unknown>;
  readonly submit: (input: { readonly tenantId: string; readonly subjectId: string; readonly projectId: string;
    readonly projectRevision: number; readonly idempotencyKey: string; readonly decision: unknown; readonly replyToMessageId?: string }) => Promise<unknown>;
}): void {
  server.get("/phase10/projects/:projectId/commands", async (request, reply) => {
    const params = object(request.params);
    await reply.send(await dependencies.context({ ...request.orchestraAuth, projectId: identifier(params.projectId) }));
  });
  server.post("/phase10/projects/:projectId/commands", async (request, reply) => {
    const params = object(request.params);
    const body = object(request.body);
    if (Object.keys(body).some((key) => !["projectRevision", "idempotencyKey", "decision", "replyToMessageId"].includes(key)) ||
      !Number.isSafeInteger(body.projectRevision) || Number(body.projectRevision) < 1) throw invalid();
    await reply.code(202).send(await dependencies.submit({ ...request.orchestraAuth,
      projectId: identifier(params.projectId), projectRevision: Number(body.projectRevision),
      ...(body.replyToMessageId === undefined ? {} : { replyToMessageId: identifier(body.replyToMessageId) }),
      idempotencyKey: identifier(body.idempotencyKey), decision: body.decision }));
  });
}

/** Require object command/path envelopes before extracting human command coordinates. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Validate bounded project, reply-message and replay identifiers without accepting arbitrary text. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)) throw invalid();
  return value;
}

/** Classify malformed human command envelopes as request errors; semantic decisions are validated downstream. */
function invalid(): Error { return Object.assign(new Error("HUMAN_PROJECT_COMMAND_INVALID"), { statusCode: 400 }); }
