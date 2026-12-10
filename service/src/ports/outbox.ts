/** Defines leased delivery of committed domain events. Claims coordinate consumers; acknowledgements fence stale deliveries without promising exactly-once external effects. */
import type { CommittedDomainEvent } from "../domain/index.js";

/** Requests a bounded tenant-scoped batch leased to one consumer at the supplied time. */
export interface ClaimOutboxRequest {
  readonly tenantId: string;
  readonly consumerId: string;
  readonly limit: number;
  readonly now: string;
  readonly leaseDurationMs: number;
}

/** Pairs an event with the claim identity and expiry needed to acknowledge this delivery attempt. */
export interface ClaimedOutboxEvent {
  readonly claimId: string;
  readonly event: CommittedDomainEvent;
  readonly deliveryAttempt: number;
  readonly leaseExpiresAt: string;
}

/** Names both the event and current consumer claim so expired ownership cannot settle a later delivery. */
export interface AcknowledgeOutboxRequest {
  readonly tenantId: string;
  readonly eventId: string;
  readonly claimId: string;
  readonly consumerId: string;
  readonly dispatchedAt: string;
}

/** Distinguishes successful settlement, harmless replay, stale ownership and an absent event. */
export type AcknowledgeOutboxResult =
  | { readonly status: "acknowledged" }
  | { readonly status: "alreadyAcknowledged" }
  | { readonly status: "staleClaim" }
  | { readonly status: "missing" };

/**
 * Durable outbox delivery mechanics. Consumers may deliver at least once; only
 * the event/outbox database transaction is described as exactly once.
 */
export interface OutboxPort {
  /** Leases available events; consumers must tolerate redelivery after a lease expires. */
  claim(
    request: ClaimOutboxRequest,
  ): Promise<readonly ClaimedOutboxEvent[]>;

  /** Settles only the identified claim and reports stale or repeated acknowledgements explicitly. */
  acknowledge(
    request: AcknowledgeOutboxRequest,
  ): Promise<AcknowledgeOutboxResult>;
}
