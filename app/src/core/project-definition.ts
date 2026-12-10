/** ADR-027: export configuration and preview untrusted imports.
 * Recognized secrets/history reject export; imported references require local resolution
 * and never grant authority. This module does not apply the resulting diff.
 */

import { MAX_DEFINITION_BYTES } from "./project-definition-limits.js";
export { MAX_DEFINITION_BYTES } from "./project-definition-limits.js";

/** Portable project configuration; references resolve under the importing installation's own authority. */
export interface ProjectDefinition {
  readonly schemaVersion: number;
  readonly projectName: string;
  readonly agents: readonly { readonly id: string; readonly roleRef: string }[];
  readonly workflows: readonly { readonly id: string; readonly version: string }[];
  /** References only — resolved against the importing installation's catalog (§5). */
  readonly policyRefs: readonly string[];
  /** Connection references; credentials never travel (ADR-024). */
  readonly providerRefs: readonly string[];
  readonly channels: readonly { readonly id: string; readonly name: string }[];
}

export const DEFINITION_SCHEMA_VERSION = 1;

export type ExportFailure =
  | "secretPresent"
  | "runtimeHistoryPresent"
  | "tooLarge";

export type ExportResult =
  | { readonly ok: true; readonly json: string }
  | { readonly ok: false; readonly reason: ExportFailure; readonly detail: string };

/**
 * Key names and value shapes that indicate credential material.
 *
 * Deliberately broad. A false positive fails an export, which is recoverable; a false
 * negative leaks a key, which is not.
 */
const SECRET_KEY_PATTERN =
  /(secret|token|password|passphrase|credential|apikey|api_key|privatekey|private_key|bearer|authorization|sessionkey|session_key)/i;

/** Value shapes that look like credential material regardless of their key name. */
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /^sk-[A-Za-z0-9_-]{16,}$/,
  /^ghp_[A-Za-z0-9]{20,}$/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,
  /^-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^ey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
];

/** Fields that would make an export a history dump rather than configuration (UI-106). */
const RUNTIME_HISTORY_KEY_PATTERN =
  /(events?|runs?|messages?|workItems?|attempts?|memory|artifacts?|audit|projections?|cursors?|usage|budgetLedger)$/i;

/** Location of a rejected export/import field, without copying its potentially sensitive value. */
interface Finding {
  readonly path: string;
}

/** Walk an arbitrary value looking for anything that must never be exported. */
function scan(
  value: unknown,
  path: string,
  secrets: Finding[],
  history: Finding[],
  depth = 0,
): void {
  if (depth > 32) return;

  if (typeof value === "string") {
    if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) {
      secrets.push({ path });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scan(item, `${path}[${index}]`, secrets, history, depth + 1));
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = path === "" ? key : `${path}.${key}`;
      if (SECRET_KEY_PATTERN.test(key)) {
        secrets.push({ path: childPath });
        continue;
      }
      if (RUNTIME_HISTORY_KEY_PATTERN.test(key)) {
        history.push({ path: childPath });
        continue;
      }
      scan(child, childPath, secrets, history, depth + 1);
    }
  }
}

/**
 * Serialize a definition for export.
 *
 * Fails rather than redacting when a secret would be embedded, and fails when runtime
 * history is present, so a bug in either direction is loud instead of silent.
 */
export function exportDefinition(definition: unknown): ExportResult {
  const secrets: Finding[] = [];
  const history: Finding[] = [];
  scan(definition, "", secrets, history);

  const firstSecret = secrets[0];
  if (firstSecret !== undefined) {
    return { ok: false, reason: "secretPresent", detail: firstSecret.path };
  }
  const firstHistory = history[0];
  if (firstHistory !== undefined) {
    return { ok: false, reason: "runtimeHistoryPresent", detail: firstHistory.path };
  }

  const json = JSON.stringify(definition, null, 2);
  if (json.length > MAX_DEFINITION_BYTES) {
    return { ok: false, reason: "tooLarge", detail: `${json.length} bytes` };
  }
  return { ok: true, json };
}

export type ImportFailure =
  | "tooLarge"
  | "malformed"
  | "unsupportedSchema"
  | "secretPresent"
  | "runtimeHistoryPresent"
  | "authorityClaim"
  | "remoteReference"
  | "unresolvedReference";

export type ImportResult =
  | { readonly ok: true; readonly diff: DefinitionDiff }
  | { readonly ok: false; readonly reason: ImportFailure; readonly detail: string };

/** Limited import preview of channel membership and project-name changes, plus provider references needing separate authorization. */
export interface DefinitionDiff {
  readonly projectName: string;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  /** References that import unauthorized and must be connected separately (§5). */
  readonly requiresAuthorization: readonly string[];
}

/**
 * Keys that would make an imported file a grant rather than a description. Authority never
 * travels with a definition.
 */
const AUTHORITY_KEY_PATTERN =
  /(permissions?|grants?|roles?Definition|policyDefinition|policyBody|authority|scopes?|entitlements?|admin|allowlist|trusted)$/i;

/** Finds the first authority-bearing key within the bounded recursive scan; imported text does not grant permissions. */
function containsAuthorityClaim(value: unknown, path = "", depth = 0): string | undefined {
  if (depth > 32 || typeof value !== "object" || value === null) return undefined;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = containsAuthorityClaim(item, `${path}[${index}]`, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = path === "" ? key : `${path}.${key}`;
    if (AUTHORITY_KEY_PATTERN.test(key)) return childPath;
    const found = containsAuthorityClaim(child, childPath, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Any absolute URL in the file would invite server-side fetching, which §5 forbids. */
const URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\//i;

/** Finds the first URL-shaped string within the scan depth without resolving or fetching it. */
function containsRemoteReference(value: unknown, path = "", depth = 0): string | undefined {
  if (depth > 32) return undefined;
  if (typeof value === "string") {
    return URL_PATTERN.test(value) ? path : undefined;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = containsRemoteReference(item, `${path}[${index}]`, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = path === "" ? key : `${path}.${key}`;
      const found = containsRemoteReference(child, childPath, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** Installation-provided reference resolution and optional current configuration used to build the import preview. */
export interface ImportContext {
  /** Whether a policy/role reference resolves in this installation for this subject. */
  readonly resolvesReference: (ref: string) => boolean;
  /** The current definition to diff against, or undefined when creating a new project. */
  readonly current?: ProjectDefinition;
}

/**
 * Validate an imported definition and produce a diff for review.
 *
 * Never mutates anything: the caller presents the diff and commits it as an ordinary
 * authorized command with idempotency key and expected version (§5).
 */
export function importDefinition(raw: string, context: ImportContext): ImportResult {
  if (raw.length > MAX_DEFINITION_BYTES) {
    return { ok: false, reason: "tooLarge", detail: `${raw.length} bytes` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "malformed", detail: "not JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "malformed", detail: "not an object" };
  }

  const candidate = parsed as Record<string, unknown>;
  if (candidate["schemaVersion"] !== DEFINITION_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: "unsupportedSchema",
      detail: String(candidate["schemaVersion"]),
    };
  }
  if (typeof candidate["projectName"] !== "string" || candidate["projectName"].length === 0) {
    return { ok: false, reason: "malformed", detail: "projectName" };
  }

  const secrets: Finding[] = [];
  const history: Finding[] = [];
  scan(parsed, "", secrets, history);
  const secret = secrets[0];
  if (secret !== undefined) {
    return { ok: false, reason: "secretPresent", detail: secret.path };
  }
  const historyField = history[0];
  if (historyField !== undefined) {
    return { ok: false, reason: "runtimeHistoryPresent", detail: historyField.path };
  }

  const authority = containsAuthorityClaim(parsed);
  if (authority !== undefined) {
    return { ok: false, reason: "authorityClaim", detail: authority };
  }

  const remote = containsRemoteReference(parsed);
  if (remote !== undefined) {
    return { ok: false, reason: "remoteReference", detail: remote };
  }

  const policyRefs = Array.isArray(candidate["policyRefs"])
    ? (candidate["policyRefs"] as unknown[]).filter(
        (ref): ref is string => typeof ref === "string",
      )
    : [];
  for (const ref of policyRefs) {
    if (!context.resolvesReference(ref)) {
      // Non-disclosing: the message names the reference, never why it failed to resolve.
      return { ok: false, reason: "unresolvedReference", detail: ref };
    }
  }

  const providerRefs = Array.isArray(candidate["providerRefs"])
    ? (candidate["providerRefs"] as unknown[]).filter(
        (ref): ref is string => typeof ref === "string",
      )
    : [];

  const current = context.current;
  const currentNames = new Set(current?.channels.map((channel) => channel.id) ?? []);
  const incomingChannels = Array.isArray(candidate["channels"])
    ? (candidate["channels"] as { id?: unknown }[])
        .map((channel) => channel.id)
        .filter((id): id is string => typeof id === "string")
    : [];

  const added = incomingChannels.filter((id) => !currentNames.has(id));
  const removed = [...currentNames].filter((id) => !incomingChannels.includes(id));

  return {
    ok: true,
    diff: {
      projectName: candidate["projectName"],
      added,
      removed,
      changed:
        current !== undefined && current.projectName !== candidate["projectName"]
          ? ["projectName"]
          : [],
      // Provider connections always import unauthorized (§5).
      requiresAuthorization: providerRefs,
    },
  };
}
