/** Local, read-only access to one registered project's bounded reliability history. */
import type { FastifyInstance } from "fastify";
import type { ProjectReliability } from "@orchestra/schemas/wire/project-reliability";
import type { AuthenticatedSubject } from "./auth.js";

/** Enforce the same local project access as Task detail before reading any records. */
export function registerReliabilityRoutes(server: FastifyInstance, dependencies: {
  authorize(subject: AuthenticatedSubject, projectId: string): Promise<boolean>;
  read(projectId: string, offset: number): Promise<ProjectReliability>;
}) {
  server.get("/projects/:projectId/reliability", async request => {
    const { projectId } = request.params as { projectId: string };
    const query = request.query as Record<string, unknown>;
    const offset = query["offset"] ?? "0";
    if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(projectId) || Object.keys(query).some(key => key !== "offset") ||
        typeof offset !== "string" || !/^(?:0|[1-9][0-9]*)$/u.test(offset) || !Number.isSafeInteger(Number(offset))) {
      throw Object.assign(new Error("PROJECT_RELIABILITY_REQUEST_INVALID"), { statusCode: 400 });
    }
    if (request.orchestraAuth.method !== "localSession" ||
        !await dependencies.authorize(request.orchestraAuth, projectId)) {
      throw Object.assign(new Error("PROJECT_RELIABILITY_NOT_FOUND"), { statusCode: 404 });
    }
    return dependencies.read(projectId, Number(offset));
  });
}
