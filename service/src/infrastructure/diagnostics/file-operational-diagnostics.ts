/** Compose record validation with serialized segment appends for sidecar diagnostics. Invalid records and I/O failures reject; quota drops are counted separately and still return the allocated diagnostic ID. */
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type {
  OperationalDiagnosticEvent,
  OperationalDiagnosticReceipt,
  OperationalDiagnosticsPort,
} from "../../ports/index.js";
import { buildDiagnosticRecord } from "./diagnostic-record.js";
import type { DiagnosticRefusalReason } from "./diagnostic-record.js";
import { DiagnosticSegmentStore, MAX_CLOSED_GENERATIONS, MAX_SEGMENT_BYTES, WRITER_QUOTA_BYTES } from "./diagnostic-segment-store.js";
import { TaskTimingHistory } from "./task-timing-history.js";

// Field validation, the closed key set, and redaction live in diagnostic-record.ts; segment
// rotation, retention, and quota live in diagnostic-segment-store.ts. This module composes
// them and owns nothing else (ADR-069 §2/§5/§6).

/**
 * A record refused at the diagnostic boundary (ADR-069 §2/§6).
 *
 * Carries the reason and the field name only. The offending value is deliberately absent:
 * this error travels into logs and error paths, so echoing the value would reintroduce
 * exactly what the refusal exists to keep out.
 */
export class OperationalDiagnosticRefused extends Error {
  readonly reason: DiagnosticRefusalReason;
  readonly field: string;

  /** Create a content-free refusal carrying only the stable error code, field name and validation reason. */
  constructor(reason: DiagnosticRefusalReason, field: string) {
    super("OPERATIONAL_DIAGNOSTIC_INVALID");
    this.name = "OperationalDiagnosticRefused";
    this.reason = reason;
    this.field = field;
  }
}

export interface FileOperationalDiagnosticsOptions {
  readonly dataRoot: string;
  readonly component: "sidecar";
  readonly clock?: { now(): string };
  readonly ids?: { nextId(): string };
  readonly maxBytes?: number;
  readonly generations?: number;
  /** ADR-327: the human's limits.json log settings (closed generations, days kept, bytes per writer); absent values keep ADR-069's. */
  readonly retention?: {
    readonly maxClosedGenerations?: number;
    readonly maxRecordAgeMs?: number;
    readonly writerQuotaBytes?: number;
  };
}

/**
 * Mode-A operational diagnostics.
 *
 * Each line is a closed, bounded metadata record. The API intentionally cannot accept a
 * message, exception, URL, filesystem path, header, request body, or provider content.
 */
export class FileOperationalDiagnostics implements OperationalDiagnosticsPort {
  readonly #component: "sidecar";
  readonly #clock: { now(): string };
  readonly #ids: { nextId(): string };
  readonly #segments: DiagnosticSegmentStore;
  readonly taskTiming?: TaskTimingHistory;
  #writes: Promise<void> = Promise.resolve();
  #dropped = 0;

  /** Validate test overrides and configure the sidecar’s log namespace with injectable timestamps and diagnostic IDs. */
  constructor(options: FileOperationalDiagnosticsOptions) {
    if (
      options.maxBytes !== undefined
      && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 512)
    ) {
      throw new Error("OPERATIONAL_DIAGNOSTIC_LIMIT_INVALID");
    }
    if (
      options.generations !== undefined
      && (!Number.isSafeInteger(options.generations)
        || options.generations < 1
        || options.generations > 10)
    ) {
      throw new Error("OPERATIONAL_DIAGNOSTIC_GENERATIONS_INVALID");
    }
    this.#component = options.component;
    this.#clock = options.clock ?? { now: () => new Date().toISOString() };
    this.#ids = options.ids ?? {
      nextId: () => `diagnostic-${randomUUID()}`,
    };
    // Rotation, generation shifting, promotion, retention, and quota belong to the
    // segment store (ADR-069 §5). `maxBytes`/`generations` remain as test-only overrides;
    // reserve at most one default segment's share for compact timing within the
    // existing writer quota. The desktop writer and ordinary trace reader stay separate.
    const quota = options.retention?.writerQuotaBytes ?? WRITER_QUOTA_BYTES;
    const timingQuota = Math.min(MAX_SEGMENT_BYTES, Math.floor(quota / (MAX_CLOSED_GENERATIONS + 1)));
    const logDirectory = join(options.dataRoot, "logs");
    const store = {
      namespace: options.component,
      clock: this.#clock,
      ids: { nextId: () => `segment-${randomUUID()}` },
      ...(options.retention?.maxClosedGenerations === undefined ? {} : { maxClosedGenerations: options.retention.maxClosedGenerations }),
      ...(options.retention?.maxRecordAgeMs === undefined ? {} : { maxRecordAgeMs: options.retention.maxRecordAgeMs }),
      ...(options.generations === undefined
        ? {}
        : { maxClosedGenerations: options.generations }),
    };
    if (timingQuota >= 512) this.taskTiming = new TaskTimingHistory({ ...store,
      logDirectory: join(logDirectory, "task-timing"), writerQuotaBytes: timingQuota });
    this.#segments = new DiagnosticSegmentStore({ ...store, logDirectory,
      writerQuotaBytes: this.taskTiming ? quota - timingQuota : quota,
      ...(options.maxBytes === undefined ? {} : { maxSegmentBytes: options.maxBytes }) });
  }

  /** Validate and enqueue one metadata record; a failed earlier append does not poison the queue for later records. */
  async record(
    event: OperationalDiagnosticEvent,
  ): Promise<OperationalDiagnosticReceipt> {
    // Allocate the ID before persistence. It is returned after successful append or quota
    // refusal; validation and I/O failures reject instead of returning a receipt.
    const diagnosticId = this.#ids.nextId();
    const built = buildDiagnosticRecord({
      ...event,
      observedAt: this.#clock.now(),
      diagnosticId,
      component: this.#component,
    });
    if (!built.ok) {
      // §2: a failed diagnostic never replaces or masks the original operation result.
      // Callers already wrap `record()` in `.catch(() => undefined)`, so this throw stays
      // inside the diagnostic boundary.
      //
      // The message keeps the stable `OPERATIONAL_DIAGNOSTIC_INVALID` code rather than
      // encoding the reason into it: an error code is a contract, and the refusal detail
      // belongs in structured properties where it can be read without string parsing.
      // Both carry only the reason and the field name — never the offending value.
      throw new OperationalDiagnosticRefused(built.reason, built.field);
    }
    const record = built.record;
    this.taskTiming?.capture(record);
    const line = `${JSON.stringify(record)}\n`;
    // Appends are serialised through one chain so rotation, generation shifting, and
    // promotion never interleave with a concurrent write to the same segment.
    const write = this.#writes
      .catch(() => undefined)
      .then(async () => {
        const outcome = await this.#segments.append(line);
        if (!outcome.stored) this.#dropped += 1;
      });
    this.#writes = write;
    await write;
    return { diagnosticId: record.diagnosticId };
  }

  /**
   * Records dropped because the writer's quota could not accommodate them (ADR-069 §5).
   *
   * Exposed rather than silently accumulated: a trace with a hole in it must be able to say
   * so, since a viewer that cannot distinguish "nothing happened" from "we ran out of room"
   * will let a reader conclude the former.
   */
  droppedRecords(): number {
    return this.#dropped;
  }

}
