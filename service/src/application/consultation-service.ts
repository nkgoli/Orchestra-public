/** Persist consultation creation, participant responses and supervisor failures. Runtime launch and response delivery remain outside this aggregate service. */
import {
  CONSULTATION_EVENT_SCHEMA,
  consultationPayload,
  createConsultationRun,
  recordConsultationFailure,
  recordConsultationResponse,
  replayConsultationRun,
  type ActorRef,
  type CommittedDomainEvent,
  type ConsultationFailure,
  type ConsultationResponse,
  type ConsultationRunState,
  type ConsultationRunTransition,
  type ConsultationSpecification,
  type JsonObject,
} from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort } from "../ports/index.js";

export interface ConsultationAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
  readonly permissions: readonly string[];
}

export interface ConsultationCommandCoordinates {
  readonly consultationId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
}

/** Apply consultation domain transitions through tenant-scoped event persistence and explicit command authority. */
export class ConsultationService {
  readonly #events: EventStorePort;
  readonly #clock: ClockPort;
  readonly #eventIds: IdGeneratorPort;

  /** Retain event storage, server time and event identity providers. */
  constructor(dependencies: {
    readonly events: EventStorePort;
    readonly clock: ClockPort;
    readonly eventIds: IdGeneratorPort;
  }) {
    this.#events = dependencies.events;
    this.#clock = dependencies.clock;
    this.#eventIds = dependencies.eventIds;
  }

  /** Require write authority and an initial version before recording the authored participant specification and context receipt. */
  async create(
    command: ConsultationCommandCoordinates & {
      readonly sourceMessageId: string;
      readonly contextReceiptId: string;
      readonly specification: ConsultationSpecification;
    },
    authority: ConsultationAuthority,
  ): Promise<ConsultationRunState> {
    this.#authorize(authority, "consultation:write");
    if (command.expectedVersion !== 0) throw new Error("CONSULTATION_CREATE_VERSION_INVALID");
    return this.#append(command, authority, createConsultationRun({
      id: command.consultationId,
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      sourceMessageId: command.sourceMessageId,
      contextReceiptId: command.contextReceiptId,
      specification: command.specification,
      createdAt: this.#clock.now(),
    }));
  }

  /** Bind a response to the authenticated participant, then apply it to the consultation in the same project. */
  async recordResponse(
    command: ConsultationCommandCoordinates & { readonly response: ConsultationResponse },
    authority: ConsultationAuthority,
  ): Promise<ConsultationRunState> {
    this.#authorizeParticipant(authority, command.response.participantId);
    const current = await this.read(authority.tenantId, command.consultationId);
    this.#assertProject(current, authority.projectId);
    return this.#append(command, authority, recordConsultationResponse(current, command.response));
  }

  /** Allow only a service actor with supervision permission to record an observed runtime failure. */
  async recordFailure(
    command: ConsultationCommandCoordinates & { readonly failure: ConsultationFailure },
    authority: ConsultationAuthority,
  ): Promise<ConsultationRunState> {
    this.#authorize(authority, "consultation:supervise");
    if (authority.actor.kind !== "service") {
      throw new Error("CONSULTATION_SUPERVISOR_AUTHORITY_INVALID");
    }
    const current = await this.read(authority.tenantId, command.consultationId);
    this.#assertProject(current, authority.projectId);
    return this.#append(command, authority, recordConsultationFailure(current, command.failure));
  }

  /** Replay the tenant-scoped run history, rejecting absent consultations. */
  async read(tenantId: string, consultationId: string): Promise<ConsultationRunState> {
    const history = await this.#events.loadAggregate({
      tenantId,
      aggregateType: "consultation",
      aggregateId: consultationId,
    });
    if (history.length === 0) throw new Error("CONSULTATION_NOT_FOUND");
    return replayConsultationRun(history);
  }

  /** Append with the caller’s version and replay coordinates; return the durable event state rather than a speculative transition. */
  async #append(
    command: ConsultationCommandCoordinates,
    authority: ConsultationAuthority,
    transition: ConsultationRunTransition,
  ): Promise<ConsultationRunState> {
    const result = await this.#events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      expectedVersion: command.expectedVersion,
      event: {
        id: this.#eventIds.nextId(),
        schema: CONSULTATION_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: "consultation",
        aggregateId: command.consultationId,
        projectId: authority.projectId,
        occurredAt: this.#clock.now(),
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: JSON.parse(JSON.stringify(consultationPayload(transition))) as JsonObject,
      },
    });
    if (result.status === "versionConflict") throw new Error("CONSULTATION_VERSION_CONFLICT");
    if (result.status === "idempotencyConflict") throw new Error("CONSULTATION_IDEMPOTENCY_CONFLICT");
    return readCommitted(result.event);
  }

  /** Require the exact consultation permission for this operation. */
  #authorize(authority: ConsultationAuthority, permission: string): void {
    if (!authority.permissions.includes(permission)) throw new Error("CONSULTATION_FORBIDDEN");
  }

  /** Require response permission and an agent identity equal to the reported participant. */
  #authorizeParticipant(authority: ConsultationAuthority, participantId: string): void {
    this.#authorize(authority, "consultation:respond");
    if (authority.actor.kind !== "agent" || authority.actor.id !== participantId) {
      throw new Error("CONSULTATION_PARTICIPANT_AUTHORITY_INVALID");
    }
  }

  /** Treat a consultation outside the authorized project as unavailable. */
  #assertProject(state: ConsultationRunState, projectId: string): void {
    if (state.projectId !== projectId) throw new Error("CONSULTATION_NOT_FOUND");
  }
}

/** Extract an object state from the committed event, including an event returned by deduplication. */
function readCommitted(event: CommittedDomainEvent): ConsultationRunState {
  const payload = event.payload as unknown as { readonly state?: unknown };
  if (typeof payload.state !== "object" || payload.state === null) {
    throw new Error("CONSULTATION_EVENT_INVALID");
  }
  return payload.state as ConsultationRunState;
}
