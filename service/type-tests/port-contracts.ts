/** Compile-only adapters verify that public persistence ports require no infrastructure-specific types. */

import type { CommittedDomainEvent } from "../src/domain/index.js";
import type {
  AcknowledgeOutboxRequest,
  AcknowledgeOutboxResult,
  AppendDomainEventRequest,
  AppendDomainEventResult,
  ClaimedOutboxEvent,
  ClaimOutboxRequest,
  EventPage,
  EventStorePort,
  LoadAggregateRequest,
  OutboxPort,
  ReadProjectFeedRequest,
  ReadProjectFeedTailRequest,
  ReadRunFeedRequest,
} from "../src/ports/index.js";

/**
 * Compile-time fixture: independent adapters can implement the frozen ports
 * without importing infrastructure types. These methods intentionally throw;
 * runtime behavior is checked by the in-memory and SQLite adapter contracts.
 */
export const eventStoreContractFixture: EventStorePort = {
  /** Checks the public append request/result signature; this fixture must never execute. */
  append(
    _request: AppendDomainEventRequest,
  ): Promise<AppendDomainEventResult> {
    throw new Error("type fixture");
  },

  /** Checks that the port supplies a usable inferred receipt lookup signature. */
  readIdempotencyReceipt(_request) {
    throw new Error("type fixture");
  },
  /** Checks that aggregate replay exposes only committed domain events. */
  loadAggregate(
    _request: LoadAggregateRequest,
  ): Promise<readonly CommittedDomainEvent[]> {
    throw new Error("type fixture");
  },
  /** Checks the forward project-feed paging contract. */
  readProjectFeed(_request: ReadProjectFeedRequest): Promise<EventPage> {
    throw new Error("type fixture");
  },
  /** Checks the project-feed tail paging contract. */
  readProjectFeedTail(
    _request: ReadProjectFeedTailRequest,
  ): Promise<EventPage> {
    throw new Error("type fixture");
  },
  /** Checks the run-scoped feed paging contract. */
  readRunFeed(_request: ReadRunFeedRequest): Promise<EventPage> {
    throw new Error("type fixture");
  },
};

/** Checks the outbox adapter shape without depending on a concrete queue implementation. */
export const outboxContractFixture: OutboxPort = {
  /** Checks the outbox claim request and readonly claimed-event result. */
  claim(_request: ClaimOutboxRequest): Promise<readonly ClaimedOutboxEvent[]> {
    throw new Error("type fixture");
  },
  /** Checks the outbox acknowledgement request and typed outcome. */
  acknowledge(
    _request: AcknowledgeOutboxRequest,
  ): Promise<AcknowledgeOutboxResult> {
    throw new Error("type fixture");
  },
};
