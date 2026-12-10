/**
 * Contract-neutral domain event types.
 *
 * These mirror the frozen PlatformEvent v1 envelope without importing generated
 * wire types into the domain layer (ADR-008 §2/4, NFR-COMP-001).
 */

export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export interface ActorRef {
  /** Open set; consumers must tolerate actor kinds added after the v1 freeze. */
  readonly kind: string;
  readonly id: string;
  readonly agentAttemptId?: string;
  readonly executorId?: string;
}

export interface AggregateRef {
  readonly type: string;
  readonly id: string;
  /** Gap-free sequence assigned by the authoritative event store. */
  readonly sequence: number;
}

export interface FeedPosition {
  readonly position: string;
}

export interface ProjectFeedPosition extends FeedPosition {
  readonly projectId: string;
}

export interface RunFeedPosition extends FeedPosition {
  readonly runId: string;
}

/**
 * A fact produced by a domain transition before storage assigns sequence/feed
 * positions and the commit timestamp.
 */
export interface DomainEventDraft<
  TPayload extends object = JsonObject,
> {
  readonly id: string;
  readonly schema: string;
  readonly tenantId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly projectId?: string;
  readonly runId?: string;
  readonly occurredAt: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly traceId?: string;
  readonly classification: readonly string[];
  readonly payload: TPayload;
}

/**
 * The authoritative stored event. Its shape is intentionally isomorphic to the
 * frozen PlatformEvent v1 wire envelope, while remaining a domain-owned type.
 */
export interface CommittedDomainEvent<
  TPayload extends object = JsonObject,
> {
  readonly id: string;
  readonly schema: string;
  readonly tenantId: string;
  readonly aggregate: AggregateRef;
  readonly projectFeed?: ProjectFeedPosition;
  readonly runFeed?: RunFeedPosition;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly traceId?: string;
  readonly classification: readonly string[];
  readonly payload: TPayload;
}
