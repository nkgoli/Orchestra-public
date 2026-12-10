// ADR-353: read one project's committed history with its receipts as of a fixed point, and restore
// such a history in one transaction. A restored history keeps every aggregate sequence, project and
// run position and receipt; its outbox rows are written dispatched, so nothing that already happened
// runs again. These functions assume the caller owns the database handle and, for the import, the
// write transaction.

import type { DatabaseSync, StatementSync } from "node:sqlite";
import type {
  AggregateHistoryResult,
  AppendDomainEventResult,
  ArchivedDomainEvent,
  ClockPort,
  ImportProjectHistoryRequest,
  ImportProjectHistoryResult,
  ProjectHistoryPage,
  ReadAggregateHistoryRequest,
  ReadProjectHistoryRequest,
} from "../../ports/index.js";
import { appendWithinTransaction, num, rowToEvent, runWithBusyRetry, str, strOrNull, type Row } from "./append.js";

const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;
const MAX_AGGREGATES = 1_000;
const MAX_PREFIXES = 16;
const MAX_RECEIPT_KEY = 1_024;

interface HistoryStatements {
  readonly head: StatementSync;
  readonly projectAggregates: StatementSync;
  readonly foreignAggregateEvent: StatementSync;
  readonly projectRuns: StatementSync;
  readonly foreignRunEvent: StatementSync;
  readonly page: StatementSync;
  readonly aggregateEvents: StatementSync;
  readonly prefixAggregates: StatementSync;
  readonly projectPresent: StatementSync;
  readonly eventPresent: StatementSync;
  readonly aggregatePresent: StatementSync;
  readonly receiptPresent: StatementSync;
  readonly runPresent: StatementSync;
  readonly insertEvent: StatementSync;
  readonly insertOutbox: StatementSync;
  readonly insertReceipt: StatementSync;
  readonly writeAggregateCounter: StatementSync;
  readonly writeProjectCounter: StatementSync;
  readonly writeRunCounter: StatementSync;
  readonly readGlobalCounter: StatementSync;
  readonly writeGlobalCounter: StatementSync;
}

const STATEMENTS = new WeakMap<DatabaseSync, HistoryStatements>();

/** Prepare once per handle; the receipt index makes receipts readable by event for an export. */
function statements(db: DatabaseSync): HistoryStatements {
  const cached = STATEMENTS.get(db);
  if (cached !== undefined) return cached;
  runWithBusyRetry(() => db.exec("CREATE INDEX IF NOT EXISTS idempotency_event ON idempotency (event_id)"));
  const owned = `(d.project_id = $project OR (d.project_id IS NULL AND EXISTS (
      SELECT 1 FROM domain_events f
      WHERE f.tenant_id = d.tenant_id AND f.project_id = $project
        AND f.aggregate_type = d.aggregate_type AND f.aggregate_id = d.aggregate_id AND f.global_seq <= $asOf)))`;
  const prepared: HistoryStatements = {
    head: db.prepare("SELECT next_seq FROM global_counter WHERE only_one = 1"),
    projectAggregates: db.prepare(
      `SELECT DISTINCT aggregate_type, aggregate_id FROM domain_events
       WHERE tenant_id = ? AND project_id = ? AND global_seq <= ?`,
    ),
    foreignAggregateEvent: db.prepare(
      `SELECT 1 FROM domain_events
       WHERE aggregate_type = ? AND aggregate_id = ? AND global_seq <= ?
         AND (tenant_id <> ? OR (project_id IS NOT NULL AND project_id <> ?))
       LIMIT 1`,
    ),
    projectRuns: db.prepare(
      `SELECT DISTINCT run_id FROM domain_events
       WHERE tenant_id = ? AND project_id = ? AND run_id IS NOT NULL AND global_seq <= ?`,
    ),
    foreignRunEvent: db.prepare(
      `SELECT 1 FROM domain_events
       WHERE run_id = ? AND global_seq <= ? AND (tenant_id <> ? OR project_id IS NULL OR project_id <> ?)
       LIMIT 1`,
    ),
    page: db.prepare(
      `SELECT d.*, i.idempotency_key AS receipt_key, i.fingerprint AS receipt_fingerprint
       FROM (
         SELECT d.* FROM domain_events d
         WHERE d.tenant_id = $tenant AND d.global_seq > $after AND d.global_seq <= $asOf AND ${owned}
         ORDER BY d.global_seq LIMIT $limit
       ) AS d
       LEFT JOIN idempotency i ON i.event_id = d.id
       ORDER BY d.global_seq, i.idempotency_key`,
    ),
    aggregateEvents: db.prepare(
      `SELECT d.*, i.idempotency_key AS receipt_key, i.fingerprint AS receipt_fingerprint
       FROM domain_events d
       LEFT JOIN idempotency i ON i.event_id = d.id
       WHERE d.aggregate_type = ? AND d.aggregate_id = ? AND d.global_seq <= ?
       ORDER BY d.global_seq, i.idempotency_key`,
    ),
    prefixAggregates: db.prepare(
      `SELECT DISTINCT aggregate_id FROM domain_events
       WHERE aggregate_type = ? AND substr(aggregate_id, 1, length(?)) = ? AND global_seq <= ?`,
    ),
    projectPresent: db.prepare(
      `SELECT 1 FROM project_feed_counters WHERE project_id = ?
       UNION ALL SELECT 1 FROM domain_events WHERE project_id = ? LIMIT 1`,
    ),
    eventPresent: db.prepare("SELECT 1 FROM domain_events WHERE id = ?"),
    aggregatePresent: db.prepare(
      `SELECT 1 FROM aggregate_counters WHERE aggregate_type = ? AND aggregate_id = ?
       UNION ALL SELECT 1 FROM domain_events WHERE aggregate_type = ? AND aggregate_id = ? LIMIT 1`,
    ),
    receiptPresent: db.prepare("SELECT 1 FROM idempotency WHERE idempotency_key = ?"),
    runPresent: db.prepare(
      `SELECT 1 FROM run_feed_counters WHERE run_id = ?
       UNION ALL SELECT 1 FROM domain_events WHERE run_id = ? LIMIT 1`,
    ),
    insertEvent: db.prepare(
      `INSERT INTO domain_events
         (id, global_seq, tenant_id, aggregate_type, aggregate_id, aggregate_sequence,
          project_id, project_position, run_id, run_position, schema, occurred_at,
          recorded_at, actor, correlation_id, causation_id, trace_id, classification, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insertOutbox: db.prepare(
      `INSERT INTO outbox (event_id, global_seq, tenant_id, created_at, dispatched_at, consumer_id)
       VALUES (?, ?, ?, ?, ?, 'project-archive-import')`,
    ),
    insertReceipt: db.prepare("INSERT INTO idempotency (idempotency_key, fingerprint, event_id) VALUES (?, ?, ?)"),
    writeAggregateCounter: db.prepare(
      "INSERT INTO aggregate_counters (aggregate_type, aggregate_id, next_sequence) VALUES (?, ?, ?)",
    ),
    writeProjectCounter: db.prepare("INSERT INTO project_feed_counters (project_id, next_position) VALUES (?, ?)"),
    writeRunCounter: db.prepare("INSERT INTO run_feed_counters (run_id, next_position) VALUES (?, ?)"),
    readGlobalCounter: db.prepare("SELECT next_seq FROM global_counter WHERE only_one = 1"),
    writeGlobalCounter: db.prepare("UPDATE global_counter SET next_seq = ? WHERE only_one = 1"),
  };
  STATEMENTS.set(db, prepared);
  return prepared;
}

/** Group joined rows into events with their receipts, keeping commit order. */
function archivedEvents(rows: readonly Row[]): { readonly events: ArchivedDomainEvent[]; readonly last?: number } {
  const events: ArchivedDomainEvent[] = [];
  let currentId: string | undefined;
  let last: number | undefined;
  for (const row of rows) {
    const id = str(row["id"]);
    if (id !== currentId) {
      currentId = id;
      last = num(row["global_seq"]);
      events.push({ event: rowToEvent(row), receipts: [] });
    }
    const key = strOrNull(row["receipt_key"]);
    if (key !== null) {
      (events.at(-1)!.receipts as { idempotencyKey: string; idempotencyFingerprint: string }[])
        .push({ idempotencyKey: key, idempotencyFingerprint: str(row["receipt_fingerprint"]) });
    }
  }
  return { events, ...(last === undefined ? {} : { last }) };
}

/** Page one project's history; the first page fixes the snapshot and checks that the project owns its aggregates and runs. */
export function readProjectHistoryPage(db: DatabaseSync, request: ReadProjectHistoryRequest): ProjectHistoryPage {
  if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 10_000 ||
      (request.asOf !== undefined && !DECIMAL.test(request.asOf)) ||
      (request.after !== undefined && !DECIMAL.test(request.after))) {
    throw new TypeError("invalid project history request");
  }
  const prepared = statements(db);
  let asOf: number;
  if (request.asOf === undefined) {
    asOf = num((prepared.head.get() as Row)["next_seq"]) - 1;
    for (const row of prepared.projectAggregates.all(request.tenantId, request.projectId, asOf) as Row[]) {
      if (prepared.foreignAggregateEvent.get(str(row["aggregate_type"]), str(row["aggregate_id"]), asOf,
        request.tenantId, request.projectId) !== undefined) return { status: "shared", reason: "aggregate" };
    }
    for (const row of prepared.projectRuns.all(request.tenantId, request.projectId, asOf) as Row[]) {
      if (prepared.foreignRunEvent.get(str(row["run_id"]), asOf, request.tenantId, request.projectId) !== undefined) {
        return { status: "shared", reason: "run" };
      }
    }
  } else {
    asOf = Number(request.asOf);
  }
  const rows = prepared.page.all({
    $tenant: request.tenantId, $project: request.projectId, $after: Number(request.after ?? "0"), $asOf: asOf, $limit: request.limit,
  }) as Row[];
  const { events, last } = archivedEvents(rows);
  return { status: "page", asOf: String(asOf), events, ...(last === undefined ? {} : { nextAfter: String(last) }) };
}

/** Read the named aggregates as of the snapshot, refusing one that holds another project's or tenant's events. */
export function readAggregateHistory(db: DatabaseSync, request: ReadAggregateHistoryRequest): AggregateHistoryResult {
  const prefixes = request.prefixes ?? [];
  if (!DECIMAL.test(request.asOf) || request.aggregates.length > MAX_AGGREGATES || prefixes.length > MAX_PREFIXES ||
      prefixes.some(({ prefix }: { readonly prefix: string }) => prefix.trim().length === 0)) {
    throw new TypeError("invalid aggregate history request");
  }
  const prepared = statements(db);
  const asOf = Number(request.asOf);
  const wanted = new Map<string, { readonly aggregateType: string; readonly aggregateId: string }>();
  for (const aggregate of request.aggregates) wanted.set(JSON.stringify([aggregate.aggregateType, aggregate.aggregateId]), aggregate);
  for (const { aggregateType, prefix } of prefixes) {
    for (const row of prepared.prefixAggregates.all(aggregateType, prefix, prefix, asOf) as Row[]) {
      const aggregateId = str(row["aggregate_id"]);
      wanted.set(JSON.stringify([aggregateType, aggregateId]), { aggregateType, aggregateId });
    }
  }
  const rows: Row[] = [];
  for (const { aggregateType, aggregateId } of wanted.values()) {
    if (prepared.foreignAggregateEvent.get(aggregateType, aggregateId, asOf, request.tenantId, request.projectId) !== undefined) {
      return { status: "shared", reason: "aggregate" };
    }
    rows.push(...prepared.aggregateEvents.all(aggregateType, aggregateId, asOf) as Row[]);
  }
  rows.sort((left, right) => num(left["global_seq"]) - num(right["global_seq"]) ||
    String(left["receipt_key"] ?? "").localeCompare(String(right["receipt_key"] ?? ""), "en"));
  return { status: "events", events: archivedEvents(rows).events };
}

/** Check the history's own invariants before touching the store. */
export function invalidProjectHistory(request: ImportProjectHistoryRequest):
  Extract<ImportProjectHistoryResult, { readonly status: "invalid" }> | undefined {
  const sequences = new Map<string, number>();
  const runs = new Map<string, number>();
  const ids = new Set<string>();
  const keys = new Set<string>();
  let position = 0;
  for (const { event, receipts } of request.events) {
    if (event.tenantId !== request.tenantId) return { status: "invalid", reason: "tenant" };
    if (ids.has(event.id) || event.id.length === 0) return { status: "invalid", reason: "sequence" };
    ids.add(event.id);
    const aggregate = JSON.stringify([event.aggregate.type, event.aggregate.id]);
    const expected = (sequences.get(aggregate) ?? 0) + 1;
    if (event.aggregate.sequence !== expected) return { status: "invalid", reason: "sequence" };
    sequences.set(aggregate, expected);
    if (event.projectFeed !== undefined) {
      if (event.projectFeed.projectId !== request.projectId) return { status: "invalid", reason: "project" };
      position += 1;
      if (event.projectFeed.position !== String(position)) return { status: "invalid", reason: "position" };
    }
    if (event.runFeed !== undefined) {
      const next = (runs.get(event.runFeed.runId) ?? 0) + 1;
      if (event.runFeed.position !== String(next)) return { status: "invalid", reason: "run" };
      runs.set(event.runFeed.runId, next);
    }
    for (const receipt of receipts) {
      if (typeof receipt.idempotencyKey !== "string" || receipt.idempotencyKey.length === 0 ||
          receipt.idempotencyKey.length > MAX_RECEIPT_KEY || typeof receipt.idempotencyFingerprint !== "string" ||
          keys.has(receipt.idempotencyKey)) return { status: "invalid", reason: "receipt" };
      keys.add(receipt.idempotencyKey);
    }
  }
  return undefined;
}

/** Restore the history and apply `then` inside the caller's write transaction; on any non-imported result the caller rolls back. */
export function importProjectHistoryWithinTransaction(
  db: DatabaseSync,
  request: ImportProjectHistoryRequest,
  clock: ClockPort,
): ImportProjectHistoryResult {
  const invalid = invalidProjectHistory(request);
  if (invalid !== undefined) return invalid;
  const prepared = statements(db);
  if (prepared.projectPresent.get(request.projectId, request.projectId) !== undefined) return { status: "present", reason: "project" };
  const heads = new Map<string, { readonly type: string; readonly id: string; next: number }>();
  const runHeads = new Map<string, number>();
  for (const { event, receipts } of request.events) {
    if (prepared.eventPresent.get(event.id) !== undefined) return { status: "present", reason: "event" };
    const key = JSON.stringify([event.aggregate.type, event.aggregate.id]);
    if (!heads.has(key)) {
      if (prepared.aggregatePresent.get(event.aggregate.type, event.aggregate.id, event.aggregate.type, event.aggregate.id) !== undefined) {
        return { status: "present", reason: "aggregate" };
      }
      heads.set(key, { type: event.aggregate.type, id: event.aggregate.id, next: 1 });
    }
    heads.get(key)!.next = event.aggregate.sequence + 1;
    if (event.runFeed !== undefined) {
      if (!runHeads.has(event.runFeed.runId) && prepared.runPresent.get(event.runFeed.runId, event.runFeed.runId) !== undefined) {
        return { status: "present", reason: "run" };
      }
      runHeads.set(event.runFeed.runId, Number(event.runFeed.position) + 1);
    }
    for (const receipt of receipts) {
      if (prepared.receiptPresent.get(receipt.idempotencyKey) !== undefined) return { status: "present", reason: "receipt" };
    }
  }
  const restoredAt = clock.now();
  let globalSeq = num((prepared.readGlobalCounter.get() as Row)["next_seq"]);
  let projectPositions = 0;
  for (const { event, receipts } of request.events) {
    prepared.insertEvent.run(
      event.id, globalSeq, event.tenantId, event.aggregate.type, event.aggregate.id, event.aggregate.sequence,
      event.projectFeed?.projectId ?? null, event.projectFeed === undefined ? null : Number(event.projectFeed.position),
      event.runFeed?.runId ?? null, event.runFeed === undefined ? null : Number(event.runFeed.position),
      event.schema, event.occurredAt, event.recordedAt, JSON.stringify(event.actor), event.correlationId,
      event.causationId ?? null, event.traceId ?? null, JSON.stringify(event.classification), JSON.stringify(event.payload),
    );
    prepared.insertOutbox.run(event.id, globalSeq, event.tenantId, restoredAt, restoredAt);
    for (const receipt of receipts) prepared.insertReceipt.run(receipt.idempotencyKey, receipt.idempotencyFingerprint, event.id);
    if (event.projectFeed !== undefined) projectPositions += 1;
    globalSeq += 1;
  }
  prepared.writeGlobalCounter.run(globalSeq);
  for (const { type, id, next } of heads.values()) prepared.writeAggregateCounter.run(type, id, next);
  if (projectPositions > 0) prepared.writeProjectCounter.run(request.projectId, projectPositions + 1);
  for (const [runId, next] of runHeads) prepared.writeRunCounter.run(runId, next);
  const appended = [];
  for (const [index, then] of request.then.entries()) {
    const result: AppendDomainEventResult = appendWithinTransaction(db, then, clock);
    if (result.status === "appended") {
      appended.push(result.event);
      continue;
    }
    return { status: "appendConflict", index, result: result.status === "deduplicated"
      ? { status: "idempotencyConflict", idempotencyKey: then.idempotencyKey } : result };
  }
  return { status: "imported", events: request.events.length, appended };
}
