/** Work-item application commands: permission checks and event persistence around pure domain transitions. Callers receive append status separately from requested state so concurrency conflicts cannot masquerade as completion. */
import {
  assignWorkItem,
  cancelWorkItem,
  claimWorkItem,
  closeWorkItem,
  completeHumanTaskSubmission,
  completeManagedTaskSubmission,
  completeOwnerTaskSubmission,
  createWorkItem,
  defineCheck,
  handoverWorkItem,
  invalidateCheck,
  linkWorkItem,
  retargetDependency,
  markReady,
  proposeResolution,
  projectLeadCloseWorkItem,
  reopenWorkItem,
  replayWorkItem,
  requestWorkItemChanges,
  requestWorkItemReview,
  setWorkItemOverlay,
  startWorkItem,
  submitCheckEvidence,
  submitWorkItemCandidate,
  updateWorkItem,
  verifyResolution,
  type ActorRef,
  type CheckEvidence,
  type CommittedDomainEvent,
  type CreateWorkItemInput,
  type CheckWaiver,
  type DefineCheckInput,
  type JsonObject,
  type ResolutionCode,
  type ResolutionGate,
  type LinkWorkItemInput,
  type WorkItemAttention,
  type WorkItemExecutionContract,
  type WorkItemCandidateSubmission,
  type WorkItemState,
  type WorkItemTransition,
  type WorkItemWaitKind,
  type UpdateWorkItemInput,
  waiveCheck,
  applyPlanReconciliation,
} from "../domain/index.js";
import type {
  AppendDomainEventResult,
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
} from "../ports/index.js";

export interface WorkItemServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly relationshipAuthorizer: RelationshipAuthorizerPort;
}

export interface RelationshipAuthorizerPort {
  authorize(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly actor: ActorRef;
    readonly sourceId: string;
    readonly targetId: string;
  }): Promise<
    | { readonly status: "denied" }
    | {
        readonly status: "authorized";
        readonly targetTenantId: string;
        readonly targetProjectId: string;
        readonly activeHardEdges: LinkWorkItemInput["activeHardEdges"];
      }
  >;
}

export interface WorkItemCommandAuthority {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly classification: readonly string[];
  readonly aclSnapshotId: string;
  readonly retentionPolicyId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly permissions: readonly string[];
}

export interface WorkItemCommand {
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
  readonly expectedVersion: number;
}

export interface ExistingWorkItemCommand extends WorkItemCommand {
  readonly workItemId: string;
}

export interface WorkItemCommandResult {
  readonly append: AppendDomainEventResult;
  readonly requestedState: WorkItemState;
}

/** Report missing work-item command permissions without treating them as lifecycle conflicts. */
export class WorkItemAuthorizationError extends Error {
  override readonly name = "WorkItemAuthorizationError";
}

export interface ClaimCommand extends ExistingWorkItemCommand {
  readonly responsibilityAssignmentId: string;
}

export interface AssignCommand extends ExistingWorkItemCommand {
  readonly targetOwner: ActorRef;
  readonly responsibilityAssignmentId: string;
  /** Project Lead-authored successor boundary; omitted for ordinary assignment. */
  readonly executionContract?: WorkItemExecutionContract;
  /** ADR-319: the human's Allow ends the Task's takeover wait in the same handover. */
  readonly clearsTakeoverWait?: true;
}

export interface StartCommand extends ExistingWorkItemCommand {
  readonly assignmentGeneration: number;
  /** Project Lead-authored boundary for a deferred Feature activation. */
  readonly executionContract?: WorkItemExecutionContract;
}

export interface EvidenceCommand extends ExistingWorkItemCommand {
  readonly expectedCheckVersion: number;
  readonly evidence: Omit<
    CheckEvidence,
    | "tenantId"
    | "projectId"
    | "workItemId"
    | "workItemVersion"
    | "verifier"
    | "classification"
    | "retentionPolicyId"
  >;
}

export interface ProposeResolutionCommand extends ExistingWorkItemCommand {
  readonly code: ResolutionCode;
  readonly summaryRef: string;
  readonly evidenceIds: readonly string[];
}

export interface VerifyResolutionCommand extends ExistingWorkItemCommand {
  readonly policyDecisionId: string;
  readonly gate: ResolutionGate;
}

export interface ReopenCommand extends ExistingWorkItemCommand {
  readonly target: "READY" | "IN_PROGRESS";
  readonly reasonRef: string;
}

export interface DefineCheckCommand extends ExistingWorkItemCommand {
  readonly check: DefineCheckInput;
}

export interface SubmitWaiverCommand extends ExistingWorkItemCommand {
  readonly checkKey: string;
  readonly expectedCheckVersion: number;
  readonly waiver: CheckWaiver;
  readonly expectedActionHash: string;
}

/** Authorize work-item commands, apply domain transitions and persist them with explicit concurrency/replay outcomes. */
export class WorkItemService {
  readonly #dependencies: WorkItemServiceDependencies;

  /** Retain event dependencies. */
  constructor(dependencies: WorkItemServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Require work-item authority, replay tenant-scoped history and hide records outside the authorized project. */
  async read(
    workItemId: string,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemState | undefined> {
    this.#authorize(authority);
    const events = await this.#dependencies.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: "workItem",
      aggregateId: workItemId,
    });
    if (events.length === 0) return undefined;
    const current = replayWorkItem(events.map(readTransition));
    if (current.projectId !== authority.projectId) {
      throw new Error("Work Item not found");
    }
    return current;
  }

  /** Replay exactly the requested historical version for binding comparisons, for binding comparisons. */
  async readAtVersion(
    workItemId: string,
    version: number,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemState | undefined> {
    this.#authorize(authority);
    if (!Number.isSafeInteger(version) || version < 1) return undefined;
    const events = await this.#dependencies.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: "workItem",
      aggregateId: workItemId,
    });
    if (events.length < version) return undefined;
    const historical = replayWorkItem(
      events.slice(0, version).map(readTransition),
    );
    if (historical.projectId !== authority.projectId) {
      throw new Error("Work Item not found");
    }
    return historical;
  }

  /** Create at version zero with tenant, workspace and data-governance fields taken from authenticated authority. */
  async create(
    command: WorkItemCommand & {
      readonly input: Omit<
        CreateWorkItemInput,
        | "tenantId"
        | "workspaceId"
        | "projectId"
        | "classification"
        | "aclSnapshotId"
        | "retentionPolicyId"
      >;
    },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    this.#authorize(authority);
    if (command.expectedVersion !== 0) {
      throw new Error("create requires expectedVersion 0");
    }
    return this.#append(
      command,
      authority,
      createWorkItem({
        ...command.input,
        tenantId: authority.tenantId,
        workspaceId: authority.workspaceId,
        projectId: authority.projectId,
        classification: authority.classification,
        aclSnapshotId: authority.aclSnapshotId,
        retentionPolicyId: authority.retentionPolicyId,
      }),
    );
  }

  /** Apply authored field changes through the domain’s mutable-state and execution-contract rules. */
  update(
    command: ExistingWorkItemCommand & { readonly input: UpdateWorkItemInput },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      updateWorkItem(state, command.input),
    );
  }

  /** Mark the item ready at server time under the shared versioned command path. */
  ready(
    command: ExistingWorkItemCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      markReady(state, this.#dependencies.clock.now()),
    );
  }

  /** Claim work for the command actor with the supplied responsibility-assignment reference. */
  claim(
    command: ClaimCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      claimWorkItem(
        state,
        authority.actor,
        command.responsibilityAssignmentId,
        this.#dependencies.clock.now(),
      ),
    );
  }

  /** Require assignment permission and record the exact requested owner. */
  assign(
    command: AssignCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    this.#authorizeAssignment(authority);
    return this.#execute(command, authority, (state) =>
      assignWorkItem(
        state,
        command.targetOwner,
        command.responsibilityAssignmentId,
        this.#dependencies.clock.now(),
      ),
    );
  }

  /** Require assignment permission to transfer ownership and optionally install the authored successor execution contract. */
  handover(
    command: AssignCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    this.#authorizeAssignment(authority);
    return this.#execute(command, authority, (state) =>
      handoverWorkItem(
        state,
        command.targetOwner,
        command.responsibilityAssignmentId,
        this.#dependencies.clock.now(),
        command.executionContract,
        command.clearsTakeoverWait === true,
      ),
    );
  }

  /** Start only the requested assignment generation, applying an optional authored execution boundary. */
  start(
    command: StartCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      startWorkItem(
        state,
        command.assignmentGeneration,
        command.executionContract,
      ),
    );
  }

  /** Add the authored check definition under the domain’s lifecycle and key constraints. */
  defineCheck(
    command: DefineCheckCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      defineCheck(state, command.check),
    );
  }

  /** Apply the explicit review-request transition to current versioned state. */
  requestReview(
    command: ExistingWorkItemCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, requestWorkItemReview);
  }

  /** Attribute the submitted report to the authenticated actor and server time before domain submission validation. */
  submitCandidate(
    command: ExistingWorkItemCommand & {
      readonly submission: Omit<WorkItemCandidateSubmission, "submittedBy" | "submittedAt">;
    },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      submitWorkItemCandidate(state, {
        ...command.submission,
        submittedBy: authority.actor,
        submittedAt: this.#dependencies.clock.now(),
      })
    );
  }

  /** Return work for repair while invalidating the specified checks through the domain transition. */
  requestChanges(
    command: ExistingWorkItemCommand & {
      readonly affectedCheckKeys: readonly string[];
    },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      requestWorkItemChanges(state, command.affectedCheckKeys),
    );
  }

  /** Record a check invalidation reason under the item’s current lifecycle constraints. */
  invalidateCheck(
    command: ExistingWorkItemCommand & {
      readonly checkKey: string;
      readonly reasonCode: string;
    },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      invalidateCheck(state, command.checkKey, command.reasonCode),
    );
  }

  /** Require waiver permission and bind the waiver to actor, check version, previewed action hash and server time. */
  waiveCheck(
    command: SubmitWaiverCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    this.#authorizeWaiver(authority);
    return this.#execute(command, authority, (state) =>
      waiveCheck(
        state,
        command.checkKey,
        command.expectedCheckVersion,
        {
          ...command.waiver,
          actor: authority.actor,
        },
        command.expectedActionHash,
        this.#dependencies.clock.now(),
      ),
    );
  }

  /** Persist wait/attention metadata separately from the work-item lifecycle. */
  setOverlay(
    command: ExistingWorkItemCommand & {
      readonly waitKind: WorkItemWaitKind;
      readonly attention: WorkItemAttention;
      readonly reasonRef?: string;
    },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      setWorkItemOverlay(
        state,
        command.waitKind,
        command.attention,
        command.reasonRef,
      ),
    );
  }

  /** Set the explicit plan-reconciliation requirement without authoring a new plan. */
  setPlanReconciliation(
    command: ExistingWorkItemCommand & { readonly required: boolean },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      applyPlanReconciliation(state, command.required),
    );
  }

  /** Authorize both relationship endpoints before asking the domain to enforce scope and hard-edge cycle constraints. */
  async link(
    command: ExistingWorkItemCommand & {
      readonly relationship: LinkWorkItemInput["link"];
    },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    this.#authorize(authority);
    const authorization =
      await this.#dependencies.relationshipAuthorizer.authorize({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        actor: authority.actor,
        sourceId: command.relationship.sourceId,
        targetId: command.relationship.targetId,
      });
    if (authorization.status === "denied") {
      throw new WorkItemAuthorizationError("forbidden");
    }
    return this.#execute(command, authority, (state) =>
      linkWorkItem(state, {
        link: command.relationship,
        targetTenantId: authorization.targetTenantId,
        targetProjectId: authorization.targetProjectId,
        sourceVisible: true,
        targetVisible: true,
        relationshipAuthorized: true,
        activeHardEdges: authorization.activeHardEdges,
      }),
    );
  }

  /** ADR-373: move an unfinished Task's dependency from a restarted Task to its replacement, authorizing the new target and rejecting cycles. */
  async retargetDependency(
    command: ExistingWorkItemCommand & { readonly fromId: string; readonly toId: string },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    this.#authorize(authority);
    const authorization = await this.#dependencies.relationshipAuthorizer.authorize({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      actor: authority.actor,
      sourceId: command.workItemId,
      targetId: command.toId,
    });
    if (authorization.status === "denied") {
      throw new WorkItemAuthorizationError("forbidden");
    }
    return this.#execute(command, authority, (state) =>
      retargetDependency(state, {
        fromId: command.fromId,
        toId: command.toId,
        targetTenantId: authorization.targetTenantId,
        targetProjectId: authorization.targetProjectId,
        relationshipAuthorized: true,
        activeHardEdges: authorization.activeHardEdges,
      }),
    );
  }

  /** Bind check evidence to current work-item coordinates, data governance and the authenticated verifier. */
  submitEvidence(
    command: EvidenceCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      submitCheckEvidence(state, command.expectedCheckVersion, {
        ...command.evidence,
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        workItemId: state.id,
        workItemVersion: state.version,
        classification: state.classification,
        retentionPolicyId: state.retentionPolicyId,
        verifier: authority.actor,
      }),
    );
  }

  /** Record the actor’s resolution proposal with its explicit evidence references. */
  proposeResolution(
    command: ProposeResolutionCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      proposeResolution(state, {
        code: command.code,
        summaryRef: command.summaryRef,
        evidenceIds: command.evidenceIds,
        proposedBy: authority.actor,
      }),
    );
  }

  /** Apply the supplied resolution gate and policy decision with authenticated verifier attribution. */
  verifyResolution(
    command: VerifyResolutionCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      verifyResolution(
        state,
        authority.actor,
        command.policyDecisionId,
        this.#dependencies.clock.now(),
        command.gate,
      ),
    );
  }

  /** Close through ordinary domain settlement rules using the supplied downstream acknowledgement. */
  close(
    command: ExistingWorkItemCommand & {
      readonly downstreamAcknowledged: boolean;
    },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      closeWorkItem(state, command.downstreamAcknowledged),
    );
  }

  /** Require the dedicated Lead-close permission and record the decision’s actor, reason and time. */
  projectLeadClose(
    command: ExistingWorkItemCommand & {
      readonly downstreamAcknowledged: boolean;
      readonly reasonRef: string;
    },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    this.#authorizeProjectLeadClose(authority);
    return this.#execute(command, authority, (state) =>
      projectLeadCloseWorkItem(
        state,
        authority.actor,
        command.reasonRef,
        this.#dependencies.clock.now(),
        command.downstreamAcknowledged,
      ),
    );
  }

  /** Settle a checked owner submission under its recorded managed policy and Lead-close permission. */
  completeManagedSubmission(command: ExistingWorkItemCommand & { readonly policyRef: string }, authority: WorkItemCommandAuthority): Promise<WorkItemCommandResult> {
    this.#authorizeProjectLeadClose(authority);
    return this.#execute(command, authority, state => completeManagedTaskSubmission(state, authority.actor, this.#dependencies.clock.now(), command.policyRef));
  }

  /** Allow only the active agent principal to close its own checked submission. */
  completeOwnerSubmission(command: ExistingWorkItemCommand, authority: WorkItemCommandAuthority): Promise<WorkItemCommandResult> {
    this.#authorize(authority);
    if (authority.actor.kind !== "agent") throw new WorkItemAuthorizationError("Task owner completion requires an agent");
    return this.#execute(command, authority, state => completeOwnerTaskSubmission(state, authority.actor, this.#dependencies.clock.now()));
  }

  /** Apply the domain’s human-directed submission settlement with the current command actor. */
  completeHumanSubmission(command: ExistingWorkItemCommand, authority: WorkItemCommandAuthority): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) => completeHumanTaskSubmission(state, authority.actor, this.#dependencies.clock.now()));
  }

  /** Apply the requested reopening target and reason subject to domain lifecycle rules. */
  reopen(
    command: ReopenCommand,
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      reopenWorkItem(state, command.target, command.reasonRef),
    );
  }

  /** Cancel under the domain’s effect-reconciliation gate rather than silently abandoning uncertain work. */
  cancel(
    command: ExistingWorkItemCommand & {
      readonly effectsReconciled: boolean;
    },
    authority: WorkItemCommandAuthority,
  ): Promise<WorkItemCommandResult> {
    return this.#execute(command, authority, (state) =>
      cancelWorkItem(state, command.effectsReconciled),
    );
  }

  /** Authorize and scope current state; stale versions probe event-store replay/conflict handling without applying the decision again. */
  async #execute(
    command: ExistingWorkItemCommand,
    authority: WorkItemCommandAuthority,
    decide: (state: WorkItemState) => WorkItemTransition,
  ): Promise<WorkItemCommandResult> {
    this.#authorize(authority);
    const current = await this.#load(authority.tenantId, command.workItemId);
    if (current.projectId !== authority.projectId) {
      throw new Error("Work Item not found");
    }
    if (command.expectedVersion !== current.version) {
      return this.#append(command, authority, {
        type: "orchestra.work-item.transitioned.v1",
        action: "redelivery_probe",
        previousVersion: command.expectedVersion,
        state: current,
      });
    }
    return this.#append(command, authority, decide(current));
  }

  /** Replay tenant-scoped work-item transitions for mutation; domain replay validates the aggregate history. */
  async #load(tenantId: string, workItemId: string): Promise<WorkItemState> {
    const events = await this.#dependencies.events.loadAggregate({
      tenantId,
      aggregateType: "workItem",
      aggregateId: workItemId,
    });
    return replayWorkItem(events.map(readTransition));
  }

  /** Return durable state for appended/deduplicated events and explicit append status for conflicts; requested state alone is not commit evidence. */
  async #append(
    command: WorkItemCommand,
    authority: WorkItemCommandAuthority,
    transition: WorkItemTransition,
  ): Promise<WorkItemCommandResult> {
    const append = await this.#dependencies.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      expectedVersion: command.expectedVersion,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: transition.type,
        tenantId: authority.tenantId,
        aggregateType: "workItem",
        aggregateId: transition.state.id,
        projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(),
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: toJsonObject(transition),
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

  /** Require the shared work-item write grant used by this command/read service. */
  #authorize(authority: WorkItemCommandAuthority): void {
    if (!authority.permissions.includes("workItem:write")) {
      throw new WorkItemAuthorizationError("forbidden");
    }
  }

  /** Require both basic work-item authority and explicit assignment permission. */
  #authorizeAssignment(authority: WorkItemCommandAuthority): void {
    this.#authorize(authority);
    if (!authority.permissions.includes("workItem:assign")) {
      throw new WorkItemAuthorizationError("assignment forbidden");
    }
  }

  /** Require both basic work-item authority and permission to waive checks. */
  #authorizeWaiver(authority: WorkItemCommandAuthority): void {
    this.#authorize(authority);
    if (!authority.permissions.includes("workItem:waiveCheck")) {
      throw new WorkItemAuthorizationError("check waiver forbidden");
    }
  }

  /** Require both basic work-item authority and the dedicated Lead settlement permission. */
  #authorizeProjectLeadClose(authority: WorkItemCommandAuthority): void {
    this.#authorize(authority);
    if (!authority.permissions.includes("workItem:projectLeadClose")) {
      throw new WorkItemAuthorizationError("Project Lead close forbidden");
    }
  }
}

/** Materialize a domain transition as JSON for durable event storage. */
function toJsonObject(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/** Require a typed work-item payload with an object state before handing it to domain replay. */
function readTransition(event: CommittedDomainEvent): WorkItemTransition {
  const payload: unknown = event.payload;
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("type" in payload) ||
    payload.type !== "orchestra.work-item.transitioned.v1" ||
    !("state" in payload) ||
    typeof payload.state !== "object" ||
    payload.state === null
  ) {
    throw new Error(`event ${event.id} is not a Work Item transition`);
  }
  return payload as WorkItemTransition;
}
