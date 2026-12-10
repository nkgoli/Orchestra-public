/** Project Lead persistence over the event log with an explicit atomic staffing-cutover dependency. Ordinary commands use standard event append/receipt semantics. */
import type {
  AppendDomainEventResult,
  EventStorePort,
  ProjectLeadReceiptLookup,
  ProjectLeadStorePort,
} from "../../ports/index.js";

const AGGREGATE_TYPE = "project_lead_binding";

export interface ProjectLeadCutoverTransactionPort {
  replaceAtStaffingCutover(
    input: Parameters<ProjectLeadStorePort["replaceAtStaffingCutover"]>[0],
  ): Promise<AppendDomainEventResult>;
}

export interface EventStoreProjectLeadStoreDependencies {
  readonly events: EventStorePort;
  /**
   * Cross-aggregate authority transfer. It is deliberately required instead of silently
   * falling back to two appends; ADR-053/040 permit no dual-writer window.
   */
  readonly cutovers: ProjectLeadCutoverTransactionPort;
}

/**
 * Durable ProjectLeadStorePort adapter over the authoritative event log.
 *
 * Ordinary designation/end commands use the shared event-store transaction. Replacement
 * delegates to a separately composed atomic staffing-cutover port because EventStorePort
 * intentionally has no general multi-aggregate append escape hatch.
 */
export class EventStoreProjectLeadStore implements ProjectLeadStorePort {
  readonly #dependencies: EventStoreProjectLeadStoreDependencies;

  /** Retain event persistence and the required cross-aggregate cutover transaction port. */
  constructor(dependencies: EventStoreProjectLeadStoreDependencies) {
    this.#dependencies = dependencies;
  }

  /** Load the tenant-scoped Lead binding aggregate identified by project ID. */
  load(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }) {
    return this.#dependencies.events.loadAggregate({
      tenantId: input.tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: input.projectId,
    });
  }

  /** Translate event-store receipt absence, fingerprint conflict or exact replay into the Lead store contract. */
  async lookupReceipt(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly idempotencyKey: string;
    readonly idempotencyFingerprint: string;
  }): Promise<ProjectLeadReceiptLookup> {
    const receipt =
      await this.#dependencies.events.readIdempotencyReceipt({
        tenantId: input.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId: input.projectId,
        idempotencyKey: input.idempotencyKey,
        idempotencyFingerprint: input.idempotencyFingerprint,
      });
    if (receipt.status === "absent") return undefined;
    if (receipt.status === "idempotencyConflict") {
      return { status: "idempotencyConflict" };
    }
    return { status: "deduplicated", event: receipt.event };
  }

  /** Use the shared event store for ordinary versioned Lead binding writes. */
  append(request: Parameters<ProjectLeadStorePort["append"]>[0]) {
    return this.#dependencies.events.append(request);
  }

  /** Delegate authority replacement to the atomic cutover port; never simulate it with separate appends. */
  replaceAtStaffingCutover(
    input: Parameters<ProjectLeadStorePort["replaceAtStaffingCutover"]>[0],
  ) {
    return this.#dependencies.cutovers.replaceAtStaffingCutover(input);
  }
}
