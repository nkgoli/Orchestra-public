/** Requirement Set persistence and acceptance preview. Content revisions, semantic impact and human approval hashes remain bound to exact versions; event-store replay handles repeated commands. */
import {
  acceptRequirementVersion,
  computeRequirementSemanticDiff,
  createRequirementSet,
  proposeRequirementVersion,
  replayRequirementSet,
  requirementSetPayload,
  reviseRequirementSet,
  validatePlanRequirementBinding,
  withdrawRequirementVersion,
  REQUIREMENT_SET_EVENT_SCHEMA,
  type ActorRef,
  type CommittedDomainEvent,
  type JsonObject,
  type JsonValue,
  type PlanRequirementBindingDecision,
  type PlanRequirementBindingInput,
  type RequirementChangeImpact,
  type RequirementSemanticDiff,
  type RequirementSetContent,
  type RequirementSetState,
  type RequirementSetTransition,
  type RequirementSetVersion,
} from "../domain/index.js";
import type {
  AppendDomainEventResult,
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
  RequirementAcceptanceGuardPort,
  RequirementHasherPort,
  RequirementSetBindingPort,
} from "../ports/index.js";

export interface RequirementSetServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly hasher: RequirementHasherPort;
  readonly acceptanceGuard: RequirementAcceptanceGuardPort;
}

export interface RequirementSetAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
  readonly retentionPolicyId: string;
  readonly permissions: readonly string[];
}

export interface RequirementCommand {
  readonly requirementSetId: string;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
  readonly expectedVersion: number;
}

export interface CreateRequirementSetCommand extends RequirementCommand {
  readonly versionId: string;
  readonly content: RequirementSetContent;
  readonly contextReceiptId: string;
  readonly policyVersion: string;
}

export interface ReviseRequirementSetCommand extends RequirementCommand {
  readonly versionId: string;
  readonly parentVersionId: string;
  readonly content: RequirementSetContent;
  readonly contextReceiptId: string;
  readonly policyVersion: string;
  readonly impactAssessment?: RequirementSetVersion["impactAssessment"];
}

export interface RequirementLifecycleCommand extends RequirementCommand {
  readonly versionId: string;
}

export interface WithdrawRequirementVersionCommand
  extends RequirementLifecycleCommand {
  readonly reasonRef: string;
}

export type RequirementImpactDraft = Omit<
  RequirementChangeImpact,
  "impactHash" | "semanticDiffHash"
>;

export interface PreviewRequirementAcceptanceCommand {
  readonly requirementSetId: string;
  readonly versionId: string;
  readonly expectedVersion: number;
  readonly parentAcceptedVersionId?: string;
  readonly impact: RequirementImpactDraft;
  readonly policyVersion: string;
  readonly approvalVersion: string;
  readonly reasonRef: string;
}

export interface AcceptRequirementVersionCommand
  extends RequirementCommand,
    Omit<
      PreviewRequirementAcceptanceCommand,
      "requirementSetId" | "expectedVersion"
    > {
  readonly expectedSemanticDiffHash: string;
  readonly expectedImpactHash: string;
  readonly expectedActionHash: string;
}

export interface RequirementAcceptancePreview {
  readonly semanticDiff: RequirementSemanticDiff;
  readonly semanticDiffHash: string;
  readonly impact: RequirementChangeImpact;
  readonly actionHash: string;
  readonly missingRequiredSourceKeys: readonly string[];
  readonly invalidCriterionKeys: readonly string[];
  readonly policyHold: boolean;
  readonly requiredApprovalsSatisfied: boolean;
  readonly unknownImpactBlocks: boolean;
}

export interface RequirementCommandResult {
  readonly append: AppendDomainEventResult;
  readonly requestedState: RequirementSetState;
}

/** Report missing write authority or acceptance attempted without an authorized human actor. */
export class RequirementSetAuthorizationError extends Error {
  override readonly name = "RequirementSetAuthorizationError";
}

/** Represent missing sets/versions and hide cross-project resources. */
export class RequirementSetNotFoundError extends Error {
  override readonly name = "RequirementSetNotFoundError";
}

/** Persist requirement versions and human acceptance, and validate the requirement bindings consumed by plans. */
export class RequirementSetService implements RequirementSetBindingPort {
  readonly #dependencies: RequirementSetServiceDependencies;

  /** Inject event storage, server time, content hashing and acceptance-policy evaluation. */
  constructor(dependencies: RequirementSetServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Create the initial hashed requirement version at aggregate version zero, probing replay handling if the set already exists. */
  async create(
    command: CreateRequirementSetCommand,
    authority: RequirementSetAuthority,
  ): Promise<RequirementCommandResult> {
    this.#authorizeWrite(authority);
    if (command.expectedVersion !== 0) {
      throw new Error("Requirement Set create requires expectedVersion 0");
    }
    const existing = await this.#loadMaybe(
      authority.tenantId,
      command.requirementSetId,
    );
    if (existing !== undefined) {
      this.#assertProject(existing, authority);
      return this.#append(
        command,
        authority,
        redeliveryProbe(existing, command.expectedVersion),
      );
    }
    const contentHash = this.#dependencies.hasher.hash(
      toJsonValue(command.content),
    );
    return this.#append(
      command,
      authority,
      createRequirementSet({
        requirementSetId: command.requirementSetId,
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        versionId: command.versionId,
        contentHash,
        content: command.content,
        authoredBy: authority.actor,
        contextReceiptId: command.contextReceiptId,
        classification: authority.classification,
        retentionPolicyId: authority.retentionPolicyId,
        policyVersion: command.policyVersion,
        createdAt: this.#dependencies.clock.now(),
      }),
    );
  }

  /** Append an authored content revision with parent lineage and any supplied impact assessment. */
  revise(
    command: ReviseRequirementSetCommand,
    authority: RequirementSetAuthority,
  ): Promise<RequirementCommandResult> {
    return this.#execute(command, authority, (state) => {
      const contentHash = this.#dependencies.hasher.hash(
        toJsonValue(command.content),
      );
      return reviseRequirementSet(state, {
        versionId: command.versionId,
        parentVersionId: command.parentVersionId,
        contentHash,
        content: command.content,
        authoredBy: authority.actor,
        contextReceiptId: command.contextReceiptId,
        classification: authority.classification,
        retentionPolicyId: authority.retentionPolicyId,
        policyVersion: command.policyVersion,
        createdAt: this.#dependencies.clock.now(),
        ...(command.impactAssessment === undefined
          ? {}
          : { impactAssessment: command.impactAssessment }),
      });
    });
  }

  /** Move the selected version into proposal state using the caller’s actor and server time. */
  propose(
    command: RequirementLifecycleCommand,
    authority: RequirementSetAuthority,
  ): Promise<RequirementCommandResult> {
    return this.#execute(command, authority, (state) =>
      proposeRequirementVersion(
        state,
        command.versionId,
        authority.actor,
        this.#dependencies.clock.now(),
      ),
    );
  }

  /** Withdraw a selected version with its recorded reason under normal write/version checks. */
  withdraw(
    command: WithdrawRequirementVersionCommand,
    authority: RequirementSetAuthority,
  ): Promise<RequirementCommandResult> {
    return this.#execute(command, authority, (state) =>
      withdrawRequirementVersion(
        state,
        command.versionId,
        authority.actor,
        this.#dependencies.clock.now(),
        command.reasonRef,
      ),
    );
  }

  /** Build an actor-bound acceptance preview only for the expected project aggregate version and an authorized human. */
  async previewAcceptance(
    command: PreviewRequirementAcceptanceCommand,
    authority: RequirementSetAuthority,
  ): Promise<RequirementAcceptancePreview> {
    this.#authorizeAccept(authority);
    const state = await this.#load(
      authority.tenantId,
      command.requirementSetId,
    );
    this.#assertProject(state, authority);
    if (state.version !== command.expectedVersion) {
      throw new Error(
        `Requirement Set version conflict: expected ${command.expectedVersion}, actual ${state.version}`,
      );
    }
    return this.#buildAcceptancePreview(state, command, authority);
  }

  /** Keep a captured project review coherent while rechecking its current policy guard; live acceptance retains its own version fence. */
  async previewSnapshotAcceptance(
    input: { readonly state: RequirementSetState; readonly command: PreviewRequirementAcceptanceCommand },
    authority: RequirementSetAuthority,
  ): Promise<RequirementAcceptancePreview> {
    this.#authorizeAccept(authority);
    const { state, command } = structuredClone(input);
    this.#assertProject(state, authority);
    if (state.id !== command.requirementSetId) throw new RequirementSetNotFoundError("Requirement Set not found");
    if (state.version !== command.expectedVersion) throw new Error("Requirement Set snapshot version conflict");
    return this.#buildAcceptancePreview(state, command, authority);
  }

  /** Recompute diff, impact and policy checks, then require the preview hashes before the domain accepts the target version. */
  async accept(
    command: AcceptRequirementVersionCommand,
    authority: RequirementSetAuthority,
  ): Promise<RequirementCommandResult> {
    this.#authorizeAccept(authority);
    return this.#executeAsync(command, authority, async (state) => {
      const preview = await this.#buildAcceptancePreview(
        state,
        command,
        authority,
      );
      const target = requireVersion(state, command.versionId);
      return acceptRequirementVersion(state, {
        versionId: command.versionId,
        expectedContentHash: target.contentHash,
        ...(command.parentAcceptedVersionId === undefined
          ? {}
          : { parentAcceptedVersionId: command.parentAcceptedVersionId }),
        semanticDiff: preview.semanticDiff,
        semanticDiffHash: preview.semanticDiffHash,
        expectedSemanticDiffHash: command.expectedSemanticDiffHash,
        impact: preview.impact,
        expectedImpactHash: command.expectedImpactHash,
        actionHash: preview.actionHash,
        expectedActionHash: command.expectedActionHash,
        policyVersion: command.policyVersion,
        approvalVersion: command.approvalVersion,
        requiredApprovalsSatisfied: preview.requiredApprovalsSatisfied,
        policyHold: preview.policyHold,
        missingRequiredSourceKeys: preview.missingRequiredSourceKeys,
        invalidCriterionKeys: preview.invalidCriterionKeys,
        unknownImpactBlocks: preview.unknownImpactBlocks,
        actor: authority.actor,
        acceptedAt: this.#dependencies.clock.now(),
        reasonRef: command.reasonRef,
      });
    });
  }

  /** Replay the requested tenant-scoped Requirement Set, failing when absent. */
  async load(
    tenantId: string,
    requirementSetId: string,
  ): Promise<RequirementSetState> {
    return this.#load(tenantId, requirementSetId);
  }

  /** Return a typed binding decision from the stored requirement history rather than treating absence as accepted. */
  async validatePlanBinding(
    input: PlanRequirementBindingInput,
  ): Promise<PlanRequirementBindingDecision> {
    const state = await this.#loadMaybe(
      input.binding.tenantId,
      input.binding.requirementSetId,
    );
    if (state === undefined) {
      return { status: "notFound", detail: "Requirement Set not found" };
    }
    return validatePlanRequirementBinding(state, input);
  }

  /** Hash the accepted-head semantic diff, authored impact and actor/version-bound action, then add current acceptance-guard findings. */
  async #buildAcceptancePreview(
    state: RequirementSetState,
    command: PreviewRequirementAcceptanceCommand,
    authority: RequirementSetAuthority,
  ): Promise<RequirementAcceptancePreview> {
    const target = requireVersion(state, command.versionId);
    const current =
      state.acceptedHead === undefined
        ? undefined
        : requireVersion(state, state.acceptedHead.versionId);
    const semanticDiff = computeRequirementSemanticDiff(current, target);
    const semanticDiffHash = this.#dependencies.hasher.hash(
      toJsonValue(semanticDiff),
    );
    const impactWithoutHash = {
      ...command.impact,
      semanticDiffHash,
    };
    const impactHash = this.#dependencies.hasher.hash(
      toJsonValue(impactWithoutHash),
    );
    const impact: RequirementChangeImpact = {
      ...impactWithoutHash,
      impactHash,
    };
    const actionHash = this.#dependencies.hasher.hash(
      toJsonValue({
        action: "acceptRequirementSet",
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        requirementSetId: state.id,
        aggregateVersion: state.version,
        headGeneration: state.headGeneration,
        versionId: target.id,
        contentHash: target.contentHash,
        parentAcceptedVersionId:
          command.parentAcceptedVersionId ?? null,
        semanticDiffHash,
        impactHash,
        policyVersion: command.policyVersion,
        approvalVersion: command.approvalVersion,
        actorKind: authority.actor.kind,
        actorId: authority.actor.id,
      }),
    );
    const guard = await this.#dependencies.acceptanceGuard.evaluate({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      version: target,
      impact: command.impact,
    });
    return {
      semanticDiff,
      semanticDiffHash,
      impact,
      actionHash,
      ...guard,
    };
  }

  /** Adapt synchronous requirement decisions to the shared authorized/versioned command path. */
  async #execute(
    command: RequirementCommand,
    authority: RequirementSetAuthority,
    decide: (state: RequirementSetState) => RequirementSetTransition,
  ): Promise<RequirementCommandResult> {
    return this.#executeAsync(command, authority, async (state) =>
      decide(state),
    );
  }

  /** Authorize and scope the set before deciding; stale versions probe replay/conflict handling without recalculating a new transition. */
  async #executeAsync(
    command: RequirementCommand,
    authority: RequirementSetAuthority,
    decide: (
      state: RequirementSetState,
    ) => Promise<RequirementSetTransition>,
  ): Promise<RequirementCommandResult> {
    this.#authorizeWrite(authority);
    const state = await this.#load(
      authority.tenantId,
      command.requirementSetId,
    );
    this.#assertProject(state, authority);
    if (command.expectedVersion !== state.version) {
      return this.#append(
        command,
        authority,
        redeliveryProbe(state, command.expectedVersion),
      );
    }
    return this.#append(command, authority, await decide(state));
  }

  /** Persist a transition and expose append status; only appended/deduplicated results carry committed state. */
  async #append(
    command: RequirementCommand,
    authority: RequirementSetAuthority,
    transition: RequirementSetTransition,
  ): Promise<RequirementCommandResult> {
    const append = await this.#dependencies.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      expectedVersion: command.expectedVersion,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: transition.type,
        tenantId: authority.tenantId,
        aggregateType: "requirementSet",
        aggregateId: transition.state.id,
        projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(),
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: toJsonObject(requirementSetPayload(transition)),
      },
    });
    return {
      append,
      requestedState:
        append.status === "appended" || append.status === "deduplicated"
          ? readTransition(append.event).state
          : transition.state,
    };
  }

  /** Replay the set’s event history while preserving absence for creation and binding decisions. */
  async #loadMaybe(
    tenantId: string,
    requirementSetId: string,
  ): Promise<RequirementSetState | undefined> {
    const events = await this.#dependencies.events.loadAggregate({
      tenantId,
      aggregateType: "requirementSet",
      aggregateId: requirementSetId,
    });
    return events.length === 0 ? undefined : replayRequirementSet(events);
  }

  /** Require a stored set after tenant-scoped replay. */
  async #load(
    tenantId: string,
    requirementSetId: string,
  ): Promise<RequirementSetState> {
    const state = await this.#loadMaybe(tenantId, requirementSetId);
    if (state === undefined) {
      throw new RequirementSetNotFoundError("Requirement Set not found");
    }
    return state;
  }

  /** Require the explicit Requirement Set write permission. */
  #authorizeWrite(authority: RequirementSetAuthority): void {
    if (!authority.permissions.includes("requirementSet:write")) {
      throw new RequirementSetAuthorizationError("forbidden");
    }
  }

  /** Require a human actor with both write and acceptance permissions. */
  #authorizeAccept(authority: RequirementSetAuthority): void {
    this.#authorizeWrite(authority);
    if (
      authority.actor.kind !== "human" ||
      !authority.permissions.includes("requirementSet:accept")
    ) {
      throw new RequirementSetAuthorizationError("forbidden");
    }
  }

  /** Hide a set outside the authorized project behind the ordinary not-found error. */
  #assertProject(
    state: RequirementSetState,
    authority: RequirementSetAuthority,
  ): void {
    if (state.tenantId !== authority.tenantId || state.projectId !== authority.projectId) {
      throw new RequirementSetNotFoundError("Requirement Set not found");
    }
  }
}

/** Carry current state and the caller’s stale version to event-store replay handling without inventing another requirement change. */
function redeliveryProbe(
  state: RequirementSetState,
  previousVersion: number,
): RequirementSetTransition {
  return {
    type: REQUIREMENT_SET_EVENT_SCHEMA,
    action: "redelivery_probe",
    previousVersion,
    state,
  };
}

/** Resolve the exact version selected for comparison or acceptance. */
function requireVersion(
  state: RequirementSetState,
  versionId: string,
): RequirementSetVersion {
  const version = state.versions.find(({ id }) => id === versionId);
  if (version === undefined) {
    throw new RequirementSetNotFoundError(
      "Requirement Set version not found",
    );
  }
  return version;
}

/** Validate a committed requirement payload and derive its prior version from the event sequence. */
function readTransition(
  event: CommittedDomainEvent,
): RequirementSetTransition {
  const payload = event.payload as unknown as {
    readonly type?: unknown;
    readonly action?: unknown;
    readonly state?: unknown;
  };
  if (
    payload.type !== REQUIREMENT_SET_EVENT_SCHEMA ||
    typeof payload.action !== "string" ||
    typeof payload.state !== "object" ||
    payload.state === null
  ) {
    throw new Error("invalid Requirement Set event payload");
  }
  return {
    type: REQUIREMENT_SET_EVENT_SCHEMA,
    action: payload.action as RequirementSetTransition["action"],
    previousVersion: event.aggregate.sequence - 1,
    state: payload.state as RequirementSetState,
  };
}

/** Materialize the requirement transition as an event-safe JSON object. */
function toJsonObject(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/** Normalize values to their JSON representation before hashing content, impact or approval actions. */
function toJsonValue(value: object): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
