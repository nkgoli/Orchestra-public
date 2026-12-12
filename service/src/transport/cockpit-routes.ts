/** Cockpit projection/history reads and optional typed command dispatch. The transport validates wire shape; injected ports authorize resources and execute the requested decision. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  CockpitCommand,
  CockpitCommandPort,
  CockpitProjectionPort,
} from "../ports/index.js";
import { httpErrorEnvelope } from "./error-envelope.js";
import { createHash } from "node:crypto";
import { COCKPIT_SECTIONS, COCKPIT_DETAIL_VIEWS, COCKPIT_HISTORY_VIEWS, parseCockpitViews, type CockpitDetailView } from "@orchestra/schemas/wire/views";

/** Recompute from the fully authorized view. No server-side snapshots, client data or cursors are trusted. */
function cockpitSections(request: FastifyRequest, view: object) {
  const raw = request.headers["x-orchestra-cockpit-sections"];
  const known = new Set(typeof raw === "string" && raw.length <= 512 ? raw.split(",") : []);
  const projection = { ...view } as Record<string, unknown>;
  const sectionTags: Record<string, string> = {};
  const scope = projection["scope"];
  if (!scope || typeof scope !== "object") return { projection };
  const namespace = JSON.stringify([request.orchestraAuth.tenantId, request.orchestraAuth.subjectId, scope]);
  for (const field of COCKPIT_SECTIONS) {
    if (projection[field] === undefined) continue;
    const encoded = JSON.stringify(projection[field]);
    // Small values cost less to send than maintaining conditional section metadata.
    if (encoded.length < 1024) continue;
    const tag = createHash("sha256").update(namespace).update(field).update(encoded).digest("base64url");
    sectionTags[field] = tag;
    if (known.has(tag)) delete projection[field];
  }
  return { projection, ...(Object.keys(sectionTags).length ? { sectionTags } : {}) };
}

export interface CockpitRouteDependencies {
  readonly projections: CockpitProjectionPort;
  readonly commands?: CockpitCommandPort;
  readonly history?: {
    /** Optional on older services. The opening view resolves its own Project Chat channel. */
    readOpening?(request: { readonly tenantId: string; readonly subjectId: string; readonly projectId: string }): Promise<{
      readonly projectId: string;
      readonly controls?: import("@orchestra/schemas/wire").OpeningChatControls;
      readonly messages: readonly unknown[];
      readonly history: { readonly hasEarlier: boolean; readonly before?: string };
    } | undefined>;
    read(request: {
      readonly tenantId: string;
      readonly subjectId: string;
      readonly projectId: string;
      readonly channelId: string;
      readonly before?: string;
      readonly limit: number;
    }): Promise<{
      readonly messages: readonly unknown[];
      readonly history: { readonly hasEarlier: boolean; readonly before?: string };
    } | undefined>;
  };
}

const PROMOTION_KINDS = [
  "proposal",
  "claim",
  "evidence",
  "objection",
  "question",
  "decision",
  "dissent",
  "memoryProposal",
] as const;

const MEMORY_CURATION_VERBS = [
  "verify",
  "contradict",
  "supersede",
  "promote",
  "redact",
  "declassify",
  "tombstone",
  "restore",
] as const;

const CANVAS_ACTION_IDS = [
  "openRequirement",
  "reviewChangeImpact",
  "openWorkItem",
  "inspectEvidence",
  "decideApproval",
  "pauseRun",
  "requestReplan",
] as const;

/** Serve versioned views and bounded chat history; explicitly retire command dispatch when no command port is installed. */
export function registerCockpitRoutes(
  server: FastifyInstance,
  dependencies: CockpitRouteDependencies,
): void {
  server.get("/client/cockpit", async (request, reply) => {
    const projectId = optionalProjectId(request);
    const query = request.query as Record<string, unknown>;
    const selectedViews = (raw: unknown, allowed: readonly CockpitDetailView[]) => {
      if (raw === undefined) return undefined;
      if (typeof raw !== "string" || raw.length > 64) throw Object.assign(new Error("COCKPIT_VIEWS_INVALID"), { statusCode: 400 });
      try { return parseCockpitViews(raw === "" ? [] : raw.split(","), allowed); }
      catch { throw Object.assign(new Error("COCKPIT_VIEWS_INVALID"), { statusCode: 400 }); }
    };
    const views = selectedViews(query["views"], COCKPIT_DETAIL_VIEWS);
    const historyViews = selectedViews(query["history"], COCKPIT_HISTORY_VIEWS);
    const record = await dependencies.projections.read({
      tenantId: request.orchestraAuth.tenantId,
      subjectId: request.orchestraAuth.subjectId,
      ...(projectId === undefined ? {} : { projectId }),
      ...(views === undefined ? {} : { views }),
      ...(historyViews === undefined ? {} : { historyViews }),
    });
    if (record === undefined) {
      await reply
        .code(404)
        .type("application/problem+json")
        .send(
          httpErrorEnvelope(
            404,
            "RESOURCE_NOT_FOUND",
            "Resource not found",
            request.id,
            request.orchestraCorrelationId,
          ),
        );
      return;
    }
    if (
      !Number.isSafeInteger(record.version) ||
      record.version < 1 ||
      typeof record.projection !== "object" ||
      record.projection === null ||
      Array.isArray(record.projection)
    ) {
      throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (record.feedCursor !== undefined && (typeof record.feedCursor !== "string" ||
      record.feedCursor.length === 0 || record.feedCursor.length > 8192 || /[\r\n]/u.test(record.feedCursor))) {
      throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    await reply.send({
      requestId: request.id,
      correlationId: request.orchestraCorrelationId,
      version: record.version,
      ...cockpitSections(request, record.projection),
      ...(record.feedCursor === undefined ? {} : { feedCursor: record.feedCursor }),
    });
  });

  server.get("/client/cockpit/history", async (request, reply) => {
    if (dependencies.history === undefined) {
      throw Object.assign(new Error("cockpit history unavailable"), { statusCode: 410 });
    }
    const reader = {
      tenantId: request.orchestraAuth.tenantId,
      subjectId: request.orchestraAuth.subjectId,
    };
    const query = record(request.query);
    let page;
    if (query["view"] === "opening") {
      exactOptionalKeys(query, ["view", "projectId"], []);
      page = await dependencies.history.readOpening?.({ ...reader, projectId: identifier(query["projectId"]) });
    } else {
      page = await dependencies.history.read({ ...reader, ...historyQuery(request) });
    }
    if (page === undefined) {
      await reply
        .code(404)
        .type("application/problem+json")
        .send(httpErrorEnvelope(
          404,
          "RESOURCE_NOT_FOUND",
          "Resource not found",
          request.id,
          request.orchestraCorrelationId,
        ));
      return;
    }
    await reply.send({
      requestId: request.id,
      correlationId: request.orchestraCorrelationId,
      ...page,
    });
  });

  server.post("/client/cockpit/commands", async (request, reply) => {
    if (dependencies.commands === undefined) {
      await reply
        .code(410)
        .type("application/problem+json")
        .send(
          httpErrorEnvelope(
            410,
            "COCKPIT_COMMAND_SURFACE_REMOVED",
            "Cockpit commands are no longer available",
            request.id,
            request.orchestraCorrelationId,
          ),
        );
      return;
    }
    const command = parseCockpitCommand(request.body);
    const result = await dependencies.commands.dispatch({
      tenantId: request.orchestraAuth.tenantId,
      subjectId: request.orchestraAuth.subjectId,
      command,
    });
    await reply.code(202).send({
      requestId: request.id,
      correlationId: request.orchestraCorrelationId,
      accepted: true,
      commandId: result.commandId,
    });
  });
}

/** Accept only project/view selectors and preserve an omitted project for the installation-level projection. */
function optionalProjectId(request: FastifyRequest): string | undefined {
  const query = request.query;
  if (typeof query !== "object" || query === null) return undefined;
  const keys = Object.keys(query);
  if (keys.some(key => key !== "projectId" && key !== "views" && key !== "history")) throw invalidRequest();

  const value = (query as Record<string, unknown>)["projectId"];
  if (value === undefined) return undefined;
  return identifier(value);
}

/** Require a project/channel page of at most 200 messages, optionally before a known message identifier. */
function historyQuery(request: FastifyRequest): {
  readonly projectId: string;
  readonly channelId: string;
  readonly before?: string;
  readonly limit: number;
} {
  const query = record(request.query);
  exactOptionalKeys(query, ["projectId", "channelId", "limit"], ["before"]);
  const limitText = query["limit"];
  if (typeof limitText !== "string" || !/^[1-9][0-9]{0,2}$/u.test(limitText)) {
    throw invalidRequest();
  }
  const limit = Number(limitText);
  if (limit > 200) throw invalidRequest();
  return {
    projectId: identifier(query["projectId"]),
    channelId: identifier(query["channelId"]),
    ...(query["before"] === undefined
      ? {}
      : { before: identifier(query["before"]) }),
    limit,
  };
}

/** Parse each supported command’s exact fields and concurrency coordinates without selecting a decision or target for the caller. */
function parseCockpitCommand(value: unknown): CockpitCommand {
  const body = record(value);
  const kind = body["kind"];
  if (kind === "approvalDecision") {
    exactOptionalKeys(body, [
      "kind",
      "approvalId",
      "expectedVersion",
      "decision",
      "actionHash",
      "idempotencyKey",
    ], ["reasonRef", "changesRef"]);
    const decision = body["decision"];
    if (!["approve", "deny", "request_changes"].includes(String(decision))) {
      throw invalidRequest();
    }
    return {
      kind,
      approvalId: identifier(body["approvalId"]),
      expectedVersion: positiveInteger(body["expectedVersion"]),
      decision: decision as "approve" | "deny" | "request_changes",
      actionHash: approvalActionHash(body["actionHash"]),
      ...(body["reasonRef"] === undefined
        ? {}
        : { reasonRef: resourceRef(body["reasonRef"]) }),
      ...(body["changesRef"] === undefined
        ? {}
        : { changesRef: resourceRef(body["changesRef"]) }),
      idempotencyKey: identifier(body["idempotencyKey"]),
    };
  }
  if (kind === "attentionDecision") {
    exactKeys(body, [
      "kind",
      "attentionId",
      "expectedGeneration",
      "projectId",
      "authorizationGeneration",
      "decision",
      "idempotencyKey",
    ]);
    const decision = body["decision"];
    if (decision !== "approve" && decision !== "reject") {
      throw invalidRequest();
    }
    return {
      kind,
      attentionId: identifier(body["attentionId"]),
      expectedGeneration: positiveInteger(body["expectedGeneration"]),
      projectId: identifier(body["projectId"]),
      authorizationGeneration: identifier(body["authorizationGeneration"]),
      decision,
      idempotencyKey: identifier(body["idempotencyKey"]),
    };
  }
  if (kind === "intervention") {
    exactKeys(body, [
      "kind",
      "verb",
      "targetId",
      "expectedVersion",
      "idempotencyKey",
      "projectId",
      "authorizationGeneration",
    ]);
    const verb = body["verb"];
    if (
      ![
        "pause",
        "resume",
        "stop",
        "retry",
        "changePriority",
        "changeBudget",
        "reassign",
      ].includes(String(verb))
    ) {
      throw invalidRequest();
    }
    return {
      kind,
      verb: verb as Extract<
        CockpitCommand,
        { readonly kind: "intervention" }
      >["verb"],
      targetId: identifier(body["targetId"]),
      expectedVersion: positiveInteger(body["expectedVersion"]),
      idempotencyKey: identifier(body["idempotencyKey"]),
      projectId: identifier(body["projectId"]),
      authorizationGeneration: identifier(body["authorizationGeneration"]),
    };
  }
  if (kind === "promotion") {
    exactKeys(body, [
      "kind",
      "sourceEventId",
      "sourceMessageId",
      "promotionKind",
      "idempotencyKey",
    ]);
    const promotionKind = body["promotionKind"];
    if (!(PROMOTION_KINDS as readonly unknown[]).includes(promotionKind)) {
      throw invalidRequest();
    }
    return {
      kind,
      sourceEventId: identifier(body["sourceEventId"]),
      sourceMessageId: identifier(body["sourceMessageId"]),
      promotionKind: promotionKind as (typeof PROMOTION_KINDS)[number],
      idempotencyKey: identifier(body["idempotencyKey"]),
    };
  }
  if (kind === "memoryPreview") {
    exactKeys(body, [
      "kind",
      "recordId",
      "expectedVersion",
      "verb",
      "idempotencyKey",
      "projectId",
      "authorizationGeneration",
    ]);
    const verb = memoryVerb(body["verb"]);
    return {
      kind,
      recordId: identifier(body["recordId"]),
      expectedVersion: positiveInteger(body["expectedVersion"]),
      verb,
      idempotencyKey: identifier(body["idempotencyKey"]),
      projectId: identifier(body["projectId"]),
      authorizationGeneration: identifier(body["authorizationGeneration"]),
    };
  }
  if (kind === "memoryCuration") {
    exactKeys(body, [
      "kind",
      "recordId",
      "expectedVersion",
      "verb",
      "actionHash",
      "eventPosition",
      "policyVersion",
      "idempotencyKey",
      "projectId",
      "authorizationGeneration",
    ]);
    return {
      kind,
      recordId: identifier(body["recordId"]),
      expectedVersion: positiveInteger(body["expectedVersion"]),
      verb: memoryVerb(body["verb"]),
      actionHash: identifier(body["actionHash"]),
      eventPosition: identifier(body["eventPosition"]),
      policyVersion: identifier(body["policyVersion"]),
      idempotencyKey: identifier(body["idempotencyKey"]),
      projectId: identifier(body["projectId"]),
      authorizationGeneration: identifier(body["authorizationGeneration"]),
    };
  }
  if (kind === "desktopStop") {
    exactKeys(body, ["kind", "idempotencyKey"]);
    return {
      kind,
      idempotencyKey: identifier(body["idempotencyKey"]),
    };
  }
  if (kind === "canvasAction") {
    exactKeys(body, [
      "kind",
      "actionId",
      "targetId",
      "expectedVersion",
      "sourceCoordinate",
      "canvasPayloadHash",
      "idempotencyKey",
      "projectId",
      "authorizationGeneration",
    ]);
    const actionId = body["actionId"];
    if (!(CANVAS_ACTION_IDS as readonly unknown[]).includes(actionId)) {
      throw invalidRequest();
    }
    return {
      kind,
      actionId: actionId as (typeof CANVAS_ACTION_IDS)[number],
      targetId: identifier(body["targetId"]),
      expectedVersion: positiveInteger(body["expectedVersion"]),
      sourceCoordinate: boundedCoordinate(body["sourceCoordinate"]),
      canvasPayloadHash: sha256Digest(body["canvasPayloadHash"]),
      idempotencyKey: identifier(body["idempotencyKey"]),
      projectId: identifier(body["projectId"]),
      authorizationGeneration: identifier(body["authorizationGeneration"]),
    };
  }
  throw invalidRequest();
}

/** Bound opaque resource/hash coordinates and reject embedded NUL or line breaks. */
function boundedCoordinate(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 2_048 ||
    value.includes("\0") ||
    value.includes("\r") ||
    value.includes("\n")
  ) {
    throw invalidRequest();
  }
  return value;
}

/** Require a prefixed SHA-256 digest for the canvas payload binding. */
function sha256Digest(value: unknown): string {
  const digest = boundedCoordinate(value);
  if (!/^sha256:[a-f0-9]{64}$/i.test(digest)) {
    throw invalidRequest();
  }
  return digest;
}

/** Admit only the explicit memory preview/curation verbs. */
function memoryVerb(value: unknown): (typeof MEMORY_CURATION_VERBS)[number] {
  if (!(MEMORY_CURATION_VERBS as readonly unknown[]).includes(value)) {
    throw invalidRequest();
  }
  return value as (typeof MEMORY_CURATION_VERBS)[number];
}

/** Require an object command or nested reference before validating its keys. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidRequest();
  }
  return value as Record<string, unknown>;
}

/** Reject missing and unrecognized fields for fixed-shape cockpit commands. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw invalidRequest();
  }
}

/** Bound the opaque approval hash; the approval handler validates its binding to the requested action. */
function approvalActionHash(value: unknown): string {
  return boundedCoordinate(value);
}

/** Parse a typed evidence/change reference with an optional positive version. */
function resourceRef(value: unknown): {
  readonly type: string;
  readonly id: string;
  readonly version?: number;
} {
  const reference = record(value);
  exactOptionalKeys(reference, ["type", "id"], ["version"]);
  return {
    type: boundedCoordinate(reference["type"]),
    id: boundedCoordinate(reference["id"]),
    ...(reference["version"] === undefined
      ? {}
      : { version: positiveInteger(reference["version"]) }),
  };
}

/** Require every mandatory field and allow only explicitly listed optional fields. */
function exactOptionalKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): void {
  const actual = Object.keys(value);
  if (
    required.some((key) => !actual.includes(key)) ||
    actual.some((key) => !required.includes(key) && !optional.includes(key))
  ) throw invalidRequest();
}

/** Validate bounded cockpit resource and replay identifiers before port dispatch. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
  ) {
    throw invalidRequest();
  }
  return value;
}

/** Require positive aggregate versions/generations for decisions against existing state. */
function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw invalidRequest();
  }
  return value as number;
}

/** Classify malformed cockpit queries and command envelopes as HTTP 400. */
function invalidRequest(): Error {
  return Object.assign(new Error("invalid cockpit request"), {
    statusCode: 400,
  });
}
