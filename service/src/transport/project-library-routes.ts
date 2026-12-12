/** Only a registered project's local human can access saved instructions and release evidence. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ProjectLibrary } from "../application/index.js";
import type { AuthenticatedSubject } from "./auth.js";

function refuse(code: string, statusCode: number): never {
  throw Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

export function registerProjectLibraryRoutes(server: FastifyInstance, deps: {
  library: ProjectLibrary;
  authorize(subject: AuthenticatedSubject, projectId: string): Promise<boolean>;
}) {
  const project = async (request: FastifyRequest) => {
    const { projectId } = request.params as { projectId: string };
    if (request.orchestraAuth.method !== "localSession" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(projectId) ||
        !await deps.authorize(request.orchestraAuth, projectId)) refuse("PROJECT_LIBRARY_NOT_FOUND", 404);
    if (Object.keys(request.query ?? {}).length) refuse("PROJECT_LIBRARY_INVALID", 400);
    return projectId;
  };
  for (const collection of ["workflows", "releases"] as const) {
    const path = "/projects/:projectId/library/" + collection;
    server.get(path, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return deps.library.read(await project(request), collection);
    });
    server.put(path, { bodyLimit: 140 * 1024 }, async request => {
      const projectId = await project(request);
      const body = request.body as Record<string, unknown>;
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 3 ||
          typeof body["expectedVersion"] !== "number" || typeof body["idempotencyKey"] !== "string" ||
          !/^[A-Za-z0-9:._-]{1,128}$/u.test(body["idempotencyKey"]) ||
          request.headers["idempotency-key"] !== body["idempotencyKey"]) refuse("PROJECT_LIBRARY_INVALID", 400);
      return deps.library.save(projectId, collection, { items: body["items"], expectedVersion: body["expectedVersion"],
        idempotencyKey: body["idempotencyKey"], subjectId: request.orchestraAuth.subjectId, correlationId: request.orchestraCorrelationId });
    });
  }
}
