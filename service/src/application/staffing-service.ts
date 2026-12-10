/** Version-fenced staffing transitions with server-derived requester identity (ADR-040/041). Cutover atomically records predecessor fencing and successor authority; idempotent grant materialization follows that commit and resumes after crashes. */

import {
  STAFFING_EVENT_SCHEMA,
  commandEvent,
  cutoverInvariantViolation,
  deriveSuccessorAttemptId,
  proposeEvent,
  replayStaffingTransition,
  staffingPayload,
  admitsWork,
  type ActorRef,
  type JsonObject,
  type StaffingTransitionEvent,
  type TransitionCommand,
  type TransitionModel,
  type TransitionProposal,
  type TransitionRejection,
} from "../domain/index.js";
import type {
  AppendDomainEventResult,
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
  StaffingActivationPort,
  StaffingGrantPort,
} from "../ports/index.js";

const AGGREGATE_TYPE = "staffing_transition";

/** Treat appended and deduplicated results as success; preserve version/idempotency conflicts. */
function appendConflict(
  append: AppendDomainEventResult,
): "versionConflict" | "idempotencyConflict" | undefined {
  if (append.status === "versionConflict") return "versionConflict";
  if (append.status === "idempotencyConflict") return "idempotencyConflict";
  return undefined;
}

export interface StaffingServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly grants: StaffingGrantPort;
  readonly activation: StaffingActivationPort;
}

export interface StaffingAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

export interface StaffingCommandEnvelope {
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
  readonly transitionId: string;
}

/** Domain refusals and persistence conflicts are both explicit command failures. */
export type StaffingFailure =
  | TransitionRejection
  | "versionConflict"
  | "idempotencyConflict";

export type StaffingOutcome =
  | {
      readonly ok: true;
      /** Forward recovery completes committed effects without fabricating a new append. */
      readonly append?: AppendDomainEventResult;
      readonly recovered: boolean;
      readonly model: TransitionModel;
    }
  | {
      readonly ok: false;
      readonly rejection: StaffingFailure;
    };

/** Select only the transition and command identity; predecessor and role scope come from persisted state. */
export type CutoverCommand = StaffingCommandEnvelope;

/** Apply staffing decisions to committed state and materialize only the grant swap named by a durable cutover. */
export class StaffingService {
  readonly #deps: StaffingServiceDependencies;

  /** Bind event replay/appends, grant materialization and observed successor activation agreement. */
  constructor(deps: StaffingServiceDependencies) {
    this.#deps = deps;
  }

  /** Record a proposal with the authenticated requester, returning append conflicts as explicit failures. */
  async propose(
    command: StaffingCommandEnvelope & { readonly proposal: TransitionProposal },
    authority: StaffingAuthority,
  ): Promise<StaffingOutcome> {
    const staffingEvent = proposeEvent({
      ...command.proposal,
      // Server-derived: a proposal cannot name someone else as its requester.
      requestedBy: authority.actor.id,
    });
    const append = await this.#append(command, authority, staffingEvent, 0);
    const conflict = appendConflict(append);
    if (conflict !== undefined) return { ok: false, rejection: conflict };
    return { ok: true, append, recovered: false, model: staffingEvent.model };
  }

  /** Apply any non-cutover command. */
  async apply(
    command: StaffingCommandEnvelope & { readonly command: TransitionCommand },
    authority: StaffingAuthority,
  ): Promise<StaffingOutcome> {
    const { model, eventCount, committedKeys } = await this.#load(
      authority.tenantId,
      command.transitionId,
    );

    // Recognize a stored command key before lifecycle guards; return current committed state on replay.
    if (committedKeys.has(command.idempotencyKey)) {
      return { ok: true, recovered: true, model };
    }

    const result = commandEvent(model, command.command, model.version);
    if (!result.ok) return result;
    const append = await this.#append(command, authority, result.event, eventCount);
    const conflict = appendConflict(append);
    if (conflict !== undefined) return { ok: false, rejection: conflict };
    return { ok: true, append, recovered: false, model: result.event.model };
  }

  /** Commit predecessor fence and successor generation together, then materialize external grants from that state. */
  async commitCutover(
    command: CutoverCommand,
    authority: StaffingAuthority,
  ): Promise<StaffingOutcome> {
    const { model, eventCount } = await this.#load(authority.tenantId, command.transitionId);

    // Finish an existing committed swap after a crash; do not create a second successor or roll back the predecessor fence.
    if (model.successorAttemptId !== undefined) {
      await this.#materializeGrantSwap(model, authority);
      return { ok: true, recovered: true, model };
    }

    // Derived from the transition and the generation the cutover commits at, so a replay
    // after an ambiguous crash lands on the same successor.
    const successorAttemptId = deriveSuccessorAttemptId(model.transitionId, model.version);

    const result = commandEvent(
      model,
      { kind: "cutoverCommitted", successorAttemptId },
      model.version,
    );
    if (!result.ok) return result;

    const append = await this.#append(command, authority, result.event, eventCount);
    const conflict = appendConflict(append);
    if (conflict !== undefined) {
      // Nothing external has changed: the all-or-none authority transaction lost the
      // version race before any materializer ran.
      return { ok: false, rejection: conflict };
    }

    await this.#materializeGrantSwap(result.event.model, authority);

    return { ok: true, append, recovered: false, model: result.event.model };
  }

  /** Require committed successor state and observed activation agreement before admitting work. */
  async mayAdmitWork(
    transitionId: string,
    authority: StaffingAuthority,
  ): Promise<boolean> {
    const { model } = await this.#load(authority.tenantId, transitionId);
    if (model.successorAttemptId === undefined) return false;
    const agreement = await this.#deps.activation.observeAgreement({
      tenantId: authority.tenantId,
      transitionId,
      successorAttemptId: model.successorAttemptId,
      grantGeneration: model.grantSwap?.generation ?? -1,
    });
    return admitsWork(model, agreement);
  }

  /** Revoke predecessor grants before issuing the committed successor generation; both port operations must be idempotent. */
  async #materializeGrantSwap(
    model: TransitionModel,
    authority: StaffingAuthority,
  ): Promise<void> {
    const swap = model.grantSwap;
    if (swap === undefined) {
      throw new Error(`staffing transition ${model.transitionId} has no committed grant swap`);
    }
    await this.#deps.grants.revokeGrants({
      tenantId: authority.tenantId,
      attemptId: swap.predecessorAttemptId,
      grantGeneration: swap.generation,
    });
    await this.#deps.grants.issueGrants({
      tenantId: authority.tenantId,
      transitionId: model.transitionId,
      successorAttemptId: swap.successorAttemptId,
      targetRoleVersion: swap.targetRoleVersion,
      grantGeneration: swap.generation,
    });
  }

  /** Replay the transition, reject cutover invariant violations and collect command keys for local retry recognition. */
  async #load(
    tenantId: string,
    transitionId: string,
  ): Promise<{
    readonly model: TransitionModel;
    readonly eventCount: number;
    /** Keys of commands already committed to this aggregate, for retry recognition. */
    readonly committedKeys: ReadonlySet<string>;
  }> {
    const events = await this.#deps.events.loadAggregate({
      tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: transitionId,
    });
    const model = replayStaffingTransition(events);
    const violation = cutoverInvariantViolation(model);
    if (violation !== undefined) {
      throw new Error(`staffing transition ${transitionId} replayed into ${violation}`);
    }
    const committedKeys = new Set<string>();
    for (const stored of events) {

      const key = (stored.payload as { readonly idempotencyKey?: unknown }).idempotencyKey;
      // Absent on events written before this field existed; those simply are not
      // retry-recognizable, which is the pre-existing behaviour rather than a new failure.
      if (typeof key === "string") committedKeys.add(key);
    }
    return { model, eventCount: events.length, committedKeys };
  }

  /** Persist the transition and command key with authority attribution and the expected event version. */
  async #append(
    command: StaffingCommandEnvelope,
    authority: StaffingAuthority,
    staffingEvent: StaffingTransitionEvent,
    expectedVersion: number,
  ): Promise<AppendDomainEventResult> {
    const { clock, eventIds, events } = this.#deps;
    return events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      expectedVersion,
      event: {
        id: eventIds.nextId(),
        schema: STAFFING_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId: staffingEvent.model.transitionId,
        projectId: authority.projectId,
        occurredAt: clock.now(),
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
        // The key is persisted so a replayed aggregate can recognise its own retries
        // without a second lookup path (P3-39); the store's receipt table remains the
        // authority for cross-aggregate deduplication.
        payload: {
          ...staffingPayload(staffingEvent),
          idempotencyKey: command.idempotencyKey,
        } as unknown as JsonObject,
      },
    });
  }
}
