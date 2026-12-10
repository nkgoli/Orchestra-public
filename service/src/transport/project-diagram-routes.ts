/** ADR-315 human diagram routes over loopback: read a diagram to draw it, and remove one after confirming. The Agent draws diagrams; the renderer never changes one any other way (UI-157). */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ProjectDiagramError } from "../domain/index.js";

export interface ProjectDiagramRouteQuery {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly projectId: string;
  readonly name: string;
}

export interface ProjectDiagramRouteDependencies {
  /** One diagram's view at its latest revision or an earlier one; undefined when it does not exist. */
  read(query: ProjectDiagramRouteQuery & { readonly revision?: number }): Promise<object | undefined>;
  /** Removes one diagram at the revision the human saw. */
  remove(command: ProjectDiagramRouteQuery & { readonly expectedRevision: number; readonly idempotencyKey: string }): Promise<{ readonly revision: number }>;
}

/** A missing diagram, a stale revision and malformed requests keep their stable codes and HTTP meaning. */
const NOT_FOUND = new Set(["DIAGRAM_NOT_FOUND"]);
const CONFLICTS = new Set(["DIAGRAM_REVISION_CONFLICT", "DIAGRAM_IDEMPOTENCY_CONFLICT", "DIAGRAM_LIMIT_REACHED"]);

/** Human diagram reads and removal (UI-172). */
export function registerProjectDiagramRoutes(server: FastifyInstance, dependencies: ProjectDiagramRouteDependencies): void {
  server.get("/projects/:projectId/diagrams/:name", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name"], []);
    const query = object(request.query);
    exactKeys(query, [], ["revision"]);
    const revision = query["revision"] === undefined ? undefined : revisionNumber(query["revision"]);
    const diagram = await diagramCommand(() => dependencies.read({ ...coordinates(request, params), ...(revision === undefined ? {} : { revision }) }));
    if (diagram === undefined) throw Object.assign(new Error("DIAGRAM_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "DIAGRAM_NOT_FOUND" });
    await reply.header("Cache-Control", "no-store").send({ diagram });
  });
  server.post("/projects/:projectId/diagrams/:name/remove", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name"], []);
    const body = object(request.body);
    exactKeys(body, ["expectedRevision", "idempotencyKey"], []);
    const expectedRevision = body["expectedRevision"];
    if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) throw invalid();
    const result = await diagramCommand(() => dependencies.remove({ ...coordinates(request, params), expectedRevision: expectedRevision as number,
      idempotencyKey: identifier(body["idempotencyKey"]) }));
    await reply.code(202).send({ accepted: true, revision: result.revision });
  });
}

/** Maps typed diagram rejections to their HTTP meaning, keeping the stable code. */
async function diagramCommand<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ProjectDiagramError)) throw error;
    const statusCode = NOT_FOUND.has(error.code) ? 404 : CONFLICTS.has(error.code) ? 409 : 400;
    throw Object.assign(new Error(error.code), { statusCode, orchestraReasonCode: error.code });
  }
}

/** Authenticated attribution plus the addressed project and diagram; handlers enforce human authority. */
function coordinates(request: FastifyRequest, params: Record<string, unknown>): ProjectDiagramRouteQuery {
  return { tenantId: request.orchestraAuth.tenantId, subjectId: request.orchestraAuth.subjectId, projectId: identifier(params["projectId"]),
    name: diagramName(params["name"]) };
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

/** A diagram's name, as cited `Diagrams/<name>`. */
function diagramName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(value)) throw invalid();
  return value;
}

/** A revision in a query string. */
function revisionNumber(value: unknown): number {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,8}$/u.test(value)) throw invalid();
  return Number(value);
}

/** Malformed diagram requests get the server's 400 envelope. */
function invalid(): Error {
  return Object.assign(new Error("invalid diagram request"), { statusCode: 400 });
}
