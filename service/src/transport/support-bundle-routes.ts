/** Local-human support exports use a preview followed by a confirmed build. Routes validate the request shape; the injected builder checks that the confirmed selection still matches. */
import type { FastifyInstance, FastifyRequest } from "fastify";

import {
  SUPPORT_BUNDLE_INCLUDED_CATEGORIES,
  SUPPORT_BUNDLE_OMITTED_CATEGORIES,
} from "../ports/index.js";
import type {
  SupportBundleBuildOutcome,
  SupportBundlePreview,
  SupportBundlePreviewOutcome,
  SupportBundleScope,
} from "../ports/index.js";

export interface SupportBundleRouteOptions {
  readonly preview: (scope: SupportBundleScope) => Promise<SupportBundlePreviewOutcome>;
  readonly build: (input: {
    readonly scope: SupportBundleScope;
    readonly confirmed: SupportBundlePreview;
  }) => Promise<SupportBundleBuildOutcome>;
}

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const SCOPE_KEYS = new Set([
  "diagnosticId",
  "windowMinutes",
  "maxRecords",
  "linkDepth",
  "maxSegments",
]);
const PREVIEW_KEYS = new Set([
  "diagnosticId",
  "traceId",
  "from",
  "to",
  "windowMinutes",
  "maxRecords",
  "linkDepth",
  "maxSegments",
  "records",
  "omittedRecords",
  "segments",
  "archiveBytes",
  "archiveSha256",
  "selectionSha256",
  "previewedAt",
  "includedCategories",
  "omittedCategories",
  "retentionNotice",
]);

/** Expose preview/build only to local human sessions and forward the explicit scope and confirmed preview. */
export function registerSupportBundleRoutes(
  server: FastifyInstance,
  options: SupportBundleRouteOptions,
): void {
  server.post("/diagnostics/support-bundle/preview", async (request, reply) => {
    requireLocalHuman(request);
    const body = record(request.body);
    if (!hasOnlyKeys(body, new Set(["scope"]))) throw invalid();
    const scope = parseScope(body["scope"]);
    return await reply.status(200).send(await options.preview(scope));
  });

  server.post("/diagnostics/support-bundle/build", async (request, reply) => {
    requireLocalHuman(request);
    const body = record(request.body);
    if (!hasOnlyKeys(body, new Set(["scope", "confirmed"]))) throw invalid();
    const scope = parseScope(body["scope"]);
    const confirmed = parsePreview(body["confirmed"]);
    return await reply.status(200).send(await options.build({ scope, confirmed }));
  });
}

/** Reject agent and nonlocal authentication methods before inspecting export requests. */
function requireLocalHuman(request: FastifyRequest): void {
  if (request.orchestraAuth.method !== "localSession") {
    throw Object.assign(new Error("SUPPORT_BUNDLE_HUMAN_ONLY"), {
      statusCode: 403,
      orchestraReasonCode: "SUPPORT_BUNDLE_HUMAN_ONLY",
    });
  }
}

/** Require object envelopes for export scope and preview fields. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Reject unrecognized fields while leaving required-field checks to their parsers. */
function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

/** Require a diagnostic anchor and parse optional positive scan bounds; link depth may be zero. */
function parseScope(value: unknown): SupportBundleScope {
  const scope = record(value);
  if (!hasOnlyKeys(scope, SCOPE_KEYS)) throw invalid();
  const diagnosticId = identifier(scope["diagnosticId"]);
  return {
    diagnosticId,
    ...optionalInteger(scope, "windowMinutes", 1),
    ...optionalInteger(scope, "maxRecords", 1),
    ...optionalInteger(scope, "linkDepth", 0),
    ...optionalInteger(scope, "maxSegments", 1),
  };
}

/** Validate the confirmed preview’s shape and exact inclusion/omission category lists; digest equality is enforced by the builder. */
function parsePreview(value: unknown): SupportBundlePreview {
  const preview = record(value);
  if (!hasOnlyKeys(preview, PREVIEW_KEYS)) throw invalid();
  const traceId = preview["traceId"] === undefined
    ? undefined
    : identifier(preview["traceId"]);
  const includedCategories = stringArray(preview["includedCategories"]);
  const omittedCategories = stringArray(preview["omittedCategories"]);
  if (
    JSON.stringify(includedCategories) !== JSON.stringify(SUPPORT_BUNDLE_INCLUDED_CATEGORIES)
    || JSON.stringify(omittedCategories) !== JSON.stringify(SUPPORT_BUNDLE_OMITTED_CATEGORIES)
  ) {
    throw invalid();
  }
  return {
    diagnosticId: identifier(preview["diagnosticId"]),
    ...(traceId === undefined ? {} : { traceId }),
    from: instant(preview["from"]),
    to: instant(preview["to"]),
    windowMinutes: integer(preview["windowMinutes"], 1),
    maxRecords: integer(preview["maxRecords"], 1),
    linkDepth: integer(preview["linkDepth"], 0),
    maxSegments: integer(preview["maxSegments"], 1),
    records: integer(preview["records"], 0),
    omittedRecords: integer(preview["omittedRecords"], 0),
    segments: integer(preview["segments"], 0),
    archiveBytes: integer(preview["archiveBytes"], 1),
    archiveSha256: hash(preview["archiveSha256"]),
    selectionSha256: hash(preview["selectionSha256"]),
    previewedAt: instant(preview["previewedAt"]),
    includedCategories,
    omittedCategories,
    retentionNotice: boundedString(preview["retentionNotice"], 512),
  };
}

/** Preserve an omitted bound so the builder can apply its defaults. */
function optionalInteger(
  value: Record<string, unknown>,
  key: "windowMinutes" | "maxRecords" | "linkDepth" | "maxSegments",
  minimum: number,
): Record<string, number> {
  return value[key] === undefined ? {} : { [key]: integer(value[key], minimum) };
}

/** Require a safe integer at or above the field-specific minimum. */
function integer(value: unknown, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw invalid();
  return value as number;
}

/** Accept only a bounded diagnostic/trace identifier, never a file location. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !SAFE_IDENTIFIER.test(value)) throw invalid();
  return value;
}

/** Require a bounded date string understood by Date.parse; preserve its original representation. */
function instant(value: unknown): string {
  const result = boundedString(value, 64);
  if (Number.isNaN(Date.parse(result))) throw invalid();
  return result;
}

/** Require a lowercase SHA-256 digest for archive and selection confirmation. */
function hash(value: unknown): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw invalid();
  return value;
}

/** Validate nonempty text against the field’s character limit. */
function boundedString(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) throw invalid();
  return value;
}

/** Bound category arrays and their string entries before comparing them with the public contract. */
function stringArray(value: unknown): readonly string[] {
  if (
    !Array.isArray(value)
    || value.length > 32
    || value.some((entry) => typeof entry !== "string" || entry.length > 64)
  ) {
    throw invalid();
  }
  return value as string[];
}

/** Map malformed support-export input to a stable HTTP request error. */
function invalid(): Error {
  return Object.assign(new Error("SUPPORT_BUNDLE_REQUEST_INVALID"), {
    statusCode: 400,
    orchestraReasonCode: "SUPPORT_BUNDLE_REQUEST_INVALID",
  });
}
