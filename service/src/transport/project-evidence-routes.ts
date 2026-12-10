/** ADR-350: serve the screenshots kept from the agents' browser tests, by content digest, under the human's project authority. */
import type { FastifyInstance } from "fastify";
import { isProjectEvidenceDigest, type ProjectEvidenceStorePort } from "../ports/index.js";

export interface ProjectEvidenceRouteDependencies {
  readonly store: Pick<ProjectEvidenceStorePort, "read">;
  readonly authorizer: {
    authorize(input: {
      readonly tenantId: string;
      readonly subjectId: string;
      readonly projectId: string;
    }): Promise<boolean>;
  };
}

/** Register the read-only screenshot route; unauthorized, unknown and never-kept images share one response. */
export function registerProjectEvidenceRoutes(server: FastifyInstance, dependencies: ProjectEvidenceRouteDependencies): void {
  server.get("/projects/:projectId/evidence/:sha256", async (request, reply) => {
    const params = request.params as Record<string, unknown> | undefined;
    const projectId = params?.["projectId"];
    const sha256 = params?.["sha256"];
    if (typeof projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(projectId) || !isProjectEvidenceDigest(sha256)) {
      throw Object.assign(new Error("EVIDENCE_REQUEST_INVALID"), { statusCode: 400 });
    }
    const allowed = await dependencies.authorizer.authorize({
      tenantId: request.orchestraAuth.tenantId, subjectId: request.orchestraAuth.subjectId, projectId,
    });
    if (!allowed) throw notFound();
    let image: Awaited<ReturnType<ProjectEvidenceStorePort["read"]>>;
    try {
      image = await dependencies.store.read(projectId, sha256);
    } catch {
      throw Object.assign(new Error("EVIDENCE_INTEGRITY_FAILED"), { statusCode: 409 });
    }
    if (image === undefined) throw notFound();
    await reply
      .header("Cache-Control", "no-store")
      .header("Content-Type", image.mediaType)
      .header("Content-Length", String(image.byteLength))
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'")
      .send(Buffer.from(image.bytes));
  });
}

/** Hide unauthorized, unknown and never-kept images behind one response. */
function notFound(): Error {
  return Object.assign(new Error("resource not found"), { statusCode: 404 });
}
