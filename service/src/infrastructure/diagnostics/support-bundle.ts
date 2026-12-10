/**
 * User-confirmed support bundle construction (NFR-SUP-001, ADR-069 §8).
 *
 * The service selects and revalidates restricted diagnostic facts. It never chooses a
 * destination, uploads the result, diagnoses a failure, or changes project truth. The
 * native shell owns the Save As dialog and atomic file promotion.
 */

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

import type {
  DiagnosticQuery,
  DiagnosticQueryOutcome,
  NormalizedDiagnosticRecord,
  SupportBundleBuildOutcome,
  SupportBundlePreview,
  SupportBundlePreviewOutcome,
  SupportBundleScope,
} from "../../ports/index.js";
import {
  SUPPORT_BUNDLE_INCLUDED_CATEGORIES,
  SUPPORT_BUNDLE_OMITTED_CATEGORIES,
} from "../../ports/index.js";
import { exportSafeRecord } from "./diagnostic-record.js";

export const DEFAULT_WINDOW_MINUTES = 30;
export const DEFAULT_MAX_RECORDS = 10_000;
export const DEFAULT_LINK_DEPTH = 1;
export const DEFAULT_MAX_SEGMENTS = 6;

export const ABSOLUTE_WINDOW_MINUTES = 24 * 60;
export const ABSOLUTE_MAX_RECORDS = 50_000;
export const ABSOLUTE_LINK_DEPTH = 2;
export const ABSOLUTE_MAX_SEGMENTS = 8;
export const BUNDLE_CEILING_BYTES = 20 * 1024 * 1024;
export const BUNDLE_SCHEMA_VERSION = "orchestra.support-bundle.v1";

export const OMITTED_CATEGORIES = SUPPORT_BUNDLE_OMITTED_CATEGORIES;
export const INCLUDED_CATEGORIES = SUPPORT_BUNDLE_INCLUDED_CATEGORIES;

export interface SupportBundleBuilderOptions {
  readonly query: (query: DiagnosticQuery) => Promise<DiagnosticQueryOutcome>;
  readonly now: () => string;
  readonly identity: () => {
    readonly serviceVersion: string;
    readonly schemaVersion: string;
    readonly osVersionClass: string;
  };
  readonly readiness: () => Readonly<Record<string, string>>;
  readonly counters?: () => Readonly<Record<string, number>>;
}

interface BoundedScope {
  readonly windowMinutes: number;
  readonly maxRecords: number;
  readonly linkDepth: number;
  readonly maxSegments: number;
  readonly exceeded: readonly string[];
}

/** Apply default selection limits and report invalid or excessive values without silently clamping the requested scope. */
function boundedScope(scope: SupportBundleScope): BoundedScope {
  const windowMinutes = scope.windowMinutes ?? DEFAULT_WINDOW_MINUTES;
  const maxRecords = scope.maxRecords ?? DEFAULT_MAX_RECORDS;
  const linkDepth = scope.linkDepth ?? DEFAULT_LINK_DEPTH;
  const maxSegments = scope.maxSegments ?? DEFAULT_MAX_SEGMENTS;
  const exceeded: string[] = [];
  if (!Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > ABSOLUTE_WINDOW_MINUTES) {
    exceeded.push("windowMinutes");
  }
  if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > ABSOLUTE_MAX_RECORDS) {
    exceeded.push("maxRecords");
  }
  if (!Number.isInteger(linkDepth) || linkDepth < 0 || linkDepth > ABSOLUTE_LINK_DEPTH) {
    exceeded.push("linkDepth");
  }
  if (!Number.isInteger(maxSegments) || maxSegments < 1 || maxSegments > ABSOLUTE_MAX_SEGMENTS) {
    exceeded.push("maxSegments");
  }
  return { windowMinutes, maxRecords, linkDepth, maxSegments, exceeded };
}

/** Digest the selected records or compressed archive for preview-to-build integrity binding. */
function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Deduplicate selected records by their writer, retained segment, scan sequence and timestamp. */
function recordKey(record: NormalizedDiagnosticRecord): string {
  return `${record.component}:${record.sourceSegment}:${record.sequence}:${record.observedAt}`;
}

/** Collect explicit diagnostic/causality identifiers for bounded related-record expansion. */
function linkIdentifiers(record: NormalizedDiagnosticRecord): ReadonlySet<string> {
  const values = new Set<string>();
  for (const candidate of [
    record.diagnosticId,
    record.traceId,
    record.correlationId,
    record.fields["spanId"],
    record.fields["parentSpanId"],
    record.fields["causationId"],
    record.fields["requestId"],
  ]) {
    if (typeof candidate === "string") values.add(candidate);
  }
  const linked = record.fields["linkedSpanIds"];
  if (Array.isArray(linked)) {
    for (const candidate of linked) {
      if (typeof candidate === "string") values.add(candidate);
    }
  }
  return values;
}

/** Serialize the scope, selection counts, digests and preview timestamp that must match the confirmed preview. */
function previewBinding(preview: SupportBundlePreview): string {
  return JSON.stringify({
    diagnosticId: preview.diagnosticId,
    traceId: preview.traceId ?? null,
    from: preview.from,
    to: preview.to,
    windowMinutes: preview.windowMinutes,
    maxRecords: preview.maxRecords,
    linkDepth: preview.linkDepth,
    maxSegments: preview.maxSegments,
    records: preview.records,
    omittedRecords: preview.omittedRecords,
    segments: preview.segments,
    archiveBytes: preview.archiveBytes,
    archiveSha256: preview.archiveSha256,
    selectionSha256: preview.selectionSha256,
    previewedAt: preview.previewedAt,
  });
}

/** Prepare a local diagnostic archive and rebuild it against the confirmed preview before returning bytes. */
export class SupportBundleBuilder {
  readonly #options: SupportBundleBuilderOptions;

  /** Inject trace queries and bounded installation metadata; destination selection remains outside this builder. */
  constructor(options: SupportBundleBuilderOptions) {
    this.#options = options;
  }

  /** Page through diagnostic results up to the supplied record limit, preserving incomplete-scan or remaining-page evidence. */
  async #queryTrace(query: DiagnosticQuery, stopAfter: number): Promise<{
    readonly records: readonly NormalizedDiagnosticRecord[];
    readonly incomplete: boolean;
  }> {
    const records: NormalizedDiagnosticRecord[] = [];
    let cursor: string | undefined;
    let incomplete = false;
    do {
      const outcome = await this.#options.query({
        ...query,
        limit: Math.min(500, stopAfter - records.length),
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (outcome.status !== "ok") break;
      records.push(...outcome.records);
      incomplete ||= outcome.truncatedScan;
      cursor = outcome.nextCursor;
    } while (cursor !== undefined && records.length < stopAfter);
    return {
      records,
      incomplete: incomplete || cursor !== undefined,
    };
  }

  /** Anchor the time window on one diagnostic, select its trace, and expand explicit links only to the requested depth. */
  async #select(scope: SupportBundleScope, bounded: BoundedScope): Promise<
    | {
        readonly ok: true;
        readonly anchor: NormalizedDiagnosticRecord;
        readonly records: readonly NormalizedDiagnosticRecord[];
        readonly from: string;
        readonly to: string;
        readonly incomplete: boolean;
      }
    | { readonly ok: false }
  > {
    const anchorOutcome = await this.#options.query({
      diagnosticId: scope.diagnosticId,
      limit: 1,
    });
    if (anchorOutcome.status !== "ok" || anchorOutcome.records.length === 0) {
      return { ok: false };
    }
    const anchor = anchorOutcome.records[0]!;
    const at = Date.parse(anchor.observedAt);
    if (Number.isNaN(at)) return { ok: false };
    const halfWindow = bounded.windowMinutes * 60 * 1_000;
    const from = new Date(at - halfWindow).toISOString();
    const to = new Date(at + halfWindow).toISOString();
    const traceId = anchor.traceId ?? anchor.correlationId;
    if (traceId === undefined) {
      return { ok: true, anchor, records: [anchor], from, to, incomplete: false };
    }
    const traced = await this.#queryTrace(
      { traceId, from, to },
      Math.min(ABSOLUTE_MAX_RECORDS, bounded.maxRecords + 1),
    );
    if (bounded.linkDepth === 0 || traced.incomplete) {
      return { ok: true, anchor, ...traced, from, to };
    }

    // Link expansion is bounded and identifier-only. Scan the same time window, then add
    // only records whose parent/span/causation/request identifiers touch the current
    // frontier. No message, title, output, or product field participates in traversal.
    const window = await this.#queryTrace({ from, to }, ABSOLUTE_MAX_RECORDS);
    const selected = new Map(traced.records.map((record) => [recordKey(record), record]));
    let frontier = [...traced.records];
    for (let depth = 0; depth < bounded.linkDepth && frontier.length > 0; depth += 1) {
      const identifiers = new Set(frontier.flatMap((record) => [...linkIdentifiers(record)]));
      const additions = window.records.filter((record) => {
        if (selected.has(recordKey(record))) return false;
        return [...linkIdentifiers(record)].some((identifier) => identifiers.has(identifier));
      });
      for (const record of additions) selected.set(recordKey(record), record);
      frontier = additions;
    }
    const records = [...selected.values()].sort((left, right) => {
      const time = Date.parse(left.observedAt) - Date.parse(right.observedAt);
      if (time !== 0) return time;
      if (left.component !== right.component) return left.component.localeCompare(right.component);
      return left.sequence - right.sequence;
    });
    return {
      ok: true,
      anchor,
      records,
      from,
      to,
      incomplete: window.incomplete,
    };
  }

  /** Reject oversized or incomplete selections, revalidate stored fields, and produce the compressed payload plus its bound preview. */
  async #prepare(
    scope: SupportBundleScope,
    previewedAt: string,
  ): Promise<
    | { readonly status: "ready"; readonly preview: SupportBundlePreview; readonly payload: Buffer }
    | Exclude<SupportBundlePreviewOutcome, { readonly status: "ready" }>
  > {
    const bounded = boundedScope(scope);
    if (bounded.exceeded.length > 0) {
      return {
        status: "refused",
        reasonCode: "SUPPORT_SCOPE_TOO_LARGE",
        exceeded: bounded.exceeded,
      };
    }
    const selection = await this.#select(scope, bounded);
    if (!selection.ok) {
      return { status: "refused", reasonCode: "DIAGNOSTIC_RECORD_UNAVAILABLE" };
    }

    const segments = new Set(selection.records.map((record) => record.sourceSegment)).size;
    const exceeded: string[] = [];
    if (selection.records.length > bounded.maxRecords) exceeded.push("records");
    if (segments > bounded.maxSegments) exceeded.push("segments");
    if (selection.incomplete) exceeded.push("diagnosticScan");
    if (exceeded.length > 0) {
      return { status: "refused", reasonCode: "SUPPORT_SCOPE_TOO_LARGE", exceeded };
    }

    // Export-time revalidation is deliberate: an older writer never gets to grandfather a
    // record past the current closed allowlist.
    const safe: NormalizedDiagnosticRecord[] = [];
    let omittedRecords = 0;
    for (const record of selection.records) {
      if (exportSafeRecord(record.fields).safe) safe.push(record);
      else omittedRecords += 1;
    }

    const recordsJson = JSON.stringify(safe);
    const recordsBytes = Buffer.byteLength(recordsJson, "utf8");
    const traceId = selection.anchor.traceId ?? selection.anchor.correlationId;
    const document = {
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      previewedAt,
      scope: {
        diagnosticId: scope.diagnosticId,
        ...(traceId === undefined ? {} : { traceId }),
        from: selection.from,
        to: selection.to,
        windowMinutes: bounded.windowMinutes,
        maxRecords: bounded.maxRecords,
        linkDepth: bounded.linkDepth,
        maxSegments: bounded.maxSegments,
      },
      identity: this.#options.identity(),
      readiness: this.#options.readiness(),
      counters: this.#options.counters?.() ?? {},
      includedCategories: INCLUDED_CATEGORIES,
      omittedCategories: OMITTED_CATEGORIES,
      omittedRecords,
      manifest: {
        files: [{ name: "records.json", bytes: recordsBytes, sha256: sha256(recordsJson) }],
      },
      records: safe,
    };
    const payload = gzipSync(Buffer.from(JSON.stringify(document), "utf8"));
    if (payload.byteLength > BUNDLE_CEILING_BYTES) {
      return { status: "refused", reasonCode: "SUPPORT_BUNDLE_TOO_LARGE" };
    }
    const archiveSha256 = sha256(payload);
    const preview: SupportBundlePreview = {
      diagnosticId: scope.diagnosticId,
      ...(traceId === undefined ? {} : { traceId }),
      from: selection.from,
      to: selection.to,
      windowMinutes: bounded.windowMinutes,
      maxRecords: bounded.maxRecords,
      linkDepth: bounded.linkDepth,
      maxSegments: bounded.maxSegments,
      records: safe.length,
      omittedRecords,
      segments,
      archiveBytes: payload.byteLength,
      archiveSha256,
      selectionSha256: sha256(recordsJson),
      previewedAt,
      includedCategories: INCLUDED_CATEGORIES,
      omittedCategories: OMITTED_CATEGORIES,
      retentionNotice:
        "The bundle is saved locally and never uploaded. Sending it is a separate action outside Orchestra.",
    };
    return { status: "ready", preview, payload };
  }

  /** Compute an export preview at the current time without returning archive bytes. */
  async preview(scope: SupportBundleScope): Promise<SupportBundlePreviewOutcome> {
    const prepared = await this.#prepare(scope, this.#options.now());
    return prepared.status === "ready"
      ? { status: "ready", preview: prepared.preview }
      : prepared;
  }

  /** Recompute the confirmed selection and refuse any changed binding before returning the local archive as base64. */
  async build(input: {
    readonly scope: SupportBundleScope;
    readonly confirmed: SupportBundlePreview;
  }): Promise<SupportBundleBuildOutcome> {
    const prepared = await this.#prepare(input.scope, input.confirmed.previewedAt);
    if (prepared.status !== "ready") return prepared;
    if (previewBinding(prepared.preview) !== previewBinding(input.confirmed)) {
      return { status: "refused", reasonCode: "SUPPORT_SCOPE_CHANGED" };
    }
    return {
      status: "built",
      archiveBase64: prepared.payload.toString("base64"),
      bytes: prepared.payload.byteLength,
      sha256: prepared.preview.archiveSha256,
      records: prepared.preview.records,
      omittedRecords: prepared.preview.omittedRecords,
    };
  }
}
