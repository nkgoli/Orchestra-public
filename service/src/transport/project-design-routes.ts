/**
 * ADR-360 human design routes over loopback: read a design to draw it in Design mode, save the human's edit as its next revision, and
 * remove one after confirming. ADR-366: read one screen as an image the packaged Chromium drew. ADR-404: grant a live view link for an
 * HTML design, which Design mode opens only in its isolated view. ADR-484: read the theme catalog for a design, filtered as the human
 * asks, and apply a theme the human picks as the design's next revision. ADR-485: list the design templates with a picture of each, and
 * start a new design from the one the human picks.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ProjectDesignImageError } from "../application/index.js";
import { ProjectDesignError, ProjectDesignThemeFilterError, parseProjectDesignThemeFilter, type ProjectDesignThemeFilter } from "../domain/index.js";

export interface ProjectDesignRouteQuery {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly projectId: string;
  readonly name: string;
}

/** ADR-485: the addressed project, for reads that name no design. */
export type ProjectDesignProjectQuery = Omit<ProjectDesignRouteQuery, "name">;

export interface ProjectDesignRouteDependencies {
  /** One design's view at its latest revision or an earlier one; undefined when it does not exist. */
  read(query: ProjectDesignRouteQuery & { readonly revision?: number }): Promise<object | undefined>;
  /** Saves the human's whole design at the revision they edited (0 makes a new one); resolves with the saved design's view. */
  save(command: ProjectDesignRouteQuery & { readonly expectedRevision: number; readonly design: Record<string, unknown>; readonly idempotencyKey: string }): Promise<object>;
  /** Removes one design at the revision the human saw. */
  remove(command: ProjectDesignRouteQuery & { readonly expectedRevision: number; readonly idempotencyKey: string }): Promise<{ readonly revision: number }>;
  /** ADR-366: one screen's PNG at the latest revision or an earlier one, drawn once and kept. */
  image?(query: ProjectDesignRouteQuery & { readonly screen: string; readonly revision?: number }): Promise<{ readonly revision: number; readonly bytes: Uint8Array }>;
  /** ADR-498: an HTML screen's elements placed on its picture, for pointing; absent when screens cannot be drawn. */
  elements?(query: ProjectDesignRouteQuery & { readonly screen: string; readonly revision?: number }): Promise<object>;
  /** ADR-404: a design view link for one screen, the first by default, that expires; Design mode opens it only in its isolated view. */
  view?(query: ProjectDesignRouteQuery & { readonly screen?: string; readonly revision?: number }):
    Promise<{ readonly url: string; readonly expiresAtMs: number; readonly revision: number; readonly screen?: { readonly id: string }; readonly width: number }>;
  /** ADR-484: the theme catalog for one design at its latest revision, filtered; undefined when the design does not exist. */
  themes(query: ProjectDesignRouteQuery & { readonly filter: ProjectDesignThemeFilter }): Promise<object | undefined>;
  /** ADR-484: applies a catalog theme to the design at the revision the human saw; resolves with the saved design's view. */
  applyTheme(command: ProjectDesignRouteQuery & { readonly expectedRevision: number; readonly theme: string; readonly idempotencyKey: string }): Promise<object>;
  /** ADR-485: the design templates a new design starts from. */
  templates(query: ProjectDesignProjectQuery): Promise<object>;
  /** ADR-485: one template screen's PNG on the template's theme, the first by default, drawn once and kept. */
  templateImage?(query: ProjectDesignProjectQuery & { readonly template: string; readonly screen?: string }): Promise<{ readonly bytes: Uint8Array }>;
  /** ADR-485: a new design from a template, titled as the human titles it; resolves with the saved design's view. */
  createFromTemplate(command: ProjectDesignRouteQuery & { readonly template: string; readonly title?: string; readonly idempotencyKey: string }): Promise<object>;
}

/** A missing design, a stale revision and malformed requests keep their stable codes and HTTP meaning. */
const NOT_FOUND = new Set(["DESIGN_NOT_FOUND"]);
const CONFLICTS = new Set(["DESIGN_REVISION_CONFLICT", "DESIGN_IDEMPOTENCY_CONFLICT", "DESIGN_LIMIT_REACHED"]);

/** Human design reads, saves and removal (UI-175). */
export function registerProjectDesignRoutes(server: FastifyInstance, dependencies: ProjectDesignRouteDependencies): void {
  server.get("/projects/:projectId/designs/:name", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name"], []);
    const query = object(request.query);
    exactKeys(query, [], ["revision"]);
    const revision = query["revision"] === undefined ? undefined : revisionNumber(query["revision"]);
    const design = await designCommand(() => dependencies.read({ ...coordinates(request, params), ...(revision === undefined ? {} : { revision }) }));
    if (design === undefined) throw Object.assign(new Error("DESIGN_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "DESIGN_NOT_FOUND" });
    await reply.header("Cache-Control", "no-store").send({ design });
  });
  server.post("/projects/:projectId/designs/:name", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name"], []);
    const body = object(request.body);
    exactKeys(body, ["expectedRevision", "design", "idempotencyKey"], []);
    const expectedRevision = body["expectedRevision"];
    if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0) throw invalid();
    const design = await designCommand(() => dependencies.save({ ...coordinates(request, params), expectedRevision: expectedRevision as number,
      design: object(body["design"]), idempotencyKey: identifier(body["idempotencyKey"]) }));
    await reply.code(202).send({ accepted: true, design });
  });
  server.post("/projects/:projectId/designs/:name/remove", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name"], []);
    const body = object(request.body);
    exactKeys(body, ["expectedRevision", "idempotencyKey"], []);
    const expectedRevision = body["expectedRevision"];
    if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) throw invalid();
    const result = await designCommand(() => dependencies.remove({ ...coordinates(request, params), expectedRevision: expectedRevision as number,
      idempotencyKey: identifier(body["idempotencyKey"]) }));
    await reply.code(202).send({ accepted: true, revision: result.revision });
  });
  server.get("/projects/:projectId/designs/:name/screens/:screen/image", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name", "screen"], []);
    const query = object(request.query);
    exactKeys(query, [], ["revision"]);
    const revision = query["revision"] === undefined ? undefined : revisionNumber(query["revision"]);
    const image = dependencies.image;
    if (image === undefined) throw Object.assign(new Error("DESIGN_RENDER_UNAVAILABLE"), { statusCode: 503, orchestraReasonCode: "DESIGN_RENDER_UNAVAILABLE" });
    const result = await designCommand(() => image({ ...coordinates(request, params), screen: designName(params["screen"]),
      ...(revision === undefined ? {} : { revision }) }));
    await reply
      .header("Cache-Control", "no-store")
      .header("Content-Type", "image/png")
      .header("Content-Length", String(result.bytes.byteLength))
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'")
      .header("X-Orchestra-Design-Revision", String(result.revision))
      .send(Buffer.from(result.bytes));
  });
  // ADR-498: the elements of an HTML screen at a revision, placed on the picture the image route draws, for pointing.
  server.get("/projects/:projectId/designs/:name/screens/:screen/elements", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name", "screen"], []);
    const query = object(request.query);
    exactKeys(query, [], ["revision"]);
    const revision = query["revision"] === undefined ? undefined : revisionNumber(query["revision"]);
    const elements = dependencies.elements;
    if (elements === undefined) throw Object.assign(new Error("DESIGN_RENDER_UNAVAILABLE"), { statusCode: 503, orchestraReasonCode: "DESIGN_RENDER_UNAVAILABLE" });
    const map = await designCommand(() => elements({ ...coordinates(request, params), screen: designName(params["screen"]),
      ...(revision === undefined ? {} : { revision }) }));
    await reply.header("Cache-Control", "no-store").send({ elements: map });
  });
  // ADR-484: the service filters the catalog and resolves the design's suggestions; Design mode renders what it gets.
  server.get("/projects/:projectId/designs/:name/themes", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name"], []);
    const query = object(request.query);
    exactKeys(query, [], ["mode", "mood", "fits", "color"]);
    const catalog = await designCommand(() => dependencies.themes({ ...coordinates(request, params), filter: parseProjectDesignThemeFilter(query) }));
    if (catalog === undefined) throw Object.assign(new Error("DESIGN_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "DESIGN_NOT_FOUND" });
    await reply.header("Cache-Control", "no-store").send({ catalog });
  });
  server.post("/projects/:projectId/designs/:name/theme", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name"], []);
    const body = object(request.body);
    exactKeys(body, ["theme", "expectedRevision", "idempotencyKey"], []);
    const expectedRevision = body["expectedRevision"];
    if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) throw invalid();
    const design = await designCommand(() => dependencies.applyTheme({ ...coordinates(request, params), expectedRevision: expectedRevision as number,
      theme: designName(body["theme"]), idempotencyKey: identifier(body["idempotencyKey"]) }));
    await reply.code(202).send({ accepted: true, design });
  });
  // ADR-485: the templates, a picture of each, and a new design started from one; the service copies a template and never picks one.
  server.get("/projects/:projectId/design-templates", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId"], []);
    exactKeys(object(request.query), [], []);
    const catalog = await designCommand(() => dependencies.templates(projectCoordinates(request, params)));
    await reply.header("Cache-Control", "no-store").send({ catalog });
  });
  server.get("/projects/:projectId/design-templates/:template/image", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "template"], []);
    const query = object(request.query);
    exactKeys(query, [], ["screen"]);
    const templateImage = dependencies.templateImage;
    if (templateImage === undefined) throw Object.assign(new Error("DESIGN_RENDER_UNAVAILABLE"), { statusCode: 503, orchestraReasonCode: "DESIGN_RENDER_UNAVAILABLE" });
    const result = await designCommand(() => templateImage({ ...projectCoordinates(request, params), template: designName(params["template"]),
      ...(query["screen"] === undefined ? {} : { screen: designName(query["screen"]) }) }));
    await reply
      .header("Cache-Control", "no-store")
      .header("Content-Type", "image/png")
      .header("Content-Length", String(result.bytes.byteLength))
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'")
      .send(Buffer.from(result.bytes));
  });
  server.post("/projects/:projectId/designs/:name/template", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name"], []);
    const body = object(request.body);
    exactKeys(body, ["template", "idempotencyKey"], ["title"]);
    const title = body["title"];
    if (title !== undefined && (typeof title !== "string" || title.length > 200)) throw invalid();
    const design = await designCommand(() => dependencies.createFromTemplate({ ...coordinates(request, params), template: designName(body["template"]),
      ...(title === undefined ? {} : { title: title as string }), idempotencyKey: identifier(body["idempotencyKey"]) }));
    await reply.code(202).send({ accepted: true, design });
  });
  // ADR-404: the link goes only to the human's client, which hands it to the isolated view; it is never stored or logged.
  server.post("/projects/:projectId/designs/:name/view", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId", "name"], []);
    const body = object(request.body ?? {});
    exactKeys(body, [], ["revision", "screen"]);
    const revision = body["revision"];
    if (revision !== undefined && (!Number.isSafeInteger(revision) || (revision as number) < 1)) throw invalid();
    const view = dependencies.view;
    if (view === undefined) throw Object.assign(new Error("DESIGN_RENDER_UNAVAILABLE"), { statusCode: 503, orchestraReasonCode: "DESIGN_RENDER_UNAVAILABLE" });
    const result = await designCommand(() => view({ ...coordinates(request, params), ...(body["screen"] === undefined ? {} : { screen: designName(body["screen"]) }),
      ...(revision === undefined ? {} : { revision: revision as number }) }));
    await reply.header("Cache-Control", "no-store").send({ url: result.url, expiresAt: new Date(result.expiresAtMs).toISOString(), revision: result.revision,
      ...(result.screen === undefined ? {} : { screen: result.screen.id }), width: result.width });
  });
}

/** Maps typed design rejections to their HTTP meaning, keeping the stable code. */
async function designCommand<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProjectDesignImageError) throw Object.assign(new Error(error.code), { statusCode: error.statusCode, orchestraReasonCode: error.code });
    if (error instanceof ProjectDesignThemeFilterError) throw Object.assign(new Error(error.message), { statusCode: 400, orchestraReasonCode: error.message });
    if (!(error instanceof ProjectDesignError)) throw error;
    const statusCode = NOT_FOUND.has(error.code) ? 404 : CONFLICTS.has(error.code) ? 409 : 400;
    throw Object.assign(new Error(error.code), { statusCode, orchestraReasonCode: error.code });
  }
}

/** Authenticated attribution plus the addressed project and design; handlers enforce human authority. */
function coordinates(request: FastifyRequest, params: Record<string, unknown>): ProjectDesignRouteQuery {
  return { ...projectCoordinates(request, params), name: designName(params["name"]) };
}

/** Authenticated attribution plus the addressed project. */
function projectCoordinates(request: FastifyRequest, params: Record<string, unknown>): ProjectDesignProjectQuery {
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

/** A design's name, as cited `Designs/<name>`. */
function designName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(value)) throw invalid();
  return value;
}

/** A revision in a query string. */
function revisionNumber(value: unknown): number {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,8}$/u.test(value)) throw invalid();
  return Number(value);
}

/** Malformed design requests get the server's 400 envelope. */
function invalid(): Error {
  return Object.assign(new Error("invalid design request"), { statusCode: 400 });
}
