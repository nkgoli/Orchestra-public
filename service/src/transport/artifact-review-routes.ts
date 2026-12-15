/** Local-human review commands and exact sealed-file reads. Never expose a path beneath a live checkout. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { parseReviewSource, reviewFailure, type ArtifactReviewService } from "../application/index.js";
import type { AuthenticatedSubject } from "./auth.js";

/** Only the authenticated desktop can approve a revision. Agent sessions and remote chat cannot mutate this ledger. */
export function registerArtifactReviewRoutes(server: FastifyInstance, dependencies: {
  readonly gameBuilds?: {
    list(projectId: string): Promise<readonly object[]>;
    inspect(projectId: string, revision: string): Promise<readonly { name: string; count: number; png: Uint8Array }[]>;
  };
  readonly reviews: Pick<ArtifactReviewService, "file" | "library" | "save">;
  readonly authorize: (subject: AuthenticatedSubject, projectId: string) => Promise<boolean>;
  readonly changed: (projectId: string) => void;
}) {
  const route = "/projects/:projectId/artifact-reviews";
  const localProject = async (request: FastifyRequest, file = false) => {
    const { projectId } = request.params as { projectId: string };
    if (request.orchestraAuth.method !== "localSession" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(projectId) ||
        !await dependencies.authorize(request.orchestraAuth, projectId)) reviewFailure("ARTIFACT_REVIEW_NOT_FOUND", 404);
    if (!file && Object.keys(request.query ?? {}).length) reviewFailure("ARTIFACT_REVIEW_INVALID", 400);
    return projectId;
  };
  server.get(route, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return dependencies.reviews.library(await localProject(request));
  });
  server.post(route, async (request, reply) => {
    const projectId = await localProject(request);
    await dependencies.reviews.save(projectId, request.orchestraAuth.subjectId, request.body);
    dependencies.changed(projectId);
    reply.header("Cache-Control", "no-store");
    return dependencies.reviews.library(projectId);
  });
  // Inventory is passive. A local inspection opens only the exact verified revision in a separate browser.
  server.get(route + "/games", async (request, reply) => {
    const projectId = await localProject(request);
    reply.header("Cache-Control", "no-store");
    return { builds: await dependencies.gameBuilds?.list(projectId) ?? [] };
  });
  server.post(route + "/games", async (request, reply) => {
    const projectId = await localProject(request);
    const body = request.body as { outputRevision?: unknown } | null;
    if (!body || Object.keys(body).length !== 1 || typeof body.outputRevision !== "string" ||
        !/^[a-f0-9]{64}$/u.test(body.outputRevision)) reviewFailure("ARTIFACT_REVIEW_INVALID", 400);
    if (!dependencies.gameBuilds) reviewFailure("ARTIFACT_REVIEW_NOT_FOUND", 404);
    const models = await dependencies.gameBuilds.inspect(projectId, body.outputRevision);
    reply.header("Cache-Control", "no-store");
    return { models: models.map(({ name, count, png }) => ({ name, count, png: Buffer.from(png).toString("base64") })) };
  });
  server.get(route + "/file", async (request, reply) => {
    const projectId = await localProject(request, true);
    const file = await dependencies.reviews.file(projectId, parseReviewSource(request.query));
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff")
      .header("Content-Disposition", "attachment").header("Content-Security-Policy", "default-src 'none'")
      .type(file.mediaType).send(Buffer.from(file.content));
  });
}
