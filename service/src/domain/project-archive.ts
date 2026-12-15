/**
 * ADR-353: the project archive's format. An archive is untrusted input, so every part is parsed into its exact
 * shape before anything interprets it; these parsers never resolve paths, run code or reach the network.
 */
import type { CommittedDomainEvent, JsonObject } from "./platform-event.js";
import { PROJECT_RUNTIME_KINDS, type ProjectAgentBinding, type ProjectTeam } from "./project-registry.js";
import { USAGE_PROVIDERS, type UsageTelemetryRecord } from "./usage-telemetry.js";

export const PROJECT_ARCHIVE_KIND = "orchestra-project";
export const PROJECT_ARCHIVE_FORMAT = 1;
/** The file extension the native pickers offer. */
export const PROJECT_ARCHIVE_EXTENSION = "orchestra-project";

/**
 * The entries every archive holds. The code is not one of them: it travels through Git, and `repository.json` names the
 * branch and commits the arriving checkout must hold.
 */
export const PROJECT_ARCHIVE_REQUIRED_ENTRIES = [
  "manifest.json", "project.json", "history/events.jsonl", "history/usage.jsonl", "keys/context-signing.json", "repository.json",
] as const;

/** Parts of an archive that may vary in number: the project's files. */
const OPTIONAL_PREFIXES = ["files/"] as const;

/** One line of history may hold a large chat message or diagram, never more than this. */
export const PROJECT_ARCHIVE_MAX_EVENT_BYTES = 32 * 1024 * 1024;
/** The whole history is restored in one transaction, so it must fit in memory. */
export const PROJECT_ARCHIVE_MAX_HISTORY_BYTES = 256 * 1024 * 1024;

/** What an archive counts, for the preview and the receipt. */
export interface ProjectArchiveCounts {
  readonly events: number;
  readonly tasks: number;
  readonly measurements: number;
  readonly files: number;
  readonly bytes: number;
}

/** The first entry: what the archive holds and the size and SHA-256 of every other entry. */
export interface ProjectArchiveManifest {
  readonly kind: typeof PROJECT_ARCHIVE_KIND;
  readonly format: typeof PROJECT_ARCHIVE_FORMAT;
  readonly project: { readonly id: string; readonly name: string };
  readonly exportedAt: string;
  readonly counts: ProjectArchiveCounts;
  readonly entries: readonly { readonly path: string; readonly bytes: number; readonly sha256: string }[];
}

/** The project's registry entry as it travels: a definition and a team without this machine's bindings. */
export interface ArchivedProject {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
  readonly environment: string;
  readonly dataClassification: string;
  readonly definitionSchemaVersion: number;
  readonly definition: JsonObject;
  readonly team: ProjectTeam;
  readonly createdAt: string;
}

/** The public key that verifies the project's signed records; never a private key. */
export interface ArchivedSigningKey {
  readonly version: "ed25519-v1";
  readonly keyId: string;
  readonly publicKey: string;
}

/** A typed archive refusal; the reason is the public message. */
export class ProjectArchiveFormatError extends Error {
  override readonly name = "ProjectArchiveFormatError";
  constructor(readonly reasonCode: string) {
    super(reasonCode);
  }
}

/** The registry's identifier rule; an archive names a project the registry could hold. */
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const DECIMAL = /^[1-9][0-9]{0,15}$/u;

function refuse(reasonCode = "PROJECT_ARCHIVE_ENTRY_INVALID"): never {
  throw new ProjectArchiveFormatError(reasonCode);
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) refuse();
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  for (const key of required) if (!(key in value)) refuse();
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) refuse();
}

function text(value: unknown, maximum = 4_096): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) refuse();
  return value;
}

function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) refuse();
  return value as number;
}

function instant(value: unknown): string {
  if (typeof value !== "string" || !INSTANT.test(value) || Number.isNaN(Date.parse(value))) refuse();
  return value;
}

/** Accept the manifest only in its exact shape, with archive paths every machine can create. */
export function parseProjectArchiveManifest(value: unknown, validPath: (path: string) => boolean): ProjectArchiveManifest {
  const manifest = record(value);
  exactKeys(manifest, ["kind", "format", "project", "exportedAt", "counts", "entries"]);
  if (manifest["kind"] !== PROJECT_ARCHIVE_KIND) refuse("PROJECT_ARCHIVE_KIND_UNSUPPORTED");
  if (manifest["format"] !== PROJECT_ARCHIVE_FORMAT) refuse("PROJECT_ARCHIVE_FORMAT_UNSUPPORTED");
  const project = record(manifest["project"]);
  exactKeys(project, ["id", "name"]);
  if (typeof project["id"] !== "string" || !PROJECT_ID.test(project["id"])) refuse();
  const counts = record(manifest["counts"]);
  exactKeys(counts, ["events", "tasks", "measurements", "files", "bytes"]);
  if (!Array.isArray(manifest["entries"]) || manifest["entries"].length === 0) refuse();
  const seen = new Set<string>();
  const entries = manifest["entries"].map((raw) => {
    const entry = record(raw);
    exactKeys(entry, ["path", "bytes", "sha256"]);
    const path = text(entry["path"], 1_024);
    if (!validPath(path) || path === "manifest.json" || seen.has(path) ||
      (!(PROJECT_ARCHIVE_REQUIRED_ENTRIES as readonly string[]).includes(path) && !OPTIONAL_PREFIXES.some((prefix) => path.startsWith(prefix)))) {
      refuse();
    }
    seen.add(path);
    if (typeof entry["sha256"] !== "string" || !SHA256.test(entry["sha256"])) refuse();
    return { path, bytes: count(entry["bytes"]), sha256: entry["sha256"] };
  });
  for (const required of PROJECT_ARCHIVE_REQUIRED_ENTRIES) if (required !== "manifest.json" && !seen.has(required)) refuse("PROJECT_ARCHIVE_ENTRY_MISSING");
  return {
    kind: PROJECT_ARCHIVE_KIND, format: PROJECT_ARCHIVE_FORMAT,
    project: { id: project["id"], name: text(project["name"], 200) }, exportedAt: instant(manifest["exportedAt"]),
    counts: { events: count(counts["events"]), tasks: count(counts["tasks"]),
      measurements: count(counts["measurements"]), files: count(counts["files"]), bytes: count(counts["bytes"]) },
    entries,
  };
}

/** Accept the archived registry entry; the team is checked again by the registry when the project arrives. */
export function parseArchivedProject(value: unknown, projectId: string): ArchivedProject {
  const project = record(value);
  exactKeys(project, ["id", "name", "organization", "environment", "dataClassification", "definitionSchemaVersion", "definition", "team", "createdAt"]);
  if (project["id"] !== projectId) refuse("PROJECT_ARCHIVE_PROJECT_MISMATCH");
  const team = record(project["team"]);
  exactKeys(team, ["consultants"], ["manager"]);
  if (!Array.isArray(team["consultants"]) || team["consultants"].length > 64) refuse();
  const binding = (raw: unknown): ProjectAgentBinding => {
    const agent = record(raw);
    text(agent["id"], 512); text(agent["name"], 200); text(agent["role"], 200); text(agent["color"], 64);
    if (agent["runtimeKind"] !== undefined && !(PROJECT_RUNTIME_KINDS as readonly unknown[]).includes(agent["runtimeKind"])) refuse();
    return agent as unknown as ProjectAgentBinding;
  };
  if (!Number.isSafeInteger(project["definitionSchemaVersion"])) refuse();
  return {
    id: projectId, name: text(project["name"], 200), organization: text(project["organization"], 200),
    environment: text(project["environment"], 200), dataClassification: text(project["dataClassification"], 200),
    definitionSchemaVersion: project["definitionSchemaVersion"] as number, definition: record(project["definition"]) as JsonObject,
    team: { ...(team["manager"] === undefined ? {} : { manager: binding(team["manager"]) }), consultants: team["consultants"].map(binding) },
    createdAt: instant(project["createdAt"]),
  };
}

/** Accept the archived public key in its exact shape; the key ID is checked against the key by the trust store. */
export function parseArchivedSigningKey(value: unknown): ArchivedSigningKey {
  const key = record(value);
  exactKeys(key, ["version", "keyId", "publicKey"]);
  if (key["version"] !== "ed25519-v1" || typeof key["keyId"] !== "string" || !/^context-key:[a-f0-9]{24}$/u.test(key["keyId"]) ||
    typeof key["publicKey"] !== "string" || !/^[A-Za-z0-9_-]{40,200}$/u.test(key["publicKey"])) refuse("PROJECT_ARCHIVE_KEY_INVALID");
  return { version: "ed25519-v1", keyId: key["keyId"], publicKey: key["publicKey"] };
}

/** One archived event and its receipts. */
export interface ParsedArchivedEvent {
  readonly event: CommittedDomainEvent;
  readonly receipts: readonly { readonly idempotencyKey: string; readonly idempotencyFingerprint: string }[];
}

/** Accept one line of history: an event of this tenant and project with its exact committed shape and receipts. */
export function parseArchivedEvent(line: string, expected: { readonly tenantId: string; readonly projectId: string }): ParsedArchivedEvent {
  // Each character is at least one byte; the reader bounds each line's bytes before it arrives here.
  if (line.length === 0 || line.length > PROJECT_ARCHIVE_MAX_EVENT_BYTES) refuse("PROJECT_ARCHIVE_HISTORY_INVALID");
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { refuse("PROJECT_ARCHIVE_HISTORY_INVALID"); }
  const archived = record(parsed);
  exactKeys(archived, ["event", "receipts"]);
  const event = record(archived["event"]);
  exactKeys(event, ["id", "schema", "tenantId", "aggregate", "occurredAt", "recordedAt", "actor", "correlationId", "classification", "payload"],
    ["projectFeed", "runFeed", "causationId", "traceId"]);
  if (event["tenantId"] !== expected.tenantId) refuse("PROJECT_ARCHIVE_HISTORY_INVALID");
  const aggregate = record(event["aggregate"]);
  exactKeys(aggregate, ["type", "id", "sequence"]);
  text(aggregate["type"], 256); text(aggregate["id"], 512);
  // Local grants and spending limits never travel, even through a record outside the feed.
  if (aggregate["type"] === "project_tool_approval" || aggregate["type"] === "project_manager_takeover" ||
      aggregate["type"] === "project_budget") refuse("PROJECT_ARCHIVE_HISTORY_INVALID");
  if (!Number.isSafeInteger(aggregate["sequence"]) || (aggregate["sequence"] as number) < 1) refuse("PROJECT_ARCHIVE_HISTORY_INVALID");
  if (event["projectFeed"] !== undefined) {
    const feed = record(event["projectFeed"]);
    exactKeys(feed, ["projectId", "position"]);
    if (feed["projectId"] !== expected.projectId || typeof feed["position"] !== "string" || !DECIMAL.test(feed["position"])) refuse("PROJECT_ARCHIVE_HISTORY_INVALID");
  }
  if (event["runFeed"] !== undefined) {
    const feed = record(event["runFeed"]);
    exactKeys(feed, ["runId", "position"]);
    text(feed["runId"], 512);
    if (typeof feed["position"] !== "string" || !DECIMAL.test(feed["position"])) refuse("PROJECT_ARCHIVE_HISTORY_INVALID");
  }
  const actor = record(event["actor"]);
  exactKeys(actor, ["kind", "id"], ["agentAttemptId", "executorId"]);
  text(actor["kind"], 64); text(actor["id"], 512);
  text(event["id"], 512); text(event["schema"], 256); text(event["correlationId"], 1_024);
  instant(event["occurredAt"]); instant(event["recordedAt"]);
  if (event["causationId"] !== undefined) text(event["causationId"], 1_024);
  if (event["traceId"] !== undefined) text(event["traceId"], 1_024);
  if (!Array.isArray(event["classification"]) || event["classification"].length > 16 ||
    !event["classification"].every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 64)) refuse("PROJECT_ARCHIVE_HISTORY_INVALID");
  record(event["payload"]);
  if (!Array.isArray(archived["receipts"]) || archived["receipts"].length > 8) refuse("PROJECT_ARCHIVE_HISTORY_INVALID");
  const receipts = archived["receipts"].map((raw) => {
    const receipt = record(raw);
    exactKeys(receipt, ["idempotencyKey", "idempotencyFingerprint"]);
    return { idempotencyKey: text(receipt["idempotencyKey"], 1_024), idempotencyFingerprint: text(receipt["idempotencyFingerprint"], 8_192) };
  });
  return { event: event as unknown as CommittedDomainEvent, receipts };
}

/** Accept one archived measurement of this tenant and project in its exact stored shape. */
export function parseArchivedUsage(line: string, expected: { readonly tenantId: string; readonly projectId: string }): UsageTelemetryRecord {
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { refuse("PROJECT_ARCHIVE_USAGE_INVALID"); }
  const usage = record(parsed);
  exactKeys(usage, ["id", "tenantId", "projectId", "taskId", "attemptId", "provider", "model", "inputTokens", "outputTokens", "cacheReadTokens",
    "totalTokens", "costUsd", "costProvenance", "totalDurationMs", "loadDurationMs", "promptEvalDurationMs", "evalDurationMs", "source",
    "measuredAt", "recordedAt"], ["turnId", "cacheWriteTokens", "reasoningTokens"]);
  if (usage["tenantId"] !== expected.tenantId || usage["projectId"] !== expected.projectId) refuse("PROJECT_ARCHIVE_USAGE_INVALID");
  const optionalText = (key: string) => { if (usage[key] !== null && usage[key] !== undefined) text(usage[key], 512); };
  const optionalCount = (key: string) => { if (usage[key] !== null && usage[key] !== undefined) count(usage[key]); };
  text(usage["id"], 512); text(usage["model"], 512);
  ["taskId", "attemptId", "turnId"].forEach(optionalText);
  ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens", "totalDurationMs",
    "loadDurationMs", "promptEvalDurationMs", "evalDurationMs"].forEach(optionalCount);
  if (!(USAGE_PROVIDERS as readonly unknown[]).includes(usage["provider"]) ||
    !["providerReported", "estimated", "unknown", "localZero"].includes(usage["costProvenance"] as string) ||
    !["provider_stream", "provider_final", "estimated"].includes(usage["source"] as string) ||
    (usage["costUsd"] !== null && (typeof usage["costUsd"] !== "string" || !/^\d{1,12}(?:\.\d{1,12})?$/u.test(usage["costUsd"])))) {
    refuse("PROJECT_ARCHIVE_USAGE_INVALID");
  }
  instant(usage["measuredAt"]); instant(usage["recordedAt"]);
  return usage as unknown as UsageTelemetryRecord;
}

/**
 * The team as it leaves or arrives: provider-profile bindings and execution routes other than the
 * machine's own never travel (ADR-027 §5). An agent the arriving machine cannot run as configured
 * arrives without a runtime, so nothing runs on a substituted model; the human chooses again.
 */
export function portableTeam(team: ProjectTeam, runnable: (agent: ProjectAgentBinding) => boolean = () => true):
  { readonly team: ProjectTeam; readonly needsSetup: readonly { readonly id: string; readonly name: string; readonly runtimeKind?: string; readonly model?: string }[] } {
  const needsSetup: { id: string; name: string; runtimeKind?: string; model?: string }[] = [];
  const portable = (agent: ProjectAgentBinding): ProjectAgentBinding => {
    // ADR-496: a billing account, like a provider account, belongs to this computer; the receiving person chooses their own.
    const { providerProfileId: _profile, billing: _billing, executionBackendId, ...rest } = agent;
    const kept: ProjectAgentBinding = { ...rest, ...(executionBackendId === "acp-runtime" ? { executionBackendId } : {}) };
    if (kept.runtimeKind === undefined || runnable(kept)) return kept;
    needsSetup.push({ id: kept.id, name: kept.name, runtimeKind: kept.runtimeKind, ...(kept.configuredModel === undefined ? {} : { model: kept.configuredModel }) });
    const { runtimeKind: _kind, configuredModel: _model, configuredReasoningEffort: _effort, configuredSpeed: _speed,
      experimentalContextManagement: _context, ...unconfigured } = kept;
    return unconfigured;
  };
  return { team: { ...(team.manager === undefined ? {} : { manager: portable(team.manager) }), consultants: team.consultants.map(portable) }, needsSetup };
}
