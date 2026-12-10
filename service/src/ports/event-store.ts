/** Defines atomic event persistence, idempotent command receipts and ordered feeds. Applications express concurrency preconditions here; adapters own the event/outbox transaction. */
import type {
  CommittedDomainEvent,
  DomainEventDraft,
  JsonObject,
} from "../domain/index.js";

/**
 * The fingerprint is a digest of the canonical, validated command payload.
 * Reusing an idempotency key with a different fingerprint is a conflict, never
 * a deduplicated success (baseline 14.1/14.2).
 */
export interface AppendDomainEventRequest<
  TPayload extends object = JsonObject,
> {
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
  /** Zero means the aggregate does not exist yet. */
  readonly expectedVersion: number;
  readonly event: DomainEventDraft<TPayload>;
}

/** Confirms a new event committed with its associated delivery and feed state. */
export interface AppendedEvent {
  readonly status: "appended";
  readonly event: CommittedDomainEvent;
}

/** Returns the previously committed event for an identical command replay. */
export interface DeduplicatedEvent {
  readonly status: "deduplicated";
  readonly event: CommittedDomainEvent;
}

/** Reports the current aggregate head when optimistic concurrency rejects an append. */
export interface VersionConflict {
  readonly status: "versionConflict";
  readonly expectedVersion: number;
  readonly actualVersion: number;
}

/** Rejects a key reused for a different command fingerprint or scope. */
export interface IdempotencyConflict {
  readonly status: "idempotencyConflict";
  readonly idempotencyKey: string;
}

/** Makes successful creation, replay and concurrency conflicts explicit to command handlers. */
export type AppendDomainEventResult =
  | AppendedEvent
  | DeduplicatedEvent
  | VersionConflict
  | IdempotencyConflict;

/** An exact aggregate head in the append request's tenant; zero means absent. */
export interface AggregateVersionPrecondition {
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly expectedVersion: number;
}

/** Looks up a command outcome under its exact tenant, aggregate and fingerprint. */
export interface ReadIdempotencyReceiptRequest {
  readonly tenantId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
}

/** Separates an unseen command from a committed replay or conflicting key reuse. */
export type ReadIdempotencyReceiptResult =
  | { readonly status: "absent" }
  | DeduplicatedEvent
  | IdempotencyConflict;

/** Selects one tenant-scoped aggregate history, with optional sequence filtering and tail truncation. */
export interface LoadAggregateRequest {
  readonly tenantId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly afterSequence?: number;
  /**
   * Return at most the last `limit` events (by aggregate_sequence), still in ascending
   * order -- tail truncation, not a page size. For an aggregate whose events each carry a
   * full current snapshot rather than a delta, `limit: 1` reads only the current state
   * without fetching and parsing every prior event just to discard it.
   */
  /** Positive integer no greater than 10,000. */
  readonly limit?: number;
}

/** Pages forward through committed events visible in one project feed. A short filtered
 * page advances its cursor to the captured project head, including skipped rows. */
export interface ReadProjectFeedRequest {
  readonly tenantId: string;
  readonly projectId: string;
  /** Exclusive decimal-string cursor. Omit to start before position 1. */
  readonly after?: string;
  readonly limit: number;
  /** Optional exact type selection; mutually exclusive with excludeAggregateType. */
  readonly aggregateType?: string;
  /** Skip a known observational type before payload hydration. */
  readonly excludeAggregateType?: string;
  /** Current full-snapshot aggregates only, selected before payload hydration.
   * Requires aggregateType; ordinary event/history readers must omit it. */
  readonly latestPerAggregate?: true;
}

/** Pages backward from a project-feed position while preserving ascending event order within each page. */
export interface ReadProjectFeedTailRequest {
  readonly tenantId: string;
  readonly projectId: string;
  /**
   * Exclusive upper bound. Omit to read from the newest event. Paging backwards means
   * passing the position of the oldest event the previous page returned.
   */
  readonly before?: string;
  /** Positive integer no greater than 10,000. */
  readonly limit: number;
  /** Optional exact type selection; mutually exclusive with excludeAggregateType. */
  readonly aggregateType?: string;
  /** Skip a known observational type before payload hydration. */
  readonly excludeAggregateType?: string;
}

/** Pages forward through the committed events associated with one run. */
export interface ReadRunFeedRequest {
  readonly tenantId: string;
  readonly runId: string;
  /** Exclusive decimal-string cursor. Omit to start before position 1. */
  readonly after?: string;
  readonly limit: number;
}

/** Returns ordered events and the last returned position for forward continuation. */
export interface EventPage {
  readonly events: readonly CommittedDomainEvent[];
  /** Last returned position, or the observed head of a short filtered project page.
   * Unfiltered and reverse pages retain the last returned event and omit empty cursors. */
  readonly nextAfter?: string;
}

/** ADR-353: one committed event as a project archive carries it, with the receipt that points at it. */
export interface ArchivedDomainEvent {
  readonly event: CommittedDomainEvent;
  /** Every append records one receipt; a history keeps whatever the store holds. */
  readonly receipts: readonly {
    readonly idempotencyKey: string;
    readonly idempotencyFingerprint: string;
  }[];
}

/** Pages one project's history as of a fixed point; the first page (no `asOf`) fixes it. */
export interface ReadProjectHistoryRequest {
  readonly tenantId: string;
  readonly projectId: string;
  /** Decimal-string snapshot from the first page. */
  readonly asOf?: string;
  /** Exclusive decimal-string cursor from the previous page. */
  readonly after?: string;
  /** Positive integer no greater than 10,000. */
  readonly limit: number;
}

/**
 * A page of the project's events, in commit order: every event in its feed, and the events of the
 * same aggregates recorded without a feed position. `shared` reports an aggregate or run that also
 * holds another project's events, which no archive may carry.
 */
export type ProjectHistoryPage =
  | {
      readonly status: "page";
      readonly asOf: string;
      readonly events: readonly ArchivedDomainEvent[];
      readonly nextAfter?: string;
    }
  | { readonly status: "shared"; readonly reason: "aggregate" | "run" };

/** Reads the named aggregates (exactly, or by an ID prefix within a type) as of a project history snapshot. */
export interface ReadAggregateHistoryRequest {
  readonly tenantId: string;
  /** The project the aggregates must belong to. */
  readonly projectId: string;
  readonly asOf: string;
  /** At most 1,000 exact aggregates. */
  readonly aggregates: readonly { readonly aggregateType: string; readonly aggregateId: string }[];
  /** At most 16 nonblank prefixes. */
  readonly prefixes?: readonly { readonly aggregateType: string; readonly prefix: string }[];
}

/** Events of the requested aggregates in commit order, or `shared` when one holds another project's events. */
export type AggregateHistoryResult =
  | { readonly status: "events"; readonly events: readonly ArchivedDomainEvent[] }
  | { readonly status: "shared"; readonly reason: "aggregate" };

/** Restores one project's committed history, then appends `then` in the same transaction. */
export interface ImportProjectHistoryRequest {
  readonly tenantId: string;
  readonly projectId: string;
  /** In commit order, with contiguous aggregate sequences and project and run positions from 1. */
  readonly events: readonly ArchivedDomainEvent[];
  /** Ordinary appends committed after the history, such as arrival changes and the registry entry. */
  readonly then: readonly AppendDomainEventRequest[];
}

/**
 * `imported` commits everything; anything else commits nothing. `invalid` names a broken history
 * invariant, `present` something this store already holds, and `appendConflict` the first `then`
 * append that did not apply.
 */
export type ImportProjectHistoryResult =
  | { readonly status: "imported"; readonly events: number; readonly appended: readonly CommittedDomainEvent[] }
  | { readonly status: "invalid"; readonly reason: "tenant" | "project" | "sequence" | "position" | "run" | "receipt" }
  | { readonly status: "present"; readonly reason: "project" | "event" | "aggregate" | "receipt" | "run" }
  | { readonly status: "appendConflict"; readonly index: number; readonly result: VersionConflict | IdempotencyConflict };

/**
 * Authoritative event-log port.
 *
 * append() atomically writes the event, its outbox row, all feed positions,
 * projections updated by that transaction, and idempotency receipt. There is
 * deliberately no event-only append operation (ADR-001).
 */
export interface EventStorePort {
  /** Commits a new event atomically or returns the prior receipt or exact conflict. */
  append(request: AppendDomainEventRequest): Promise<AppendDomainEventResult>;

  /**
   * Internal atomic append with 1..8 distinct aggregate-head preconditions.
   * IDs are nonblank and at most 256 characters; versions are nonnegative safe integers.
   * Checks use request.event.tenantId, never another tenant's aggregate counters.
   * The ephemeral guard must throw synchronously when authority is no longer current.
   * It runs inside the transaction before reads and immediately before commit, including
   * receipt replay. A conflict or thrown guard leaves no event, outbox, receipt or feed gap.
   * Callers requiring this capability must fail closed when it is unavailable (ADR-166).
   */
  appendWithPreconditions?(
    request: AppendDomainEventRequest,
    preconditions: readonly AggregateVersionPrecondition[],
    assertCurrent: () => void,
  ): Promise<AppendDomainEventResult | { readonly status: "preconditionConflict" }>;

  /**
   * Read an existing receipt before a terminal-state guard.
   *
   * The lookup is bound to tenant and aggregate. A key owned by any other scope is an
   * idempotency conflict, never a disclosed event (baseline 14.2, NFR-SEC-001).
   */
  readIdempotencyReceipt(
    request: ReadIdempotencyReceiptRequest,
  ): Promise<ReadIdempotencyReceiptResult>;

  /** Loads ordered history for reconstruction; a limit selects the newest matching events rather than the first page. */
  loadAggregate(
    request: LoadAggregateRequest,
  ): Promise<readonly CommittedDomainEvent[]>;

  /** Reads project events after the exclusive cursor without changing consumer progress. */
  readProjectFeed(request: ReadProjectFeedRequest): Promise<EventPage>;

  /**
   * Read the newest `limit` project-feed events at most, still in ascending order.
   *
   * The mirror of `loadAggregate`'s tail truncation, for the same reason: a caller that
   * only needs the most recent event matching a predicate would otherwise have to read
   * and parse the whole feed forward to find it, and that cost grows with history on an
   * append-only store (NFR-PERF-001).
   */
  readProjectFeedTail(
    request: ReadProjectFeedTailRequest,
  ): Promise<EventPage>;

  /** Reads run events after the exclusive cursor without acknowledging delivery. */
  readRunFeed(request: ReadRunFeedRequest): Promise<EventPage>;

  /** ADR-353: page one project's committed history with its receipts as of a fixed point. */
  readProjectHistory?(request: ReadProjectHistoryRequest): Promise<ProjectHistoryPage>;

  /** ADR-353: read a project's aggregates that record no feed position, as of the same point. */
  readAggregateHistory?(request: ReadAggregateHistoryRequest): Promise<AggregateHistoryResult>;

  /**
   * ADR-353: restore one project's history exactly, already delivered (its outbox rows are written
   * dispatched, so nothing runs again), then apply `then`, all in one transaction.
   */
  importProjectHistory?(request: ImportProjectHistoryRequest): Promise<ImportProjectHistoryResult>;
}
