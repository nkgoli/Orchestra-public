/**
 * ADR-316 step 2 (UI-173): the human's artifact catalog routes over loopback, for the Artifacts
 * menu's counts and lists (ADR-407). A list is one page of one type, with search and a media kind,
 * and the counts per type; a read is one artifact's content; a media read is an Input's or a
 * delivered file's image or PDF bytes, to preview in place. Reads grant no authority and change nothing.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";

export interface ProjectArtifactRouteQuery {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly projectId: string;
}

export interface ProjectArtifactRouteDependencies {
  /** One page of artifacts, newest first, with the counts per type. */
  list(query: ProjectArtifactRouteQuery & { readonly type?: string; readonly text?: string; readonly media?: string; readonly after?: string }): Promise<object>;
  /** One artifact's content, or one file a deliverable holds. */
  read(query: ProjectArtifactRouteQuery & { readonly id: string; readonly path?: string }): Promise<object>;
  /** An Input's or a delivered file's image or PDF bytes. */
  media(query: ProjectArtifactRouteQuery & { readonly id: string; readonly path?: string }): Promise<{ readonly content: Uint8Array; readonly mediaType: string }>;
}

/** Catalog refusals keep their stable codes and HTTP meaning. */
const NOT_FOUND = new Set(["ARTIFACT_NOT_FOUND", "ARTIFACT_VERSION_UNAVAILABLE", "ARTIFACT_MEDIA_UNAVAILABLE"]);

/** Human artifact lists, reads and previews (UI-173). */
export function registerProjectArtifactRoutes(server: FastifyInstance, dependencies: ProjectArtifactRouteDependencies): void {
  server.get("/projects/:projectId/artifacts", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId"], []);
    const query = object(request.query);
    exactKeys(query, [], ["type", "text", "media", "after"]);
    const filter = {
      ...(query["type"] === undefined ? {} : { type: text(query["type"], 20) }),
      ...(query["text"] === undefined ? {} : { text: text(query["text"], 120) }),
      ...(query["media"] === undefined ? {} : { media: text(query["media"], 20) }),
      ...(query["after"] === undefined ? {} : { after: text(query["after"], 160) }),
    };
    const page = await artifactCommand(() => dependencies.list({ ...coordinates(request, params), ...filter }));
    await reply.header("Cache-Control", "no-store").send(page);
  });
  for (const operation of ["read", "media"] as const) {
    server.get(`/projects/:projectId/artifacts/${operation}`, async (request, reply) => {
      const params = object(request.params);
      exactKeys(params, ["projectId"], []);
      const query = object(request.query);
      exactKeys(query, ["id"], ["path"]);
      const address = { ...coordinates(request, params), id: text(query["id"], 160), ...(query["path"] === undefined ? {} : { path: text(query["path"], 512) }) };
      if (operation === "read") {
        await reply.header("Cache-Control", "no-store").send(await artifactCommand(() => dependencies.read(address)));
        return;
      }
      const file = await artifactCommand(() => dependencies.media(address));
      await reply
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Disposition", "attachment")
        .type(file.mediaType).send(Buffer.from(file.content));
    });
  }
}

/** Maps the catalog's typed refusals to their HTTP meaning, keeping the stable code. */
async function artifactCommand<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "ProjectArtifactError") throw error;
    const code = error.message;
    throw Object.assign(new Error(code), { statusCode: NOT_FOUND.has(code) ? 404 : 400, orchestraReasonCode: code });
  }
}

/** Authenticated attribution plus the addressed project; handlers enforce human authority. */
function coordinates(request: FastifyRequest, params: Record<string, unknown>): ProjectArtifactRouteQuery {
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

/** Bounded coordinates. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)) throw invalid();
  return value;
}

/** A bounded, non-empty query value; the catalog checks its meaning. */
function text(value: unknown, limit: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > limit) throw invalid();
  return value;
}

/** Malformed artifact requests get the server's 400 envelope. */
function invalid(): Error {
  return Object.assign(new Error("invalid artifact request"), { statusCode: 400 });
}
