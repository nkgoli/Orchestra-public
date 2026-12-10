/** Validate the closed operational-record vocabulary and screen known credential/path shapes (ADR-069). Records contain bounded identifiers and counters; callers must not encode user content in those fields. Trace IDs come from the existing journey, while diagnostic IDs identify individual records. */

export const DIAGNOSTIC_SCHEMA_VERSION = "orchestra.diagnostic.v1";

export type DiagnosticSeverity = "info" | "warning" | "error";

export type DiagnosticComponent = "desktop" | "sidecar";

/** Bound on `linkedSpanIds`; asynchronous causality is a few links, never a graph dump. */
const MAX_LINKED_SPANS = 8;
const MAX_COUNTERS = 12;

const SAFE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/u;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u;
const SAFE_STAGE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/u;
const SAFE_COUNTER_NAME = /^[a-z][A-Za-z0-9]{0,31}$/u;
const SAFE_METHOD = /^(?:DELETE|GET|HEAD|OPTIONS|PATCH|POST|PUT)$/u;
const SAFE_ROUTE = /^\/[A-Za-z0-9:._/-]{0,127}$/u;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;

const SUBSYSTEMS = new Set([
  "artifact",
  "collaboration",
  "diagnostics",
  "factory",
  "http",
  "ledger",
  "provider",
  "realtime",
  "runner",
  "runtime",
  "scheduler",
  "sidecar",
  "storage",
  "toolGateway",
  "upgrade",
]);

const OUTCOMES = new Set([
  "started",
  "succeeded",
  "failed",
  "refused",
  "cancelled",
  "timedOut",
  "degraded",
  "dropped",
]);

/**
 * Closed set of path classes an accidental absolute path may collapse to.
 *
 * A class says which well-known root a value came from and nothing else — no user name, no
 * project name, no directory depth. Anything that does not match a class is refused rather
 * than mapped to a catch-all, because a catch-all would happily accept the one path that
 * actually mattered.
 */
export type PathClass =
  | "path:localAppData"
  | "path:roamingAppData"
  | "path:programFiles"
  | "path:userProfile"
  | "path:temp"
  | "path:systemRoot"
  | "path:unc"
  | "path:posixHome"
  | "path:posixSystem";

const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/u;
const UNC = /^\\\\/u;
const POSIX_ABSOLUTE = /^\//u;

/**
 * Credential and secret shapes. These are recognisers for *known* formats, deliberately
 * not a general entropy heuristic: a high-entropy check would reject legitimate opaque
 * identifiers (which are most of this schema) while still missing a low-entropy password.
 */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/u, // OpenAI-style secret key
  /\bsk-ant-[A-Za-z0-9_-]{16,}/u, // Anthropic-style secret key
  /\bgh[pousr]_[A-Za-z0-9]{16,}/u, // GitHub token family
  /\bAKIA[0-9A-Z]{16}\b/u, // AWS access key id
  /\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./u, // JWT
  /\b(?:bearer|basic)\s+[A-Za-z0-9+/=_-]{16,}/iu, // Authorization header value
  /-{5}BEGIN[ A-Z]*PRIVATE KEY-{5}/u, // PEM private key
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/u, // Slack token family
];

export interface DiagnosticCausality {
  /** The frozen event envelope's trace identifier. Never minted by this module. */
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  /** Asynchronous causality: best-effort, bounded, and may be absent after restart. */
  readonly linkedSpanIds?: readonly string[];
  readonly correlationId?: string;
  readonly causationId?: string;
  readonly requestId?: string;
}

/** Opaque domain coordinates. Identifiers only — never titles, bodies, or paths. */
export interface DiagnosticSubject {
  readonly projectId?: string;
  readonly channelId?: string;
  readonly workItemId?: string;
  readonly runId?: string;
  readonly attemptId?: string;
  readonly assignmentGeneration?: string;
  readonly runtimeSessionId?: string;
  readonly runtimeTurnId?: string;
}

export interface DiagnosticInput extends DiagnosticCausality, DiagnosticSubject {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly component: DiagnosticComponent;
  readonly observedAt: string;
  readonly diagnosticId: string;
  readonly buildId?: string;
  readonly subsystem?: string;
  readonly stage?: string;
  readonly outcome?: string;
  readonly reasonCode?: string;
  readonly recommendedActionCode?: string;
  readonly retryable?: boolean;
  readonly durationMs?: number;
  readonly counters?: Readonly<Record<string, number>>;
  readonly instanceId?: string;
  readonly operationId?: string;
  readonly routeId?: string;
  readonly method?: string;
  readonly statusCode?: number;
  readonly processId?: number;
  readonly segmentId?: string;
}

export interface DiagnosticRecordV1 extends DiagnosticInput {
  readonly schemaVersion: typeof DIAGNOSTIC_SCHEMA_VERSION;
}

export type DiagnosticRefusalReason =
  | "unknownField"
  | "invalidSeverity"
  | "invalidCode"
  | "invalidComponent"
  | "invalidInstant"
  | "invalidIdentifier"
  | "invalidEnum"
  | "invalidNumber"
  | "tooManyLinks"
  | "tooManyCounters"
  | "credentialShape"
  | "unclassifiablePath";

export type DiagnosticBuildResult =
  | { readonly ok: true; readonly record: DiagnosticRecordV1 }
  | {
      readonly ok: false;
      readonly reason: DiagnosticRefusalReason;
      /** The offending field name. Never the offending value. */
      readonly field: string;
    };

const ALLOWED_FIELDS = new Set<string>([
  "schemaVersion",
  "severity",
  "code",
  "component",
  "observedAt",
  "diagnosticId",
  "buildId",
  "subsystem",
  "stage",
  "outcome",
  "reasonCode",
  "recommendedActionCode",
  "retryable",
  "durationMs",
  "counters",
  "instanceId",
  "operationId",
  "routeId",
  "method",
  "statusCode",
  "processId",
  "segmentId",
  "traceId",
  "spanId",
  "parentSpanId",
  "linkedSpanIds",
  "correlationId",
  "causationId",
  "requestId",
  "projectId",
  "channelId",
  "workItemId",
  "runId",
  "attemptId",
  "assignmentGeneration",
  "runtimeSessionId",
  "runtimeTurnId",
]);

// The desktop writer still uses the bounded Phase 4 shape. Export accepts exactly that
// additive vocabulary plus v1 until the writer migrates; an unknown stored field is never
// ignored merely because the normalized projection does not model it.
const LEGACY_EXPORT_ALLOWED_FIELDS = new Set<string>([
  "timestampMs",
  "component",
  "severity",
  "code",
  "diagnosticId",
  "processId",
  "reasonCode",
  "operationId",
  "requestId",
  "correlationId",
  "durationMs",
  "responseBytes",
  "invalidationCount",
  "reloadCount",
  "childProcessId",
  "exitCode",
]);

const LEGACY_NUMERIC_FIELDS = new Set([
  "timestampMs",
  "processId",
  "durationMs",
  "responseBytes",
  "invalidationCount",
  "reloadCount",
  "childProcessId",
  "exitCode",
]);

/** Identifier-shaped fields, all validated by the same rule so none drifts. */
const IDENTIFIER_FIELDS: readonly (keyof DiagnosticInput)[] = [
  "diagnosticId",
  "buildId",
  "instanceId",
  "operationId",
  "segmentId",
  "traceId",
  "spanId",
  "parentSpanId",
  "correlationId",
  "causationId",
  "requestId",
  "projectId",
  "channelId",
  "workItemId",
  "runId",
  "attemptId",
  "assignmentGeneration",
  "runtimeSessionId",
  "runtimeTurnId",
];

/** Reduce recognized absolute-path shapes to a root class without retaining or hashing the supplied path. */
function classifyPath(value: string): PathClass | undefined {
  if (UNC.test(value)) return "path:unc";
  if (WINDOWS_ABSOLUTE.test(value)) {
    const lower = value.toLowerCase().replace(/\//gu, "\\");
    if (lower.includes("\\appdata\\local")) return "path:localAppData";
    if (lower.includes("\\appdata\\roaming")) return "path:roamingAppData";
    if (lower.includes("\\program files")) return "path:programFiles";
    if (lower.includes("\\windows\\")) return "path:systemRoot";
    if (/\\temp(?:\\|$)/u.test(lower)) return "path:temp";
    if (/^[a-z]:\\users\\/u.test(lower)) return "path:userProfile";
    return undefined;
  }
  if (POSIX_ABSOLUTE.test(value)) {
    if (value.startsWith("/home/") || value.startsWith("/Users/")) {
      return "path:posixHome";
    }
    if (value.startsWith("/tmp")) return "path:temp";
    if (
      value.startsWith("/usr/")
      || value.startsWith("/etc/")
      || value.startsWith("/var/")
      || value.startsWith("/opt/")
    ) {
      return "path:posixSystem";
    }
    return undefined;
  }
  return undefined;
}

/** Recognize absolute Windows, UNC and POSIX spellings before identifier validation. */
function looksLikePath(value: string): boolean {
  return (
    UNC.test(value) || WINDOWS_ABSOLUTE.test(value) || POSIX_ABSOLUTE.test(value)
  );
}

/** Check known token and private-key spellings; this is not a general secret detector. */
function hasCredentialShape(value: string): boolean {
  return CREDENTIAL_SHAPES.some((shape) => shape.test(value));
}

/**
 * Scan one bounded value. Returns the value to store, or a refusal.
 *
 * A credential shape is never normalised — there is no safe projection of a secret, and a
 * class code like `credential:openai` would still confirm which service the caller was
 * talking to. A path is normalised when its root is recognisable and refused otherwise.
 */
function screen(
  field: string,
  value: string,
): { readonly ok: true; readonly value: string } | {
  readonly ok: false;
  readonly reason: DiagnosticRefusalReason;
  readonly field: string;
} {
  if (hasCredentialShape(value)) {
    return { ok: false, reason: "credentialShape", field };
  }
  if (looksLikePath(value)) {
    const classified = classifyPath(value);
    return classified === undefined
      ? { ok: false, reason: "unclassifiablePath", field }
      : { ok: true, value: classified };
  }
  return { ok: true, value };
}

/** Return a validation failure with the field name and reason, excluding the rejected value. */
function refuse(
  reason: DiagnosticRefusalReason,
  field: string,
): DiagnosticBuildResult {
  return { ok: false, reason, field };
}

/**
 * Re-screen a stored record at export time — ADR-069 §6.
 *
 * Export never trusts a record merely because an older writer accepted it. The allowlist
 * can tighten between the write and the export, a previous version may have had a bug, and
 * a file under the data root is not tamper-proof. So every string value is screened again
 * against the current rules, and a record that cannot pass is omitted and counted rather
 * than exported "because it was already there".
 *
 * This deliberately re-screens the raw stored fields rather than the normalised projection:
 * the projection drops fields it does not model, and a leak in a dropped field would sail
 * straight through a check that only looked at what the projection kept.
 */
export function exportSafeRecord(
  fields: Readonly<Record<string, unknown>>,
): { readonly safe: true } | {
  readonly safe: false;
  readonly reason: DiagnosticRefusalReason;
  readonly field: string;
} {
  const v1 = fields["schemaVersion"] === DIAGNOSTIC_SCHEMA_VERSION;
  const allowed = v1 ? ALLOWED_FIELDS : LEGACY_EXPORT_ALLOWED_FIELDS;
  for (const [field, value] of Object.entries(fields)) {
    if (!allowed.has(field)) {
      return { safe: false, reason: "unknownField", field };
    }
    if (typeof value === "string") {
      const result = screen(field, value);
      if (!result.ok) return { safe: false, reason: result.reason, field };
      // A value that only becomes safe by normalisation was stored un-normalised, which
      // means it was written by something that bypassed the ingestion boundary.
      if (result.value !== value) {
        return { safe: false, reason: "unclassifiablePath", field };
      }
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry !== "string") continue;
        const result = screen(field, entry);
        if (!result.ok) return { safe: false, reason: result.reason, field };
        if (result.value !== entry) {
          return { safe: false, reason: "unclassifiablePath", field };
        }
      }
      continue;
    }
    if (
      !v1
      && (!LEGACY_NUMERIC_FIELDS.has(field) || !Number.isSafeInteger(value))
    ) {
      return { safe: false, reason: "invalidNumber", field };
    }
  }
  if (v1) {
    if (
      typeof fields["severity"] !== "string"
      || typeof fields["code"] !== "string"
      || typeof fields["component"] !== "string"
      || typeof fields["observedAt"] !== "string"
      || typeof fields["diagnosticId"] !== "string"
    ) {
      return { safe: false, reason: "unknownField", field: "record" };
    }
    const rebuilt = buildDiagnosticRecord(fields as unknown as DiagnosticInput);
    if (!rebuilt.ok) {
      return {
        safe: false,
        reason: rebuilt.reason,
        field: rebuilt.field,
      };
    }
  } else if (
    fields["component"] !== "desktop"
    || !["info", "warning", "error"].includes(String(fields["severity"]))
    || typeof fields["code"] !== "string"
    || !SAFE_CODE.test(fields["code"])
    || typeof fields["diagnosticId"] !== "string"
    || !SAFE_IDENTIFIER.test(fields["diagnosticId"])
    || !Number.isSafeInteger(fields["timestampMs"])
  ) {
    return { safe: false, reason: "unknownField", field: "record" };
  }
  return { safe: true };
}

/** Validate fields, bounds and enums; screen identifier values before their syntax check so recognized paths can become class codes. */
export function buildDiagnosticRecord(
  input: DiagnosticInput,
): DiagnosticBuildResult {
  for (const key of Object.keys(input)) {
    if (!ALLOWED_FIELDS.has(key)) return refuse("unknownField", key);
  }
  if (!["info", "warning", "error"].includes(input.severity)) {
    return refuse("invalidSeverity", "severity");
  }
  if (!SAFE_CODE.test(input.code)) return refuse("invalidCode", "code");
  if (input.component !== "desktop" && input.component !== "sidecar") {
    return refuse("invalidComponent", "component");
  }
  if (
    input.observedAt.length > 32
    || !ISO_INSTANT.test(input.observedAt)
    || Number.isNaN(Date.parse(input.observedAt))
  ) {
    return refuse("invalidInstant", "observedAt");
  }

  const screened: Record<string, unknown> = {};

  for (const field of IDENTIFIER_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return refuse("invalidIdentifier", field);
    // Screen BEFORE the identifier check, not after. An absolute path contains separators
    // that the identifier rule rejects, so validating first would refuse every path as
    // malformed and leave the classifier unreachable — losing the whole diagnostic where
    // ADR-069 §6 asks for a safe class code instead. Screening first normalises a
    // recognisable path to `path:*`, which then passes the identifier rule on its own
    // merits; a credential or an unclassifiable path still refuses here.
    const result = screen(field, value);
    if (!result.ok) return refuse(result.reason, result.field);
    if (!SAFE_IDENTIFIER.test(result.value)) {
      return refuse("invalidIdentifier", field);
    }
    screened[field] = result.value;
  }

  if (input.subsystem !== undefined && !SUBSYSTEMS.has(input.subsystem)) {
    return refuse("invalidEnum", "subsystem");
  }
  if (input.outcome !== undefined && !OUTCOMES.has(input.outcome)) {
    return refuse("invalidEnum", "outcome");
  }
  if (input.stage !== undefined && !SAFE_STAGE.test(input.stage)) {
    return refuse("invalidIdentifier", "stage");
  }
  for (const field of ["reasonCode", "recommendedActionCode"] as const) {
    const value = input[field];
    if (value !== undefined && !SAFE_CODE.test(value)) {
      return refuse("invalidCode", field);
    }
  }
  if (input.routeId !== undefined && !SAFE_ROUTE.test(input.routeId)) {
    return refuse("invalidIdentifier", "routeId");
  }
  if (input.method !== undefined && !SAFE_METHOD.test(input.method)) {
    return refuse("invalidEnum", "method");
  }
  if (input.retryable !== undefined && typeof input.retryable !== "boolean") {
    return refuse("invalidEnum", "retryable");
  }
  if (
    input.statusCode !== undefined
    && (!Number.isSafeInteger(input.statusCode)
      || input.statusCode < 100
      || input.statusCode > 599)
  ) {
    return refuse("invalidNumber", "statusCode");
  }
  if (
    input.processId !== undefined
    && (!Number.isSafeInteger(input.processId) || input.processId <= 0)
  ) {
    return refuse("invalidNumber", "processId");
  }
  if (
    input.durationMs !== undefined
    && (!Number.isFinite(input.durationMs) || input.durationMs < 0)
  ) {
    return refuse("invalidNumber", "durationMs");
  }

  if (input.linkedSpanIds !== undefined) {
    if (
      !Array.isArray(input.linkedSpanIds)
      || input.linkedSpanIds.length > MAX_LINKED_SPANS
    ) {
      return refuse("tooManyLinks", "linkedSpanIds");
    }
    for (const link of input.linkedSpanIds) {
      if (typeof link !== "string" || !SAFE_IDENTIFIER.test(link)) {
        return refuse("invalidIdentifier", "linkedSpanIds");
      }
      const result = screen("linkedSpanIds", link);
      if (!result.ok) return refuse(result.reason, result.field);
    }
  }

  if (input.counters !== undefined) {
    const entries = Object.entries(input.counters);
    if (entries.length > MAX_COUNTERS) {
      return refuse("tooManyCounters", "counters");
    }
    for (const [name, count] of entries) {
      if (!SAFE_COUNTER_NAME.test(name)) {
        return refuse("invalidIdentifier", "counters");
      }
      if (!Number.isFinite(count)) return refuse("invalidNumber", "counters");
    }
  }

  return {
    ok: true,
    record: {
      ...input,
      ...screened,
      schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
    } as DiagnosticRecordV1,
  };
}
