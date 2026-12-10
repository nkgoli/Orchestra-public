// P1-14/P1-15 — the event-store schema and the transaction-agnostic append core.
//
// `appendWithinTransaction` performs the whole append EXCEPT begin/commit/rollback: the
// caller owns the transaction. SqliteEventStore.append wraps it in one BEGIN IMMEDIATE; the
// scheduler store's acceptFencedResult composes the SAME core with a fence check inside a
// single transaction, so ADR-010's no-TOCTOU guarantee holds (there is deliberately no
// separate "check fence then append" seam to race).

import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AppendDomainEventRequest, AppendDomainEventResult, ClockPort } from "../../ports/index.js";
import type { ActorRef, CommittedDomainEvent, JsonObject } from "../../domain/index.js";

export const EVENT_STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS global_counter (
  only_one INTEGER PRIMARY KEY CHECK (only_one = 1),
  next_seq INTEGER NOT NULL
);
INSERT OR IGNORE INTO global_counter (only_one, next_seq) VALUES (1, 1);

CREATE TABLE IF NOT EXISTS aggregate_counters (
  aggregate_type TEXT NOT NULL,
  aggregate_id   TEXT NOT NULL,
  next_sequence  INTEGER NOT NULL,
  PRIMARY KEY (aggregate_type, aggregate_id)
);
CREATE TABLE IF NOT EXISTS project_feed_counters (
  project_id    TEXT PRIMARY KEY,
  next_position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS run_feed_counters (
  run_id        TEXT PRIMARY KEY,
  next_position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS domain_events (
  id                 TEXT PRIMARY KEY,
  global_seq         INTEGER NOT NULL UNIQUE,
  tenant_id          TEXT NOT NULL,
  aggregate_type     TEXT NOT NULL,
  aggregate_id       TEXT NOT NULL,
  aggregate_sequence INTEGER NOT NULL,
  project_id         TEXT,
  project_position   INTEGER,
  run_id             TEXT,
  run_position       INTEGER,
  schema             TEXT NOT NULL,
  occurred_at        TEXT NOT NULL,
  recorded_at        TEXT NOT NULL,
  actor              TEXT NOT NULL,
  correlation_id     TEXT NOT NULL,
  causation_id       TEXT,
  trace_id           TEXT,
  classification     TEXT NOT NULL,
  payload            TEXT NOT NULL,
  UNIQUE (aggregate_type, aggregate_id, aggregate_sequence),
  UNIQUE (project_id, project_position),
  UNIQUE (run_id, run_position)
);
CREATE TABLE IF NOT EXISTS outbox (
  event_id         TEXT PRIMARY KEY REFERENCES domain_events(id),
  global_seq       INTEGER NOT NULL,
  tenant_id        TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  dispatched_at    TEXT,
  claim_id         TEXT,
  consumer_id      TEXT,
  lease_expires_at TEXT,
  delivery_attempt INTEGER NOT NULL DEFAULT 0
);
-- The poller's claim query filters on (tenant_id, dispatched_at IS NULL) and orders by
-- global_seq. Without this it is a full SCAN plus a temp B-tree sort, and because
-- acknowledge() marks rows dispatched rather than deleting them, that scan grows with every
-- event ever emitted while the pending set stays near zero — cost tracking total history
-- instead of outstanding work.
--
-- The WHERE clause is what keeps it cheap: a PARTIAL index covers only undispatched rows, so
-- it stays small permanently regardless of retention. A full index on the same columns would
-- fix the sort but grow without bound alongside the table.
CREATE INDEX IF NOT EXISTS outbox_pending
  ON outbox (tenant_id, global_seq)
  WHERE dispatched_at IS NULL;
CREATE TABLE IF NOT EXISTS idempotency (
  idempotency_key TEXT PRIMARY KEY,
  fingerprint     TEXT NOT NULL,
  event_id        TEXT NOT NULL
);
`;

export type Row = Record<string, unknown>;

/** Reject non-string SQLite column values rather than silently coercing corrupt persisted data. */
export function str(value: unknown): string {
  if (typeof value === "string") return value;
  throw new TypeError(`expected string, got ${typeof value}`);
}

/** Accept SQLite numeric values, including bigint, and reject other column types. */
export function num(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new TypeError(`expected number, got ${typeof value}`);
}

/** Preserve SQL NULL while applying the strict string check to present values. */
export function strOrNull(value: unknown): string | null {
  return value == null ? null : str(value);
}

/** Preserve SQL NULL while applying the numeric column check to present values. */
export function numOrNull(value: unknown): number | null {
  return value == null ? null : num(value);
}

/** Rehydrate JSON columns and optional feed/trace references into the committed-event contract. */
export function rowToEvent(row: Row): CommittedDomainEvent {
  const projectId = strOrNull(row["project_id"]);
  const projectPosition = numOrNull(row["project_position"]);
  const runId = strOrNull(row["run_id"]);
  const runPosition = numOrNull(row["run_position"]);
  const causationId = strOrNull(row["causation_id"]);
  const traceId = strOrNull(row["trace_id"]);
  return {
    id: str(row["id"]),
    schema: str(row["schema"]),
    tenantId: str(row["tenant_id"]),
    aggregate: {
      type: str(row["aggregate_type"]),
      id: str(row["aggregate_id"]),
      sequence: num(row["aggregate_sequence"]),
    },
    ...(projectId != null && projectPosition != null
      ? { projectFeed: { projectId, position: String(projectPosition) } }
      : {}),
    ...(runId != null && runPosition != null
      ? { runFeed: { runId, position: String(runPosition) } }
      : {}),
    occurredAt: str(row["occurred_at"]),
    recordedAt: str(row["recorded_at"]),
    actor: JSON.parse(str(row["actor"])) as ActorRef,
    correlationId: str(row["correlation_id"]),
    ...(causationId != null ? { causationId } : {}),
    ...(traceId != null ? { traceId } : {}),
    classification: JSON.parse(str(row["classification"])) as readonly string[],
    payload: JSON.parse(str(row["payload"])) as JsonObject,
  };
}

/** True for a transient SQLite lock/busy error that a retry can clear. */
export function isTransientLockError(error: unknown): boolean {
  const message = String((error as { message?: string } | undefined)?.message ?? error).toLowerCase();
  return message.includes("locked") || message.includes("busy");
}

// Block the current thread for `ms` without spinning — DatabaseSync is synchronous, so async
// delays are unavailable here. A private SharedArrayBuffer keeps this isolated.
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run a synchronous DB step, retrying on a transient lock/busy with bounded backoff. */
export function runWithBusyRetry<T>(step: () => T, maxWaitMs = 2_000): T {
  const startedAt = performance.now();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return step();
    } catch (error) {
      if (
        !isTransientLockError(error) ||
        performance.now() - startedAt + Math.min(100, 5 * attempt) > maxWaitMs
      ) throw error;
      sleepSync(Math.min(100, 5 * attempt)); // ~5ms → 100ms cap
    }
  }
}

/** Apply a schema (DDL + seed rows) inside one retried transaction. */
export function applySchemaWithRetry(db: DatabaseSync, schema: string): void {

  runWithBusyRetry(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(schema);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}

/**
 * Open a Mode-A database with pragmas + schema, hardened against concurrent-construction
 * locks. busy_timeout is set first, but the WAL-mode switch needs a brief exclusive lock that
 * busy_timeout does not always cover under many simultaneous constructions — so the whole
 * pragma+schema init is retried on a transient lock, and the schema runs in one transaction.
 */
export function openHardenedDatabase(dbPath: string, schema: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    // DatabaseSync blocks the Node event loop while SQLite waits. Keep the C-level
    // wait short; runWithBusyRetry owns the one bounded contention budget.
    db.exec("PRAGMA busy_timeout = 250");
    runWithBusyRetry(() => {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA foreign_keys = ON");
    });
    applySchemaWithRetry(db, schema);
    return db;
  } catch (error) {
    // A failed constructor has no owner to close it. Do not retain its locks
    // while other processes retry initialization of the same database.
    db.close();
    throw error;
  }
}

/** Open a Mode-A database with the pragmas and full event-store schema in place. */
export function openEventDatabase(dbPath: string): DatabaseSync {
  return openHardenedDatabase(dbPath, EVENT_STORE_SCHEMA);
}

/**
 * Checkpoint without waiting for other connections, then close. SQLite removes the
 * WAL/SHM on the final connection's close; TRUNCATE on every intermediate close
 * unnecessarily competes with active writers and concurrent store constructors.
 * Idempotent: a second close (or a close of an already-closed handle) is a no-op, never a throw.
 */
export function closeDatabase(db: DatabaseSync): void {
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  } catch {
    // best effort — a checkpoint failure (incl. already-closed) must not mask close()
  }
  try {
    db.close();
  } catch {
    // already closed — closing twice is harmless
  }
}

/**
 * Every statement the append core runs, compiled once per database handle.
 *
 * A successful append executes thirteen statements. Compiling them on each call made
 * sqlite3_prepare_v2 roughly four fifths of the cost of the hottest write path in the
 * system, and DatabaseSync blocks the event loop while it works, so that cost was also
 * added latency for the SSE feed and every attention surface behind it (UI-103).
 * The statements are pure SQL text with no request state, so one set per handle is
 * safe; the WeakMap keys on the handle so a closed database is still collectable.
 */
interface AppendStatements {
  readonly readReceipt: StatementSync;
  readonly readEvent: StatementSync;
  readonly readAggregateCounter: StatementSync;
  readonly readGlobalCounter: StatementSync;
  readonly readProjectCounter: StatementSync;
  readonly writeProjectCounter: StatementSync;
  readonly readRunCounter: StatementSync;
  readonly writeRunCounter: StatementSync;
  readonly insertEvent: StatementSync;
  readonly insertOutbox: StatementSync;
  readonly writeAggregateCounter: StatementSync;
  readonly writeGlobalCounter: StatementSync;
  readonly insertIdempotency: StatementSync;
}

const APPEND_STATEMENTS = new WeakMap<DatabaseSync, AppendStatements>();

/** Prepare the append SQL once per live database handle; no request state is cached. */
function appendStatements(db: DatabaseSync): AppendStatements {
  const cached = APPEND_STATEMENTS.get(db);
  if (cached !== undefined) return cached;
  const prepared: AppendStatements = {
    readReceipt: db.prepare(
      "SELECT fingerprint, event_id FROM idempotency WHERE idempotency_key = ?",
    ),
    readEvent: db.prepare("SELECT * FROM domain_events WHERE id = ?"),
    readAggregateCounter: db.prepare(
      `SELECT next_sequence FROM aggregate_counters
       WHERE aggregate_type = ? AND aggregate_id = ?`,
    ),
    readGlobalCounter: db.prepare(
      "SELECT next_seq FROM global_counter WHERE only_one = 1",
    ),
    readProjectCounter: db.prepare(
      "SELECT next_position FROM project_feed_counters WHERE project_id = ?",
    ),
    writeProjectCounter: db.prepare(
      `INSERT INTO project_feed_counters (project_id, next_position) VALUES (?, ?)
       ON CONFLICT(project_id) DO UPDATE SET next_position = excluded.next_position`,
    ),
    readRunCounter: db.prepare(
      "SELECT next_position FROM run_feed_counters WHERE run_id = ?",
    ),
    writeRunCounter: db.prepare(
      `INSERT INTO run_feed_counters (run_id, next_position) VALUES (?, ?)
       ON CONFLICT(run_id) DO UPDATE SET next_position = excluded.next_position`,
    ),
    insertEvent: db.prepare(
      `INSERT INTO domain_events
         (id, global_seq, tenant_id, aggregate_type, aggregate_id, aggregate_sequence,
          project_id, project_position, run_id, run_position, schema, occurred_at,
          recorded_at, actor, correlation_id, causation_id, trace_id, classification, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertOutbox: db.prepare(
      "INSERT INTO outbox (event_id, global_seq, tenant_id, created_at) VALUES (?, ?, ?, ?)",
    ),
    writeAggregateCounter: db.prepare(
      `INSERT INTO aggregate_counters (aggregate_type, aggregate_id, next_sequence)
       VALUES (?, ?, ?)
       ON CONFLICT(aggregate_type, aggregate_id) DO UPDATE SET next_sequence = excluded.next_sequence`,
    ),
    writeGlobalCounter: db.prepare(
      "UPDATE global_counter SET next_seq = ? WHERE only_one = 1",
    ),
    insertIdempotency: db.prepare(
      "INSERT INTO idempotency (idempotency_key, fingerprint, event_id) VALUES (?, ?, ?)",
    ),
  };
  APPEND_STATEMENTS.set(db, prepared);
  return prepared;
}

/** Allocate the next project-feed position inside the caller-owned write transaction. */
function allocateProject(
  statements: AppendStatements,
  projectId: string,
): number {
  const row = statements.readProjectCounter.get(projectId) as Row | undefined;
  const position = row ? num(row["next_position"]) : 1;
  statements.writeProjectCounter.run(projectId, position + 1);
  return position;
}

/** Allocate the next run-feed position inside the caller-owned write transaction. */
function allocateRun(statements: AppendStatements, runId: string): number {
  const row = statements.readRunCounter.get(runId) as Row | undefined;
  const position = row ? num(row["next_position"]) : 1;
  statements.writeRunCounter.run(runId, position + 1);
  return position;
}

/**
 * The append core. Assumes the caller has already opened a write transaction. Performs no
 * begin/commit/rollback of its own. On a version or idempotency conflict it writes nothing,
 * so the caller may safely roll back or commit.
 */
export function appendWithinTransaction<TPayload extends object>(
  db: DatabaseSync,
  request: AppendDomainEventRequest<TPayload>,
  clock: ClockPort,
): AppendDomainEventResult {
  const { event } = request;
  const statements = appendStatements(db);

  const receipt = statements.readReceipt.get(request.idempotencyKey) as
    | Row
    | undefined;
  if (receipt) {
    if (str(receipt["fingerprint"]) !== request.idempotencyFingerprint) {
      return { status: "idempotencyConflict", idempotencyKey: request.idempotencyKey };
    }
    const stored = statements.readEvent.get(str(receipt["event_id"])) as Row;
    return { status: "deduplicated", event: rowToEvent(stored) };
  }

  const aggRow = statements.readAggregateCounter
    .get(event.aggregateType, event.aggregateId) as Row | undefined;
  const nextSequence = aggRow ? num(aggRow["next_sequence"]) : 1;
  const currentVersion = nextSequence - 1;
  if (request.expectedVersion !== currentVersion) {
    return { status: "versionConflict", expectedVersion: request.expectedVersion, actualVersion: currentVersion };
  }

  const globalSeq = num((statements.readGlobalCounter.get() as Row)["next_seq"]);
  const projectPosition = event.projectId != null
    ? allocateProject(statements, event.projectId)
    : null;
  const runPosition = event.runId != null
    ? allocateRun(statements, event.runId)
    : null;
  const recordedAt = clock.now();

  // The row is built once and then both written and returned, so the committed row and
  // the caller's copy cannot drift: they are the same values and the same JSON text,
  // mapped by the same rowToEvent. That is what lets the append skip re-selecting the
  // row it just inserted — a read-back whose every column is already in hand here.
  const stored = {
    id: event.id,
    global_seq: globalSeq,
    tenant_id: event.tenantId,
    aggregate_type: event.aggregateType,
    aggregate_id: event.aggregateId,
    aggregate_sequence: nextSequence,
    project_id: event.projectId ?? null,
    project_position: projectPosition,
    run_id: event.runId ?? null,
    run_position: runPosition,
    schema: event.schema,
    occurred_at: event.occurredAt,
    recorded_at: recordedAt,
    actor: JSON.stringify(event.actor),
    correlation_id: event.correlationId,
    causation_id: event.causationId ?? null,
    trace_id: event.traceId ?? null,
    classification: JSON.stringify(event.classification),
    payload: JSON.stringify(event.payload),
  } satisfies Row;
  statements.insertEvent.run(
    stored.id,
    stored.global_seq,
    stored.tenant_id,
    stored.aggregate_type,
    stored.aggregate_id,
    stored.aggregate_sequence,
    stored.project_id,
    stored.project_position,
    stored.run_id,
    stored.run_position,
    stored.schema,
    stored.occurred_at,
    stored.recorded_at,
    stored.actor,
    stored.correlation_id,
    stored.causation_id,
    stored.trace_id,
    stored.classification,
    stored.payload,
  );
  statements.insertOutbox.run(
    event.id,
    globalSeq,
    event.tenantId,
    recordedAt,
  );
  statements.writeAggregateCounter.run(
    event.aggregateType,
    event.aggregateId,
    nextSequence + 1,
  );
  statements.writeGlobalCounter.run(globalSeq + 1);
  statements.insertIdempotency.run(
    request.idempotencyKey,
    request.idempotencyFingerprint,
    event.id,
  );

  return { status: "appended", event: rowToEvent(stored) };
}
