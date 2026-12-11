// P1-14 — SQLite (Mode A) implementation of the authoritative event-store and outbox
// ports (ADR-001/002/008). Productionizes the P0-15 seed: one BEGIN IMMEDIATE transaction
// appends {event, outbox, feed positions, idempotency receipt} atomically and hands out
// gap-free per-aggregate / per-project / per-run positions under concurrent writers
// (baseline 14.6, 7.5, NFR-REL-001). There is deliberately no event-only append (ADR-001).
//
// The append core lives in ./append.ts so the scheduler store can compose it with a fence
// check in one transaction (P1-15). This class owns transaction management, the typed reads,
// and the lease-based outbox.

import type { DatabaseSync, StatementSync } from "node:sqlite";
import type {
  AcknowledgeOutboxRequest,
  AcknowledgeOutboxResult,
  AggregateHistoryResult,
  AggregateVersionPrecondition,
  AppendDomainEventRequest,
  AppendDomainEventResult,
  ClaimOutboxRequest,
  ClaimedOutboxEvent,
  ClockPort,
  EventPage,
  EventStorePort,
  IdGeneratorPort,
  ImportProjectHistoryRequest,
  ImportProjectHistoryResult,
  LoadAggregateRequest,
  OutboxPort,
  ProjectHistoryPage,
  ReadAggregateHistoryRequest,
  ReadIdempotencyReceiptRequest,
  ReadIdempotencyReceiptResult,
  ReadProjectFeedRequest,
  ReadProjectFeedTailRequest,
  ReadProjectHistoryRequest,
  ReadRunFeedRequest,
} from "../../ports/index.js";
import type { CommittedDomainEvent } from "../../domain/index.js";
import {
  appendWithinTransaction,
  closeDatabase,
  num,
  openEventDatabase,
  rowToEvent,
  runWithBusyRetry,
  str,
  strOrNull,
  type Row,
} from "./append.js";
import { importProjectHistoryWithinTransaction, readAggregateHistory, readProjectHistoryPage } from "./project-history.js";

const systemClock: ClockPort = { now: () => new Date().toISOString() };
const uuidGenerator: IdGeneratorPort = { nextId: () => globalThis.crypto.randomUUID() };

/** Database location and deterministic test seams; production defaults supply time and claim IDs. */
export interface SqliteEventStoreOptions {
  readonly dbPath: string;
  readonly clock?: ClockPort;
  readonly idGenerator?: IdGeneratorPort;
  /** Test seam: throw here to prove the whole append transaction rolls back. */
  readonly beforeCommit?: () => void;
}

/** Own SQLite transactions for event appends, scoped reads and expiring outbox delivery claims. */
export class SqliteEventStore implements EventStorePort, OutboxPort {
  readonly #db: DatabaseSync;
  readonly #clock: ClockPort;
  readonly #idGenerator: IdGeneratorPort;
  readonly #beforeCommit: (() => void) | undefined;
  readonly #readReceipt: StatementSync;
  readonly #readAggregateVersion: StatementSync;
  readonly #loadAggregate: StatementSync;
  readonly #loadAggregateTail: StatementSync;
  readonly #readProjectFeed: StatementSync;
  readonly #readProjectFeedTail: StatementSync;
  readonly #readProjectHead: StatementSync;
  readonly #readProjectFeedOfType: StatementSync;
  readonly #readLatestProjectFeedOfType: StatementSync;
  readonly #readProjectFeedWithoutType: StatementSync;
  readonly #readProjectFeedTailOfType: StatementSync;
  readonly #readProjectFeedTailWithoutType: StatementSync;
  readonly #readRunFeed: StatementSync;
  readonly #selectOutboxClaims: StatementSync;
  readonly #updateOutboxClaim: StatementSync;
  readonly #selectOutboxAcknowledgement: StatementSync;
  readonly #updateOutboxAcknowledgement: StatementSync;

  /** Open the durable store and prepare indexed reads and tenant-scoped outbox updates once. */
  constructor(options: SqliteEventStoreOptions) {
    this.#db = openEventDatabase(options.dbPath);
    this.#clock = options.clock ?? systemClock;
    this.#idGenerator = options.idGenerator ?? uuidGenerator;
    this.#beforeCommit = options.beforeCommit;
    this.#readReceipt = this.#db.prepare(
      `SELECT i.fingerprint AS receipt_fingerprint, d.*
       FROM idempotency AS i
       JOIN domain_events AS d ON d.id = i.event_id
       WHERE i.idempotency_key = ?`,
    );
    this.#readAggregateVersion = this.#db.prepare(
      `SELECT aggregate_sequence FROM domain_events
       WHERE tenant_id = ? AND aggregate_type = ? AND aggregate_id = ?
       ORDER BY aggregate_sequence DESC LIMIT 1`,
    );
    this.#loadAggregate = this.#db.prepare(
      `SELECT * FROM domain_events
       WHERE tenant_id = ? AND aggregate_type = ? AND aggregate_id = ? AND aggregate_sequence > ?
       ORDER BY aggregate_sequence`,
    );
    this.#loadAggregateTail = this.#db.prepare(
      `SELECT * FROM (
         SELECT * FROM domain_events
         WHERE tenant_id = ? AND aggregate_type = ? AND aggregate_id = ? AND aggregate_sequence > ?
         ORDER BY aggregate_sequence DESC LIMIT ?
       ) ORDER BY aggregate_sequence`,
    );
    this.#readProjectFeed = this.#db.prepare(
      `SELECT * FROM domain_events
       WHERE tenant_id = ? AND project_id = ? AND project_position > ?
       ORDER BY project_position LIMIT ?`,
    );
    // Mirrors #loadAggregateTail: seek the newest rows on the
    // (project_id, project_position) index, then re-sort the small page ascending.
    this.#readProjectFeedTail = this.#db.prepare(
      `SELECT * FROM (
         SELECT * FROM domain_events
         WHERE tenant_id = ? AND project_id = ? AND project_position < ?
         ORDER BY project_position DESC LIMIT ?
       ) ORDER BY project_position`,
    );
    this.#readProjectHead = this.#db.prepare(
      `SELECT project_position FROM domain_events
       WHERE tenant_id = ? AND project_id = ? ORDER BY project_position DESC LIMIT 1`,
    );
    this.#readProjectFeedOfType = this.#db.prepare(
      `SELECT * FROM domain_events
       WHERE tenant_id = ? AND project_id = ? AND project_position > ? AND project_position <= ? AND aggregate_type = ?
       ORDER BY project_position LIMIT ?`,
    );
    this.#readLatestProjectFeedOfType = this.#db.prepare(
      `SELECT d.* FROM domain_events AS d JOIN (
         SELECT aggregate_id, MAX(aggregate_sequence) AS sequence FROM domain_events
         WHERE tenant_id = ? AND project_id = ? AND aggregate_type = ? AND project_position > ? AND project_position <= ? GROUP BY aggregate_id
       ) AS heads ON d.aggregate_type = ? AND d.aggregate_id = heads.aggregate_id AND d.aggregate_sequence = heads.sequence
       WHERE d.tenant_id = ? AND d.project_id = ? AND d.project_position > ?
       ORDER BY d.project_position LIMIT ?`,
    );
    this.#readProjectFeedWithoutType = this.#db.prepare(
      `SELECT * FROM domain_events
       WHERE tenant_id = ? AND project_id = ? AND project_position > ? AND project_position <= ? AND aggregate_type <> ?
       ORDER BY project_position LIMIT ?`,
    );
    this.#readProjectFeedTailOfType = this.#db.prepare(
      `SELECT * FROM (
         SELECT * FROM domain_events
         WHERE tenant_id = ? AND project_id = ? AND project_position < ? AND aggregate_type = ?
         ORDER BY project_position DESC LIMIT ?
       ) ORDER BY project_position`,
    );
    this.#readProjectFeedTailWithoutType = this.#db.prepare(
      `SELECT * FROM (
         SELECT * FROM domain_events
         WHERE tenant_id = ? AND project_id = ? AND project_position < ? AND aggregate_type <> ?
         ORDER BY project_position DESC LIMIT ?
       ) ORDER BY project_position`,
    );
    this.#readRunFeed = this.#db.prepare(
      `SELECT * FROM domain_events
       WHERE tenant_id = ? AND run_id = ? AND run_position > ?
       ORDER BY run_position LIMIT ?`,
    );
    this.#selectOutboxClaims = this.#db.prepare(
      `SELECT d.*, o.delivery_attempt AS outbox_delivery_attempt
         FROM outbox o
         JOIN domain_events d ON d.id = o.event_id
        WHERE o.tenant_id = ? AND o.dispatched_at IS NULL
          AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= ?)
        ORDER BY o.global_seq LIMIT ?`,
    );
    // Both outbox writes below carry tenant_id even though the row is already reached by
    // its primary key, and even while Mode A has a single constant tenant: SECURITY.md
    // requires the tenancy column in every query from day one, so a later multi-tenant
    // Mode B cannot turn a mis-scoped event_id into a cross-tenant write (Plan §1
    // principle 4, NFR-SEC-001).
    this.#updateOutboxClaim = this.#db.prepare(
      `UPDATE outbox SET claim_id = ?, consumer_id = ?, lease_expires_at = ?, delivery_attempt = ?
       WHERE tenant_id = ? AND event_id = ?`,
    );
    this.#selectOutboxAcknowledgement = this.#db.prepare(
      "SELECT dispatched_at, claim_id, consumer_id FROM outbox WHERE tenant_id = ? AND event_id = ?",
    );
    this.#updateOutboxAcknowledgement = this.#db.prepare(
      "UPDATE outbox SET dispatched_at = ? WHERE tenant_id = ? AND event_id = ?",
    );
  }

  /** Attempt a nonblocking WAL checkpoint and release the database handle. */
  close(): void {
    closeDatabase(this.#db);
  }

  /** Commit the event, receipt, counters and outbox row together; roll back all writes on failure. */
  async append(request: AppendDomainEventRequest): Promise<AppendDomainEventResult> {
    const db = this.#db;

    runWithBusyRetry(() => db.exec("BEGIN IMMEDIATE"));
    try {
      const result = appendWithinTransaction(db, request, this.#clock);
      if (this.#beforeCommit) this.#beforeCommit();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Fence the append against all supplied aggregate heads and recheck execution authority before commit. */
  async appendWithPreconditions(
    request: AppendDomainEventRequest,
    preconditions: readonly AggregateVersionPrecondition[],
    assertCurrent: () => void,
  ): Promise<AppendDomainEventResult | { readonly status: "preconditionConflict" }> {
    const expectedHeads = validateAppendPreconditions(preconditions);
    const db = this.#db;

    runWithBusyRetry(() => db.exec("BEGIN IMMEDIATE"));
    try {
      assertCurrent();
      for (const precondition of expectedHeads) {
        const row = this.#readAggregateVersion.get(
          request.event.tenantId,
          precondition.aggregateType,
          precondition.aggregateId,
        ) as Row | undefined;
        if ((row === undefined ? 0 : num(row["aggregate_sequence"])) !== precondition.expectedVersion) {
          db.exec("ROLLBACK");
          return { status: "preconditionConflict" };
        }
      }
      const result = appendWithinTransaction(db, request, this.#clock);
      // Ordinary append remains unchanged; this capability never discloses a receipt
      // belonging to another tenant or aggregate, even if its fingerprint was supplied.
      const scopedResult: AppendDomainEventResult = result.status === "deduplicated" && (
        result.event.tenantId !== request.event.tenantId ||
        result.event.aggregate.type !== request.event.aggregateType ||
        result.event.aggregate.id !== request.event.aggregateId
      )
        ? { status: "idempotencyConflict", idempotencyKey: request.idempotencyKey }
        : result;
      if (this.#beforeCommit) this.#beforeCommit();
      assertCurrent();
      db.exec("COMMIT");
      return scopedResult;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Return a prior event only when fingerprint, tenant and aggregate all match the request. */
  async readIdempotencyReceipt(
    request: ReadIdempotencyReceiptRequest,
  ): Promise<ReadIdempotencyReceiptResult> {
    const row = this.#readReceipt.get(request.idempotencyKey) as Row | undefined;
    if (row === undefined) return { status: "absent" };
    if (
      str(row["receipt_fingerprint"]) !==
        request.idempotencyFingerprint ||
      str(row["tenant_id"]) !== request.tenantId ||
      str(row["aggregate_type"]) !== request.aggregateType ||
      str(row["aggregate_id"]) !== request.aggregateId
    ) {
      return {
        status: "idempotencyConflict",
        idempotencyKey: request.idempotencyKey,
      };
    }
    return { status: "deduplicated", event: rowToEvent(row) };
  }

  /** Read ordered events after a sequence; a limit selects the newest matching slice for bounded hydration. */
  async loadAggregate(request: LoadAggregateRequest): Promise<readonly CommittedDomainEvent[]> {
    validateAggregateLoadRequest(request);
    if (request.limit === undefined) {
      const rows = this.#loadAggregate
        .all(request.tenantId, request.aggregateType, request.aggregateId, request.afterSequence ?? 0) as Row[];
      return rows.map(rowToEvent);
    }
    // Tail truncation: the innermost query walks the same (aggregate_type, aggregate_id,
    // aggregate_sequence) unique index from the high end (an index seek, not a scan, so
    // this stays cheap regardless of how many prior events exist), then the outer query
    // restores ascending order over just that bounded slice.
    const rows = this.#loadAggregateTail
      .all(
        request.tenantId,
        request.aggregateType,
        request.aggregateId,
        request.afterSequence ?? 0,
        request.limit,
      ) as Row[];
    return rows.map(rowToEvent);
  }

  /** Page forward through one tenant/project feed and return the last emitted position as cursor. */
  async readProjectFeed(request: ReadProjectFeedRequest): Promise<EventPage> {
    validateFeedReadRequest(request);
    validateProjectFeedFilters(request);
    const after = request.after != null ? Number(request.after) : 0;
    const filter = request.aggregateType ?? request.excludeAggregateType;
    if (filter !== undefined) {
      // Capture a tenant-scoped highwater before selection and exclude later
      // commits from this query, so advancing past omitted rows never skips a
      // matching event that another process appended between the two reads.
      const head = this.#readProjectHead.get(request.tenantId, request.projectId) as Row | undefined;
      if (head === undefined) return { events: [] };
      const through = num(head["project_position"]);
      const statement = request.latestPerAggregate === true ? this.#readLatestProjectFeedOfType
        : request.aggregateType === undefined ? this.#readProjectFeedWithoutType : this.#readProjectFeedOfType;
      const values = request.latestPerAggregate === true
        ? [request.tenantId, request.projectId, filter, after, through, filter, request.tenantId, request.projectId, after, request.limit]
        : [request.tenantId, request.projectId, after, through, filter, request.limit];
      const rows = statement.all(...values) as Row[];
      const events = rows.map(rowToEvent);
      const nextAfter = events.length < request.limit ? String(Math.max(after, through)) : events.at(-1)!.projectFeed!.position;
      return { events, nextAfter };
    }
    const rows = this.#readProjectFeed
      .all(request.tenantId, request.projectId, after, request.limit) as Row[];
    const events = rows.map(rowToEvent);
    const last = events.at(-1);
    return { events, ...(last?.projectFeed ? { nextAfter: last.projectFeed.position } : {}) };
  }

  /** Fetch the newest bounded page before a cursor, returning events in ascending order. */
  async readProjectFeedTail(
    request: ReadProjectFeedTailRequest,
  ): Promise<EventPage> {
    validateFeedTailReadRequest(request);
    if ("latestPerAggregate" in request && request.latestPerAggregate !== undefined) throw new TypeError("invalid project feed filter");
    validateProjectFeedFilters(request);
    // No upper bound means "from the newest"; project_position is a positive counter, so
    // MAX_SAFE_INTEGER is above every stored row without a separate statement.
    const before = request.before !== undefined
      ? Number(request.before)
      : Number.MAX_SAFE_INTEGER;
    const filter = request.aggregateType ?? request.excludeAggregateType;
    const statement = request.aggregateType === undefined ? this.#readProjectFeedTailWithoutType : this.#readProjectFeedTailOfType;
    const rows = filter === undefined ? this.#readProjectFeedTail.all(request.tenantId, request.projectId, before, request.limit) as Row[]
      : statement.all(request.tenantId, request.projectId, before, filter, request.limit) as Row[];
    const events = rows.map(rowToEvent);
    const last = events.at(-1);
    return { events, ...(last?.projectFeed ? { nextAfter: last.projectFeed.position } : {}) };
  }

  /** Page forward through one tenant/run feed without mixing project or global positions. */
  async readRunFeed(request: ReadRunFeedRequest): Promise<EventPage> {
    validateFeedReadRequest(request);
    const after = request.after != null ? Number(request.after) : 0;
    const rows = this.#readRunFeed
      .all(request.tenantId, request.runId, after, request.limit) as Row[];
    const events = rows.map(rowToEvent);
    const last = events.at(-1);
    return { events, ...(last?.runFeed ? { nextAfter: last.runFeed.position } : {}) };
  }

  /** ADR-353: page one project's history with its receipts; the first page fixes the snapshot. */
  async readProjectHistory(request: ReadProjectHistoryRequest): Promise<ProjectHistoryPage> {
    return readProjectHistoryPage(this.#db, request);
  }

  /** ADR-353: read a project's aggregates that record no feed position, as of the snapshot. */
  async readAggregateHistory(request: ReadAggregateHistoryRequest): Promise<AggregateHistoryResult> {
    return readAggregateHistory(this.#db, request);
  }

  /** ADR-353: restore one project's history and apply the follow-up appends in one transaction, or commit nothing. */
  async importProjectHistory(request: ImportProjectHistoryRequest): Promise<ImportProjectHistoryResult> {
    const db = this.#db;
    runWithBusyRetry(() => db.exec("BEGIN IMMEDIATE"));
    try {
      const result = importProjectHistoryWithinTransaction(db, request, this.#clock);
      if (result.status !== "imported") {
        db.exec("ROLLBACK");
        return result;
      }
      if (this.#beforeCommit) this.#beforeCommit();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Atomically lease undispatched or expired outbox rows in event order, incrementing each delivery attempt. */
  async claim(request: ClaimOutboxRequest): Promise<readonly ClaimedOutboxEvent[]> {
    validateOutboxClaimRequest(request);
    const db = this.#db;

    runWithBusyRetry(() => db.exec("BEGIN IMMEDIATE"));
    try {
      const rows = this.#selectOutboxClaims
        .all(request.tenantId, request.now, request.limit) as Row[];

      const leaseExpiresAt = new Date(new Date(request.now).getTime() + request.leaseDurationMs).toISOString();
      const claimed: ClaimedOutboxEvent[] = [];
      for (const row of rows) {
        const eventId = str(row["id"]);
        const deliveryAttempt = num(row["outbox_delivery_attempt"]) + 1;
        const claimId = this.#idGenerator.nextId();
        this.#updateOutboxClaim.run(
          claimId,
          request.consumerId,
          leaseExpiresAt,
          deliveryAttempt,
          request.tenantId,
          eventId,
        );
        claimed.push({
          claimId,
          event: rowToEvent(row),
          deliveryAttempt,
          leaseExpiresAt,
        });
      }
      db.exec("COMMIT");
      return claimed;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Mark delivery only for the current claim and consumer; stale acknowledgements cannot consume a newer lease. */
  async acknowledge(request: AcknowledgeOutboxRequest): Promise<AcknowledgeOutboxResult> {
    const db = this.#db;

    runWithBusyRetry(() => db.exec("BEGIN IMMEDIATE"));
    try {
      const row = this.#selectOutboxAcknowledgement
        .get(request.tenantId, request.eventId) as Row | undefined;
      if (!row) {
        db.exec("COMMIT");
        return { status: "missing" };
      }
      if (strOrNull(row["dispatched_at"]) != null) {
        db.exec("COMMIT");
        return { status: "alreadyAcknowledged" };
      }
      if (strOrNull(row["claim_id"]) !== request.claimId || strOrNull(row["consumer_id"]) !== request.consumerId) {
        db.exec("COMMIT");
        return { status: "staleClaim" };
      }
      this.#updateOutboxAcknowledgement.run(
        request.dispatchedAt,
        request.tenantId,
        request.eventId,
      );
      db.exec("COMMIT");
      return { status: "acknowledged" };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

/** Literal type filters are bounded and cannot conflict; every SQL value stays bound. */
function validateProjectFeedFilters(request: Pick<ReadProjectFeedRequest, "aggregateType" | "excludeAggregateType" | "latestPerAggregate">): void {
  if (request.latestPerAggregate !== undefined && (request.latestPerAggregate !== true || request.aggregateType === undefined)) {
    throw new TypeError("invalid project feed filter");
  }
  if (request.aggregateType !== undefined && request.excludeAggregateType !== undefined) throw new TypeError("invalid project feed filter");
  for (const type of [request.aggregateType, request.excludeAggregateType]) {
    if (type !== undefined && (typeof type !== "string" || type.trim().length === 0 || type.length > 256 || /[\u0000-\u001f]/u.test(type))) {
      throw new TypeError("invalid project feed filter");
    }
  }
}

/** Bound aggregate cursors and optional tail limits before issuing a database query. */
function validateAggregateLoadRequest(request: LoadAggregateRequest): void {
  if (
    (request.afterSequence !== undefined &&
      (!Number.isSafeInteger(request.afterSequence) ||
        request.afterSequence < 0)) ||
    (request.limit !== undefined &&
      (!Number.isSafeInteger(request.limit) ||
        request.limit < 1 ||
        request.limit > 10_000))
  ) {
    throw new TypeError("invalid aggregate load request");
  }
}

/** Require a bounded page size and a canonical nonnegative numeric forward cursor. */
function validateFeedReadRequest(
  request: ReadProjectFeedRequest | ReadRunFeedRequest,
): void {
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 10_000 ||
    (request.after !== undefined &&
      (!/^(?:0|[1-9][0-9]*)$/u.test(request.after) ||
        !Number.isSafeInteger(Number(request.after))))
  ) {
    throw new TypeError("invalid feed read request");
  }
}

/** Apply the same page bounds to reverse reads and validate the exclusive upper cursor. */
function validateFeedTailReadRequest(
  request: ReadProjectFeedTailRequest,
): void {
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 10_000 ||
    (request.before !== undefined &&
      (!/^(?:0|[1-9][0-9]*)$/u.test(request.before) ||
        !Number.isSafeInteger(Number(request.before))))
  ) {
    throw new TypeError("invalid feed tail read request");
  }
}

/** Copy one to eight distinct aggregate/version fences, rejecting empty identities and duplicate heads. */
function validateAppendPreconditions(
  preconditions: readonly AggregateVersionPrecondition[],
): readonly AggregateVersionPrecondition[] {
  if (!Array.isArray(preconditions) || preconditions.length < 1 || preconditions.length > 8) {
    throw new TypeError("invalid aggregate version preconditions");
  }
  const seen = new Set<string>();
  const expectedHeads: AggregateVersionPrecondition[] = [];
  for (const precondition of preconditions) {
    if (
      precondition === null || typeof precondition !== "object" ||
      typeof precondition.aggregateType !== "string" ||
      precondition.aggregateType.trim().length === 0 || precondition.aggregateType.length > 256 ||
      typeof precondition.aggregateId !== "string" ||
      precondition.aggregateId.trim().length === 0 || precondition.aggregateId.length > 256 ||
      !Number.isSafeInteger(precondition.expectedVersion) || precondition.expectedVersion < 0
    ) throw new TypeError("invalid aggregate version preconditions");
    const key = JSON.stringify([precondition.aggregateType, precondition.aggregateId]);
    if (seen.has(key)) throw new TypeError("invalid aggregate version preconditions");
    seen.add(key);
    expectedHeads.push({
      aggregateType: precondition.aggregateType,
      aggregateId: precondition.aggregateId,
      expectedVersion: precondition.expectedVersion,
    });
  }
  return expectedHeads;
}

/** Require explicit tenant/consumer identities, a positive lease, a valid timestamp and a bounded batch. */
function validateOutboxClaimRequest(request: ClaimOutboxRequest): void {
  if (
    request.tenantId.length === 0 ||
    request.consumerId.length === 0 ||
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 10_000 ||
    !Number.isSafeInteger(request.leaseDurationMs) ||
    request.leaseDurationMs < 1 ||
    !Number.isFinite(Date.parse(request.now))
  ) {
    throw new TypeError("invalid outbox claim request");
  }
}
