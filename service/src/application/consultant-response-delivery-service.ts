/** Persist mechanical delivery outcomes for committed Manager-to-consultant response envelopes. Stable delivery identities allow recovery without reinterpreting chat content or changing the recipient. */
import type {
  ActorRef,
  ChannelManagerConsultantResponse,
  JsonObject,
} from "../domain/index.js";
import type {
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
} from "../ports/index.js";

export const CONSULTANT_RESPONSE_DELIVERY_EVENT_SCHEMA =
  "orchestra.consultant-response-delivery.settled.v1";

const DELIVERY_AGGREGATE_TYPE = "consultant_response_delivery";

export interface ConsultantResponseDeliverySettlement {
  readonly deliveryId: string;
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly clientRef: string;
  readonly agentId: string;
  readonly workItemId: string;
  readonly expectedVersion: number;
  /** `superseded` means the exact Task settled before this committed response could resume it. */
  readonly status: "delivered" | "failed" | "superseded";
  readonly reasonCode?: string;
  readonly settledAt: string;
}

export interface ConsultantResponseDeliveryAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

export interface ConsultantResponseDeliveryServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
}

/**
 * Content-free settlement ledger for typed Manager-to-consultant responses.
 *
 * The authoritative pending envelope lives atomically on the committed Project
 * Chat message. This ledger records only the mechanical delivery outcome, so a
 * restart can replay envelopes with no settlement without parsing chat prose or
 * selecting a recipient (PM-123/124, ADR-078).
 */
export class ConsultantResponseDeliveryService {
  readonly #dependencies: ConsultantResponseDeliveryServiceDependencies;

  /** Bind the event store, settlement clock, event identity source and content-free fingerprint digest. */
  constructor(dependencies: ConsultantResponseDeliveryServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Read the single settlement event for the exact project, source message and response client reference. */
  async read(
    sourceMessageId: string,
    clientRef: string,
    authority: ConsultantResponseDeliveryAuthority,
  ): Promise<ConsultantResponseDeliverySettlement | undefined> {
    const events = await this.#dependencies.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: DELIVERY_AGGREGATE_TYPE,
      aggregateId: this.#deliveryId(
        authority.projectId,
        sourceMessageId,
        clientRef,
      ),
      limit: 1,
    });
    const event = events.at(-1);
    return event === undefined ? undefined : readSettlement(event.payload);
  }

  /** Write a single delivered/failed/superseded outcome; accept a racing identical settlement and reject changed meaning. */
  async settle(
    input: {
      readonly sourceMessageId: string;
      readonly response: ChannelManagerConsultantResponse;
      readonly status: "delivered" | "failed" | "superseded";
      readonly reasonCode?: string;
    },
    authority: ConsultantResponseDeliveryAuthority,
  ): Promise<ConsultantResponseDeliverySettlement> {
    if (
      (input.status === "delivered" && input.reasonCode !== undefined) ||
      (input.status !== "delivered" && !input.reasonCode?.trim())
    ) {
      throw new Error("CONSULTANT_RESPONSE_DELIVERY_SETTLEMENT_INVALID");
    }
    const deliveryId = this.#deliveryId(
      authority.projectId,
      input.sourceMessageId,
      input.response.clientRef,
    );
    const existing = await this.read(
      input.sourceMessageId,
      input.response.clientRef,
      authority,
    );
    if (existing !== undefined) {
      if (!sameMeaning(existing, input, authority.projectId)) {
        throw new Error("CONSULTANT_RESPONSE_DELIVERY_IDEMPOTENCY_CONFLICT");
      }
      return existing;
    }
    const settlement: ConsultantResponseDeliverySettlement = {
      deliveryId,
      projectId: authority.projectId,
      sourceMessageId: input.sourceMessageId,
      clientRef: input.response.clientRef,
      agentId: input.response.agentId,
      workItemId: input.response.workItemId,
      expectedVersion: input.response.expectedVersion,
      status: input.status,
      ...(input.reasonCode === undefined
        ? {}
        : { reasonCode: input.reasonCode }),
      settledAt: this.#dependencies.clock.now(),
    };
    const append = await this.#dependencies.events.append({
      idempotencyKey: `${deliveryId}:settled`,
      idempotencyFingerprint: this.#dependencies.digest(
        JSON.stringify([
          "consultant-response-delivery-v1",
          settlementMeaning(settlement),
        ]),
      ),
      expectedVersion: 0,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: CONSULTANT_RESPONSE_DELIVERY_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: DELIVERY_AGGREGATE_TYPE,
        aggregateId: deliveryId,
        projectId: authority.projectId,
        occurredAt: settlement.settledAt,
        actor: authority.actor,
        correlationId: authority.correlationId,
        causationId: input.sourceMessageId,
        classification: authority.classification,
        payload: toJsonObject({
          type: CONSULTANT_RESPONSE_DELIVERY_EVENT_SCHEMA,
          settlement,
        }),
      },
    });
    if (append.status === "idempotencyConflict") {
      throw new Error("CONSULTANT_RESPONSE_DELIVERY_IDEMPOTENCY_CONFLICT");
    }
    if (append.status === "versionConflict") {
      const raced = await this.read(
        input.sourceMessageId,
        input.response.clientRef,
        authority,
      );
      if (
        raced !== undefined &&
        sameMeaning(raced, input, authority.projectId)
      ) {
        return raced;
      }
      throw new Error("CONSULTANT_RESPONSE_DELIVERY_VERSION_CONFLICT");
    }
    return readSettlement(append.event.payload);
  }

  /** Derive a stable delivery aggregate identity from its project and committed response coordinates. */
  #deliveryId(
    projectId: string,
    sourceMessageId: string,
    clientRef: string,
  ): string {
    return `consultant-response-delivery:${this.#dependencies.digest(
      JSON.stringify([projectId, sourceMessageId, clientRef]),
    ).slice(0, 32)}`;
  }
}

/** Compare recipient, Task version and outcome fields independently of settlement time and event identity. */
function sameMeaning(
  settlement: ConsultantResponseDeliverySettlement,
  input: {
    readonly sourceMessageId: string;
    readonly response: ChannelManagerConsultantResponse;
    readonly status: "delivered" | "failed" | "superseded";
    readonly reasonCode?: string;
  },
  projectId: string,
): boolean {
  return JSON.stringify(settlementMeaning(settlement)) === JSON.stringify({
    projectId,
    sourceMessageId: input.sourceMessageId,
    clientRef: input.response.clientRef,
    agentId: input.response.agentId,
    workItemId: input.response.workItemId,
    expectedVersion: input.response.expectedVersion,
    status: input.status,
    reasonCode: input.reasonCode,
  });
}

/** Select the fields that define idempotent delivery meaning without response prose or timestamps. */
function settlementMeaning(
  settlement: ConsultantResponseDeliverySettlement,
): object {
  return {
    projectId: settlement.projectId,
    sourceMessageId: settlement.sourceMessageId,
    clientRef: settlement.clientRef,
    agentId: settlement.agentId,
    workItemId: settlement.workItemId,
    expectedVersion: settlement.expectedVersion,
    status: settlement.status,
    reasonCode: settlement.reasonCode,
  };
}

/** Check the stored event discriminator and settlement object envelope before returning the typed record. */
function readSettlement(payload: object): ConsultantResponseDeliverySettlement {
  const record = payload as {
    readonly type?: unknown;
    readonly settlement?: unknown;
  };
  if (
    record.type !== CONSULTANT_RESPONSE_DELIVERY_EVENT_SCHEMA ||
    typeof record.settlement !== "object" ||
    record.settlement === null ||
    Array.isArray(record.settlement)
  ) {
    throw new Error("CONSULTANT_RESPONSE_DELIVERY_EVENT_INVALID");
  }
  return record.settlement as ConsultantResponseDeliverySettlement;
}

/** Normalize optional fields to persisted JSON, removing undefined properties. */
function toJsonObject(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
