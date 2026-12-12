/** Read desktop and sidecar diagnostic segments into a time-ordered query projection. Normalize the legacy desktop shape, scope project queries through unambiguous record links, and paginate the retained records. Cursors are scan coordinates, not durable event-store offsets. */

import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import type {
  DiagnosticQuery,
  DiagnosticQueryOutcome,
  DiagnosticTraceQueryPort,
  NormalizedDiagnosticRecord,
} from "../../ports/index.js";
import { parseSegment } from "./diagnostic-segment-store.js";
import { exportSafeRecord } from "./diagnostic-record.js";
import type { SegmentWriterNamespace } from "./diagnostic-segment-store.js";

export type {
  DiagnosticPlane,
  DiagnosticQuery,
  DiagnosticQueryOutcome,
  NormalizedDiagnosticRecord,
} from "../../ports/index.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
/** Hard bound on how much of the plane one query may walk (§5's spirit, applied to reads). */
const MAX_SCANNED_RECORDS = 50_000;

const SEGMENT_EVENT_CODES = new Set([
  "DIAGNOSTIC_SEGMENT_OPENED",
  "DIAGNOSTIC_SEGMENT_CLOSED",
]);

export interface DiagnosticTraceReaderOptions {
  readonly logDirectory: string;
  readonly namespaces?: readonly SegmentWriterNamespace[];
}

/** Exclude segment manifests and project supported record shapes onto common timestamp and correlation fields. */
function normalize(
  raw: Record<string, unknown>,
  fallbackComponent: string,
  sourceSegment: string,
  sequence: number,
): NormalizedDiagnosticRecord | undefined {
  const component =
    typeof raw["component"] === "string" ? raw["component"] : fallbackComponent;
  const code = typeof raw["code"] === "string" ? raw["code"] : undefined;
  const eventCode =
    typeof raw["eventCode"] === "string" ? raw["eventCode"] : undefined;

  // Segment bookkeeping is structure, not evidence. It is excluded from query results so a
  // reader counting records sees diagnostics, not file-management noise.
  if (eventCode !== undefined && SEGMENT_EVENT_CODES.has(eventCode)) {
    return undefined;
  }

  const v1 = raw["schemaVersion"] === "orchestra.diagnostic.v1";
  let observedAt: string | undefined;
  if (typeof raw["observedAt"] === "string") {
    observedAt = raw["observedAt"];
  } else if (typeof raw["timestampMs"] === "number") {
    // Legacy desktop shape. Converting here rather than at the query boundary keeps every
    // downstream comparison working on one representation.
    const instant = new Date(raw["timestampMs"]);
    if (!Number.isFinite(instant.getTime())) return undefined;
    observedAt = instant.toISOString();
  } else if (typeof raw["timestamp"] === "string") {
    observedAt = raw["timestamp"];
  }
  if (observedAt === undefined || Number.isNaN(Date.parse(observedAt))) {
    return undefined;
  }

  return {
    plane: v1 ? "v1" : "legacyDesktop",
    component,
    sourceSegment,
    sequence,
    observedAt,
    ...(typeof raw["diagnosticId"] === "string"
      ? { diagnosticId: raw["diagnosticId"] }
      : {}),
    ...(code === undefined ? {} : { code }),
    ...(typeof raw["severity"] === "string"
      ? { severity: raw["severity"] }
      : {}),
    ...(typeof raw["traceId"] === "string" ? { traceId: raw["traceId"] } : {}),
    ...(typeof raw["correlationId"] === "string"
      ? { correlationId: raw["correlationId"] }
      : {}),
    fields: raw,
  };
}

/** Total order: observed time, then writer, then that writer's own sequence. */
function compare(
  a: NormalizedDiagnosticRecord,
  b: NormalizedDiagnosticRecord,
): number {
  const byTime = Date.parse(a.observedAt) - Date.parse(b.observedAt);
  if (byTime !== 0) return byTime;
  if (a.component !== b.component) return a.component < b.component ? -1 : 1;
  return a.sequence - b.sequence;
}

/** Encode the ordering coordinates of the last returned record for the next scan. */
function cursorOf(record: NormalizedDiagnosticRecord): string {
  return `${Date.parse(record.observedAt)}:${record.component}:${record.sequence}`;
}

/** Compare a record with a scan cursor; restart selection when cursor coordinates cannot be parsed. */
function afterCursor(
  record: NormalizedDiagnosticRecord,
  cursor: string,
): boolean {
  const [instant, component, sequence] = cursor.split(":");
  const at = Number(instant);
  const seq = Number(sequence);
  if (!Number.isFinite(at) || component === undefined || !Number.isFinite(seq)) {
    // An unreadable cursor restarts from the beginning rather than silently returning
    // nothing, which would look like "no diagnostics" instead of "bad cursor".
    return true;
  }
  const recordAt = Date.parse(record.observedAt);
  if (recordAt !== at) return recordAt > at;
  if (record.component !== component) return record.component > component;
  return record.sequence > seq;
}

/** Match a trace selector against trace/correlation identity, never a request ID. */
function traceKeys(record: NormalizedDiagnosticRecord): string[] {
  return [record.traceId, record.correlationId]
    .filter((value): value is string => typeof value === "string");
}

/** Join related project evidence by any recorded causal request or trace identity. */
function linkKeys(record: NormalizedDiagnosticRecord): string[] {
  return [...traceKeys(record), record.fields["requestId"]]
    .filter((value): value is string => typeof value === "string");
}

/** Only project-owned records establish access to unscoped records.
 * An identifier also used by another project is ambiguous and grants no access.
 */
function projectRecords(all: readonly NormalizedDiagnosticRecord[], projectId: string) {
  let omittedUnsafeRecords = 0;
  const safe = all.filter(record => {
    let accepted = false;
    try { accepted = exportSafeRecord(record.fields).safe; } catch { /* Malformed stored evidence is unavailable. */ }
    if (!accepted && record.fields["projectId"] === projectId) omittedUnsafeRecords++;
    return accepted;
  });
  const owned = safe.filter(record => record.fields["projectId"] === projectId);
  const foreign = safe.filter(record => record.fields["projectId"] !== undefined && record.fields["projectId"] !== projectId);
  const links = new Set(owned.flatMap(linkKeys));
  const foreignLinks = new Set(foreign.flatMap(linkKeys));
  const work = new Set(owned.map(record => record.fields["workItemId"]).filter(value => typeof value === "string"));
  const attempts = new Set(owned.map(record => record.fields["attemptId"]).filter(value => typeof value === "string"));
  const foreignWork = new Set(foreign.map(record => record.fields["workItemId"]));
  const foreignAttempts = new Set(foreign.map(record => record.fields["attemptId"]));
  return {
    records: safe.filter(record => {
      if (record.fields["projectId"] !== undefined) return record.fields["projectId"] === projectId;
      const keys = linkKeys(record);
      const item = record.fields["workItemId"] ?? record.fields["operationId"];
      const attempt = record.fields["attemptId"];
      if (keys.some(key => foreignLinks.has(key)) || typeof item === "string" && foreignWork.has(item) ||
          typeof attempt === "string" && foreignAttempts.has(attempt)) return false;
      return keys.some(key => links.has(key)) || typeof item === "string" && work.has(item) ||
        typeof attempt === "string" && attempts.has(attempt);
    }),
    omittedUnsafeRecords,
  };
}

/** Query configured writer segments; project-scoped reads additionally screen records and exclude ambiguous foreign links. */
export class DiagnosticTraceReader implements DiagnosticTraceQueryPort {
  readonly #directory: string;
  readonly #namespaces: readonly SegmentWriterNamespace[];

  /** Bind the trusted log directory and permitted writer namespaces; no file path comes from a query. */
  constructor(options: DiagnosticTraceReaderOptions) {
    this.#directory = options.logDirectory;
    this.#namespaces = options.namespaces ?? ["desktop", "sidecar"];
  }

  /** Ordinary trace queries page forwards. A Task snapshot reads the newest records first to keep recent turns visible on busy projects. */
  async #readNamespace(
    namespace: SegmentWriterNamespace,
    snapshot?: { projectId: string; workItemId: string; codes: readonly string[]; scanned: number },
  ): Promise<readonly NormalizedDiagnosticRecord[]> {
    const prefix = `${namespace}.jsonl`;
    const entries = await readdir(this.#directory).catch(() => []);
    const generations: { path: string; sourceSegment: string; order: number }[] = [];
    for (const name of entries) {
      if (name === prefix) {
        generations.push({
          path: join(this.#directory, name),
          sourceSegment: name,
          order: 0,
        });
        continue;
      }
      if (!name.startsWith(`${prefix}.`)) continue;
      const suffix = name.slice(prefix.length + 1);
      const generation = Number(suffix);
      // `.staging` and any other non-numeric suffix is in-flight bookkeeping, not a
      // readable generation.
      if (!Number.isInteger(generation) || generation < 1) continue;
      generations.push({
        path: join(this.#directory, name),
        sourceSegment: name,
        order: -generation,
      });
    }
    generations.sort((a, b) => snapshot ? b.order - a.order : a.order - b.order);

    const records: NormalizedDiagnosticRecord[] = [];
    let sequence = 0;
    for (const generation of generations) {
      const info = await stat(generation.path).catch(() => undefined);
      if (info === undefined || !info.isFile()) continue;
      const contents = await readFile(generation.path, "utf8").catch(() => "");
      const lines = parseSegment(contents).lines;
      for (const line of snapshot ? lines.toReversed() : lines) {
        if (sequence >= MAX_SCANNED_RECORDS) break;
        let raw: Record<string, unknown>;
        try {
          raw = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
        sequence++;
        // No correlation expansion for timing. Keep unrelated records out of memory and the export-screening pass.
        if (snapshot && (raw["projectId"] !== snapshot.projectId || raw["workItemId"] !== snapshot.workItemId ||
          typeof raw["code"] !== "string" || !snapshot.codes.includes(raw["code"]))) continue;
        const normalized = normalize(raw, namespace, generation.sourceSegment, snapshot ? MAX_SCANNED_RECORDS - sequence : sequence);
        if (normalized !== undefined) records.push(normalized);
        if (sequence >= MAX_SCANNED_RECORDS) break;
      }
      if (sequence >= MAX_SCANNED_RECORDS) break;
    }
    if (snapshot) snapshot.scanned += sequence;
    return records;
  }

  /** Select scoped records and optional related correlations, then apply filters and pagination; an absent requested diagnostic returns unavailable. */
  async query(query: DiagnosticQuery = {}): Promise<DiagnosticQueryOutcome> {
    const limit = Math.min(
      Math.max(1, Math.trunc(query.limit ?? DEFAULT_LIMIT)),
      MAX_LIMIT,
    );
    const namespaces =
      query.component === undefined ? this.#namespaces : [query.component];

    const snapshot = query.recentTaskCodes && query.projectId && query.workItemId && !query.includeRelated && !query.cursor
      ? { projectId: query.projectId, workItemId: query.workItemId, codes: query.recentTaskCodes, scanned: 0 } : undefined;
    const all: NormalizedDiagnosticRecord[] = [];
    for (const namespace of namespaces) {
      all.push(...(await this.#readNamespace(namespace, snapshot)));
    }
    all.sort(compare);
    const scoped = query.projectId === undefined ? { records: all, omittedUnsafeRecords: 0 } : projectRecords(all, query.projectId);
    const selected = scoped.records.filter(record =>
      (query.diagnosticId === undefined || record.diagnosticId === query.diagnosticId) &&
      (query.requestId === undefined || record.fields["requestId"] === query.requestId) &&
      (query.traceId === undefined || traceKeys(record).includes(query.traceId)) &&
      (query.workItemId === undefined || record.fields["workItemId"] === query.workItemId || record.fields["operationId"] === query.workItemId) &&
      (query.attemptId === undefined || record.fields["attemptId"] === query.attemptId));
    const related = new Set(query.includeRelated ? selected.flatMap(linkKeys) : []);

    const from = query.from === undefined ? undefined : Date.parse(query.from);
    const to = query.to === undefined ? undefined : Date.parse(query.to);

    const selectedSet = new Set(selected);
    const matched = scoped.records.filter((record) => {
      if (!selectedSet.has(record) && !linkKeys(record).some(key => related.has(key))) return false;
      if (query.severity !== undefined && record.severity !== query.severity) {
        return false;
      }
      if (query.code !== undefined && record.code !== query.code) return false;
      const at = Date.parse(record.observedAt);
      if (from !== undefined && !Number.isNaN(from) && at < from) return false;
      if (to !== undefined && !Number.isNaN(to) && at > to) return false;
      if (query.cursor !== undefined && !afterCursor(record, query.cursor)) {
        return false;
      }
      return true;
    });

    if (query.diagnosticId !== undefined && (query.includeRelated ? selected.length === 0 : matched.length === 0)) {
      return { status: "unavailable", reasonCode: "DIAGNOSTIC_RECORD_UNAVAILABLE" };
    }

    const page = snapshot ? matched.slice(-limit) : matched.slice(0, limit);
    const last = page[page.length - 1];
    return {
      status: "ok",
      records: page,
      ...(!snapshot && matched.length > limit && last !== undefined
        ? { nextCursor: cursorOf(last) }
        : {}),
      scanned: snapshot?.scanned ?? all.length,
      truncatedScan: snapshot ? snapshot.scanned >= MAX_SCANNED_RECORDS || matched.length > limit : all.length >= MAX_SCANNED_RECORDS,
      ...(query.projectId === undefined ? {} : { omittedUnsafeRecords: scoped.omittedUnsafeRecords ?? 0 }),
    };
  }
}
