/** Requirement-bound plan proposal and human acceptance persistence. Hashes bind the approval surface to exact content and authority; append status remains explicit for concurrent or repeated commands. */
import {
  PLAN_VERSION_EVENT_SCHEMA,
  acceptPlanVersion,
  planVersionPayload,
  proposePlanVersion,
  replayPlanVersion,
  type ActorRef,
  type CommittedDomainEvent,
  type JsonObject,
  type JsonValue,
  type PlanVersionContent,
  type PlanVersionState,
  type PlanVersionTransition,
} from "../domain/index.js";
import type {
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
  RequirementHasherPort,
  RequirementSetBindingPort,
} from "../ports/index.js";

const AGGREGATE_TYPE = "planVersion";

export interface PlanVersionServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly hasher: RequirementHasherPort;
  readonly requirementSets: RequirementSetBindingPort;
}

export interface PlanVersionAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
  readonly permissions: readonly string[];
}

export interface ProposePlanVersionCommand {
  readonly planId: string;
  readonly versionId: string;
  readonly ordinal: number;
  readonly requirementSetBinding: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly requirementSetId: string;
    readonly requirementSetVersionId: string;
    readonly requirementSetOrdinal: number;
    readonly requirementSetContentHash: string;
  };
  readonly content: PlanVersionContent;
  readonly contextReceiptId: string;
  readonly policyVersion: string;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
  readonly expectedVersion: number;
  readonly parentVersionId?: string;
}

export interface AcceptPlanVersionCommand {
  readonly planId: string;
  readonly versionId: string;
  readonly expectedContentHash: string;
  readonly expectedActionHash: string;
  readonly approvalVersion: string;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
  readonly expectedVersion: number;
  readonly reasonRef?: string;
}

export interface PlanVersionCommandResult {
  readonly requestedState: PlanVersionState;
  readonly appendStatus:
    | "appended"
    | "deduplicated"
    | "versionConflict"
    | "idempotencyConflict";
}

/** Report missing plan-write authority or an acceptance actor that is not an authorized human. */
export class PlanVersionAuthorizationError extends Error {
  override readonly name = "PlanVersionAuthorizationError";
}

/** Represent missing plans/versions and conceal plans outside the authorized project. */
export class PlanVersionNotFoundError extends Error {
  override readonly name = "PlanVersionNotFoundError";
}

/** Persist proposed and accepted plans while binding their content to the current accepted requirements. */
export class PlanVersionService {
  readonly #dependencies: PlanVersionServiceDependencies;

  /** Inject event storage, time, hashing and requirement-binding validation. */
  constructor(dependencies: PlanVersionServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Hash requirement-bound plan content and validate Task mappings before proposing; stale-version requests probe durable replay receipts. */
  async propose(
    command: ProposePlanVersionCommand,
    authority: PlanVersionAuthority,
  ): Promise<PlanVersionCommandResult> {
    this.#authorizeWrite(authority);
    const existing = await this.#loadMaybe(authority.tenantId, command.planId);
    if (existing !== undefined && existing.projectId !== authority.projectId) {
      throw new PlanVersionNotFoundError("Plan not found");
    }
    if ((existing?.version ?? 0) !== command.expectedVersion) {
      return this.#append(
        command,
        authority,
        redeliveryProbe(requireState(existing), command.expectedVersion),
      );
    }
    const contentHash = this.#dependencies.hasher.hash(
      toJsonValue({
        requirementSetBinding: command.requirementSetBinding,
        content: command.content,
      }),
    );
    await this.#validateRequirementContent(
      command.requirementSetBinding,
      command.content,
    );
    return this.#append(
      command,
      authority,
      proposePlanVersion(existing, {
        planId: command.planId,
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        versionId: command.versionId,
        ordinal: command.ordinal,
        contentHash,
        requirementSetBinding: command.requirementSetBinding,
        content: command.content,
        authoredBy: authority.actor,
        contextReceiptId: command.contextReceiptId,
        policyVersion: command.policyVersion,
        proposedAt: this.#dependencies.clock.now(),
        ...(command.parentVersionId === undefined
          ? {}
          : { parentVersionId: command.parentVersionId }),
      }),
    );
  }

  /** Return content/action hashes for an authorized human only after validating the current plan and requirement versions. */
  async previewAcceptance(
    input: {
      readonly planId: string;
      readonly versionId: string;
      readonly expectedVersion: number;
      readonly approvalVersion: string;
    },
    authority: PlanVersionAuthority,
  ): Promise<{ readonly contentHash: string; readonly actionHash: string }> {
    this.#authorizeAccept(authority);
    const state = await this.load(authority.tenantId, input.planId);
    this.#assertProject(state, authority);
    if (state.version !== input.expectedVersion) {
      throw new Error("Plan Version conflict");
    }
    return this.#previewStateAcceptance(state, input.versionId, input.approvalVersion, authority);
  }

  /** Preview an already captured project snapshot without mixing its Plan revision with a later live read. Acceptance still rechecks live versions. */
  async previewSnapshotAcceptance(
    input: {
      readonly state: PlanVersionState;
      readonly versionId: string;
      readonly approvalVersion: string;
    },
    authority: PlanVersionAuthority,
  ): Promise<{ readonly contentHash: string; readonly actionHash: string }> {
    this.#authorizeAccept(authority);
    const state = structuredClone(input.state);
    this.#assertProject(state, authority);
    return this.#previewStateAcceptance(state, input.versionId, input.approvalVersion, authority);
  }

  /** Preserve authority-bound hashes and current requirement validation for both live and captured Plan previews. */
  async #previewStateAcceptance(
    state: PlanVersionState,
    versionId: string,
    approvalVersion: string,
    authority: PlanVersionAuthority,
  ): Promise<{ readonly contentHash: string; readonly actionHash: string }> {
    const target = requireVersion(state, versionId);
    await this.#validateRequirementBinding(target);
    return {
      contentHash: target.contentHash,
      actionHash: this.#actionHash(
        state,
        target.id,
        target.contentHash,
        approvalVersion,
        authority,
      ),
    };
  }

  /** Require the previewed content and actor-bound action hash before committing acceptance; stale retries defer to event-store replay handling. */
  async accept(
    command: AcceptPlanVersionCommand,
    authority: PlanVersionAuthority,
  ): Promise<PlanVersionCommandResult> {
    this.#authorizeAccept(authority);
    const state = await this.load(authority.tenantId, command.planId);
    this.#assertProject(state, authority);
    if (state.version !== command.expectedVersion) {
      return this.#append(
        command,
        authority,
        redeliveryProbe(state, command.expectedVersion),
      );
    }
    const target = requireVersion(state, command.versionId);
    await this.#validateRequirementBinding(target);
    const actionHash = this.#actionHash(
      state,
      target.id,
      target.contentHash,
      command.approvalVersion,
      authority,
    );
    if (
      command.expectedContentHash !== target.contentHash ||
      command.expectedActionHash !== actionHash
    ) {
      throw new Error("Plan acceptance binding changed");
    }
    return this.#append(
      command,
      authority,
      acceptPlanVersion(state, {
        versionId: command.versionId,
        expectedContentHash: command.expectedContentHash,
        actionHash,
        approvalVersion: command.approvalVersion,
        acceptedBy: authority.actor,
        acceptedAt: this.#dependencies.clock.now(),
        ...(command.reasonRef === undefined ? {} : { reasonRef: command.reasonRef }),
      }),
    );
  }

  /** Replay the tenant-scoped plan and require it to exist. */
  async load(tenantId: string, planId: string): Promise<PlanVersionState> {
    const state = await this.#loadMaybe(tenantId, planId);
    if (state === undefined) throw new PlanVersionNotFoundError("Plan not found");
    return state;
  }

  /** Revalidate the selected plan version’s stored requirement binding and Task mappings. */
  async #validateRequirementBinding(
    target: PlanVersionState["versions"][number],
  ): Promise<void> {
    await this.#validateRequirementContent(
      target.requirementSetBinding,
      target.content,
    );
  }

  /** Require current accepted requirements and valid Task-to-requirement/criterion mappings; historical acceptance does not suffice. */
  async #validateRequirementContent(
    binding: PlanVersionState["versions"][number]["requirementSetBinding"],
    content: PlanVersionContent,
  ): Promise<void> {
    const decision = await this.#dependencies.requirementSets.validatePlanBinding({
      binding,
      taskMappings: content.tasks.map((task) => ({
        taskKey: task.taskKey,
        requirementKeys: task.requirementKeys,
        acceptanceCriterionKeys: task.acceptanceCriterionKeys,
      })),
      allowHistoricalAcceptedVersion: false,
    });
    if (decision.status !== "accepted") {
      throw new Error(`Plan Requirement Set binding refused: ${decision.status}`);
    }
  }

  /** Bind approval to tenant, project, plan revision, content, approval version and accepting actor. */
  #actionHash(
    state: PlanVersionState,
    versionId: string,
    contentHash: string,
    approvalVersion: string,
    authority: PlanVersionAuthority,
  ): string {
    return this.#dependencies.hasher.hash(
      toJsonValue({
        action: "acceptPlanVersion",
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        planId: state.id,
        aggregateVersion: state.version,
        versionId,
        contentHash,
        approvalVersion,
        actorKind: authority.actor.kind,
        actorId: authority.actor.id,
      }),
    );
  }

  /** Return append status with durable state on success; callers must inspect conflicts before treating the requested state as committed. */
  async #append(
    command: {
      readonly planId: string;
      readonly idempotencyKey: string;
      readonly idempotencyFingerprint: string;
      readonly expectedVersion: number;
    },
    authority: PlanVersionAuthority,
    transition: PlanVersionTransition,
  ): Promise<PlanVersionCommandResult> {
    const append = await this.#dependencies.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      expectedVersion: command.expectedVersion,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: PLAN_VERSION_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId: command.planId,
        projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(),
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: toJsonObject(planVersionPayload(transition)),
      },
    });
    return {
      appendStatus: append.status,
      requestedState:
        append.status === "appended" || append.status === "deduplicated"
          ? readTransition(append.event).state
          : transition.state,
    };
  }

  /** Replay all stored plan transitions, preserving absence for first proposals. */
  async #loadMaybe(
    tenantId: string,
    planId: string,
  ): Promise<PlanVersionState | undefined> {
    const events = await this.#dependencies.events.loadAggregate({
      tenantId,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: planId,
    });
    return events.length === 0 ? undefined : replayPlanVersion(events);
  }

  /** Require explicit permission to propose or mutate plan versions. */
  #authorizeWrite(authority: PlanVersionAuthority): void {
    if (!authority.permissions.includes("planVersion:write")) {
      throw new PlanVersionAuthorizationError("forbidden");
    }
  }

  /** Require a human actor with both write and acceptance permissions. */
  #authorizeAccept(authority: PlanVersionAuthority): void {
    this.#authorizeWrite(authority);
    if (
      authority.actor.kind !== "human" ||
      !authority.permissions.includes("planVersion:accept")
    ) {
      throw new PlanVersionAuthorizationError("forbidden");
    }
  }

  /** Hide a loaded plan when its project differs from the caller’s authorized project. */
  #assertProject(
    state: PlanVersionState,
    authority: PlanVersionAuthority,
  ): void {
    if (state.tenantId !== authority.tenantId || state.projectId !== authority.projectId) {
      throw new PlanVersionNotFoundError("Plan not found");
    }
  }
}

/** Require existing state before constructing a stale-version replay probe. */
function requireState(
  value: PlanVersionState | undefined,
): PlanVersionState {
  if (value === undefined) throw new PlanVersionNotFoundError("Plan not found");
  return value;
}

/** Resolve the exact immutable proposal version requested for preview or acceptance. */
function requireVersion(
  state: PlanVersionState,
  versionId: string,
): PlanVersionState["versions"][number] {
  const version = state.versions.find(({ id }) => id === versionId);
  if (version === undefined) {
    throw new PlanVersionNotFoundError("Plan Version not found");
  }
  return version;
}

/** Supply current state with the caller’s stale version so the event store can identify a replay or conflict without reevaluating the action. */
function redeliveryProbe(
  state: PlanVersionState,
  previousVersion: number,
): PlanVersionTransition {
  return {
    type: PLAN_VERSION_EVENT_SCHEMA,
    action: "redelivery_probe",
    previousVersion,
    state,
  };
}

/** Check the committed plan payload envelope before returning its state. */
function readTransition(event: CommittedDomainEvent): PlanVersionTransition {
  const value = event.payload as unknown as Partial<PlanVersionTransition>;
  if (
    value.type !== PLAN_VERSION_EVENT_SCHEMA ||
    typeof value.state !== "object" ||
    value.state === null
  ) {
    throw new Error("invalid Plan Version event payload");
  }
  return value as PlanVersionTransition;
}

/** Serialize transition data to the JSON object representation stored in events. */
function toJsonObject(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/** Serialize plan/action data to the JSON representation consumed by the requirement hasher. */
function toJsonValue(value: object): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
