/** Human-authorized Project Lead designation and replacement, with runtime admission kept separate. Active replacement commits the Lead transition together with the staffing cutover. */
import {
  PROJECT_LEAD_EVENT_SCHEMA,
  PROJECT_LEAD_RESPONSIBILITY,
  deriveSuccessorAttemptId,
  designateProjectLead,
  endProjectLead,
  evaluateProjectLeadTurn,
  projectLeadAttention,
  projectLeadPayload,
  replaceProjectLead,
  replayProjectLeadBinding,
  type ActorRef,
  type CommittedDomainEvent,
  type JsonObject,
  type ProjectLeadAttention,
  type ProjectLeadBindingState,
  type ProjectLeadTransition,
  type ProjectLeadTurnAdmission,
  type ProjectLeadTurnBinding,
} from "../domain/index.js";
import type {
  AppendDomainEventRequest,
  AppendDomainEventResult,
  ClockPort,
  IdGeneratorPort,
  ProjectLeadContextReceiptPort,
  ProjectLeadEligibilityPort,
  ProjectLeadStorePort,
} from "../ports/index.js";

const AGGREGATE_TYPE = "project_lead_binding";

export interface ProjectLeadServiceDependencies {
  readonly store: ProjectLeadStorePort;
  readonly eligibility: ProjectLeadEligibilityPort;
  readonly contextReceipts: ProjectLeadContextReceiptPort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
}

export interface ProjectLeadAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
  readonly permissions: readonly string[];
}

export interface ProjectLeadCommand {
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
  readonly expectedVersion: number;
  readonly expectedGeneration: number;
}

export interface ProjectLeadCandidateCommand extends ProjectLeadCommand {
  readonly assignmentId: string;
  readonly expectedAssignmentGeneration: number;
  readonly expectedResponsibilityGeneration: number;
  readonly designationReasonRef: string;
  readonly responsibilityCatalogVersion: string;
  readonly scopeVersion: string;
  readonly policyVersion: string;
}

export type DesignateProjectLeadCommand = ProjectLeadCandidateCommand;

export interface ReplaceProjectLeadCommand
  extends ProjectLeadCandidateCommand {
  readonly staffingTransition?: {
    readonly id: string;
    readonly expectedVersion: number;
  };
}

export interface EndProjectLeadCommand extends ProjectLeadCommand {
  readonly reasonRef: string;
}

export interface ProjectLeadCommandResult {
  readonly append: AppendDomainEventResult;
  readonly state: ProjectLeadBindingState;
  readonly recovered: boolean;
}

/** Report missing human staffing authority or runtime dispatch permission. */
export class ProjectLeadAuthorizationError extends Error {
  override readonly name = "ProjectLeadAuthorizationError";
}

/** Report missing/stale bindings, replay conflicts or inconsistent persisted Lead state. */
export class ProjectLeadConflictError extends Error {
  override readonly name = "ProjectLeadConflictError";
}

/** Preserve the eligibility provider’s reason for rejecting the exact selected Lead assignment. */
export class ProjectLeadEligibilityError extends Error {
  override readonly name = "ProjectLeadEligibilityError";
}

/** Persist human-selected Lead bindings and admit turns against the current binding plus a validated context receipt. */
export class ProjectLeadService {
  readonly #dependencies: ProjectLeadServiceDependencies;

  /** Retain binding storage, candidate eligibility, context verification and event metadata providers. */
  constructor(dependencies: ProjectLeadServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Require a human staffing command, an absent binding and an eligible exact assignment for the initial generation. */
  async designate(
    command: DesignateProjectLeadCommand,
    authority: ProjectLeadAuthority,
  ): Promise<ProjectLeadCommandResult> {
    this.#authorizeHumanChange(authority);
    const receipt = await this.#receipt(command, authority);
    if (receipt !== undefined) return receipt;
    if (
      command.expectedVersion !== 0 ||
      command.expectedGeneration !== 0
    ) {
      throw new ProjectLeadConflictError(
        "initial designation requires zero versions",
      );
    }
    const existing = await this.#loadMaybe(authority);
    if (existing !== undefined) {
      throw new ProjectLeadConflictError(
        "Project Lead binding already exists",
      );
    }
    const candidate = await this.#resolveCandidate(command, authority);
    const event = designateProjectLead({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      assignment: candidate.assignment,
      designatedBy: authority.actor,
      designationReasonRef: command.designationReasonRef,
      responsibilityCatalogVersion:
        command.responsibilityCatalogVersion,
      scopeVersion: command.scopeVersion,
      policyVersion: command.policyVersion,
      activatedAt: this.#dependencies.clock.now(),
      ...(candidate.currentAttemptId === undefined
        ? {}
        : { currentAttemptId: candidate.currentAttemptId }),
    });
    return this.#append(command, authority, event, false);
  }

  /** Replace the current generation; an active predecessor requires an atomic staffing cutover to its deterministic successor attempt. */
  async replace(
    command: ReplaceProjectLeadCommand,
    authority: ProjectLeadAuthority,
  ): Promise<ProjectLeadCommandResult> {
    this.#authorizeHumanChange(authority);
    const receipt = await this.#receipt(command, authority);
    if (receipt !== undefined) return receipt;
    const state = await this.#loadRequired(authority);
    this.#assertExpected(state, command);
    const current = requireCurrent(state);
    const candidate = await this.#resolveCandidate(command, authority);
    const assignment = candidate.assignment;
    const activeReplacement = current.currentAttemptId !== undefined;
    if (activeReplacement !== (command.staffingTransition !== undefined)) {
      throw new ProjectLeadConflictError(
        "active replacement requires a staffing transition; idle replacement does not",
      );
    }
    const successorAttemptId =
      command.staffingTransition === undefined
        ? undefined
        : deriveSuccessorAttemptId(
            command.staffingTransition.id,
            command.staffingTransition.expectedVersion,
          );
    const transition = replaceProjectLead(state, {
      assignment,
      designatedBy: authority.actor,
      designationReasonRef: command.designationReasonRef,
      responsibilityCatalogVersion:
        command.responsibilityCatalogVersion,
      scopeVersion: command.scopeVersion,
      policyVersion: command.policyVersion,
      activatedAt: this.#dependencies.clock.now(),
      ...(successorAttemptId === undefined
        ? {}
        : { successorAttemptId }),
      ...(command.staffingTransition === undefined
        ? {}
        : { staffingTransitionId: command.staffingTransition.id }),
    });
    if (
      command.staffingTransition === undefined ||
      current.currentAttemptId === undefined ||
      successorAttemptId === undefined
    ) {
      return this.#append(command, authority, transition, false);
    }
    const leadAppend = this.#appendRequest(
      command,
      authority,
      transition,
    );
    const append =
      await this.#dependencies.store.replaceAtStaffingCutover({
        leadAppend,
        staffing: {
          transitionId: command.staffingTransition.id,
          expectedVersion: command.staffingTransition.expectedVersion,
          predecessorAttemptId: current.currentAttemptId,
          successorAttemptId,
          sourceRoleVersion: current.assignment.roleVersion,
          targetRoleVersion: assignment.roleVersion,
          grantGeneration:
            command.staffingTransition.expectedVersion + 1,
        },
      });
    return resultFromAppend(append, false);
  }

  /** End the current binding under human staffing authority and exact version/generation fences. */
  async end(
    command: EndProjectLeadCommand,
    authority: ProjectLeadAuthority,
  ): Promise<ProjectLeadCommandResult> {
    this.#authorizeHumanChange(authority);
    const receipt = await this.#receipt(command, authority);
    if (receipt !== undefined) return receipt;
    const state = await this.#loadRequired(authority);
    this.#assertExpected(state, command);
    return this.#append(
      command,
      authority,
      endProjectLead(state, {
        endedBy: authority.actor,
        endedAt: this.#dependencies.clock.now(),
        reasonRef: command.reasonRef,
      }),
      false,
    );
  }

  /** Project whether the stored Lead binding needs attention, including a missing binding. */
  async attention(
    authority: Pick<ProjectLeadAuthority, "tenantId" | "projectId">,
  ): Promise<ProjectLeadAttention> {
    return projectLeadAttention(
      authority.projectId,
      await this.#loadMaybe(authority),
    );
  }

  /** Require dispatch permission and a valid context receipt before evaluating the turn against the current Lead binding. */
  async admitTurn(
    turn: ProjectLeadTurnBinding,
    authority: ProjectLeadAuthority,
  ): Promise<ProjectLeadTurnAdmission> {
    if (!authority.permissions.includes("projectLead:dispatch")) {
      throw new ProjectLeadAuthorizationError("forbidden");
    }
    const state = await this.#loadMaybe(authority);
    const receiptValid =
      state !== undefined &&
      (await this.#dependencies.contextReceipts.validate({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        turn,
      }));
    return evaluateProjectLeadTurn(state, turn, receiptValid);
  }

  /** Require and replay the project’s durable Lead binding. */
  async load(
    authority: Pick<ProjectLeadAuthority, "tenantId" | "projectId">,
  ): Promise<ProjectLeadBindingState> {
    return this.#loadRequired(authority);
  }

  /** Validate the selected assignment and responsibility generations against the Project Lead responsibility and policy. */
  async #resolveCandidate(
    command: ProjectLeadCandidateCommand,
    authority: ProjectLeadAuthority,
  ) {
    const decision = await this.#dependencies.eligibility.resolve({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      assignmentId: command.assignmentId,
      expectedAssignmentGeneration:
        command.expectedAssignmentGeneration,
      expectedResponsibilityGeneration:
        command.expectedResponsibilityGeneration,
      requiredResponsibility: PROJECT_LEAD_RESPONSIBILITY,
      policyVersion: command.policyVersion,
    });
    if (decision.status !== "eligible") {
      throw new ProjectLeadEligibilityError(
        `Project Lead candidate is ineligible: ${decision.reason}`,
      );
    }
    return decision;
  }

  /** Recover a committed command only when its fingerprint and stored tenant/project scope match. */
  async #receipt(
    command: ProjectLeadCommand,
    authority: ProjectLeadAuthority,
  ): Promise<ProjectLeadCommandResult | undefined> {
    const receipt = await this.#dependencies.store.lookupReceipt({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
    });
    if (receipt === undefined) return undefined;
    if (receipt.status === "idempotencyConflict") {
      throw new ProjectLeadConflictError("idempotency conflict");
    }
    const state = readTransition(receipt.event).state;
    if (
      state.tenantId !== authority.tenantId ||
      state.projectId !== authority.projectId
    ) {
      throw new ProjectLeadConflictError("idempotency receipt out of scope");
    }
    return {
      append: { status: "deduplicated", event: receipt.event },
      state,
      recovered: true,
    };
  }

  /** Persist a Lead transition and convert store conflicts into typed binding conflicts. */
  async #append(
    command: ProjectLeadCommand,
    authority: ProjectLeadAuthority,
    transition: ProjectLeadTransition,
    recovered: boolean,
  ): Promise<ProjectLeadCommandResult> {
    const append = await this.#dependencies.store.append(
      this.#appendRequest(command, authority, transition),
    );
    return resultFromAppend(append, recovered);
  }

  /** Build the event envelope shared by ordinary binding writes and atomic staffing cutover. */
  #appendRequest(
    command: ProjectLeadCommand,
    authority: ProjectLeadAuthority,
    transition: ProjectLeadTransition,
  ): AppendDomainEventRequest {
    return {
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      expectedVersion: command.expectedVersion,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: PROJECT_LEAD_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: AGGREGATE_TYPE,
        aggregateId: authority.projectId,
        projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(),
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: toJsonObject(projectLeadPayload(transition)),
      },
    };
  }

  /** Replay stored binding history while preserving absence for first designation. */
  async #loadMaybe(
    authority: Pick<ProjectLeadAuthority, "tenantId" | "projectId">,
  ): Promise<ProjectLeadBindingState | undefined> {
    const events = await this.#dependencies.store.load(authority);
    return events.length === 0
      ? undefined
      : replayProjectLeadBinding(events);
  }

  /** Reject operations needing a binding when the project has no recorded Lead. */
  async #loadRequired(
    authority: Pick<ProjectLeadAuthority, "tenantId" | "projectId">,
  ): Promise<ProjectLeadBindingState> {
    const state = await this.#loadMaybe(authority);
    if (state === undefined) {
      throw new ProjectLeadConflictError(
        "project needs a Project Lead",
      );
    }
    return state;
  }

  /** Fence changes against both event version and Lead generation. */
  #assertExpected(
    state: ProjectLeadBindingState,
    command: ProjectLeadCommand,
  ): void {
    if (
      state.version !== command.expectedVersion ||
      state.generation !== command.expectedGeneration
    ) {
      throw new ProjectLeadConflictError(
        "Project Lead binding generation changed",
      );
    }
  }

  /** Allow only human/user actors with explicit Lead-staffing permission to alter the binding. */
  #authorizeHumanChange(authority: ProjectLeadAuthority): void {
    if (
      (authority.actor.kind !== "human" &&
        authority.actor.kind !== "user") ||
      !authority.permissions.includes("projectLead:staff")
    ) {
      throw new ProjectLeadAuthorizationError("forbidden");
    }
  }
}

/** Resolve the binding named by currentGeneration before replacement. */
function requireCurrent(state: ProjectLeadBindingState) {
  const current = state.bindings.find(
    ({ generation }) => generation === state.currentGeneration,
  );
  if (current === undefined) {
    throw new ProjectLeadConflictError("project needs a Project Lead");
  }
  return current;
}

/** Return committed state and replay status, rejecting version or idempotency conflicts. */
function resultFromAppend(
  append: AppendDomainEventResult,
  recovered: boolean,
): ProjectLeadCommandResult {
  if (
    append.status === "versionConflict" ||
    append.status === "idempotencyConflict"
  ) {
    throw new ProjectLeadConflictError(append.status);
  }
  return {
    append,
    state: readTransition(append.event).state,
    recovered: recovered || append.status === "deduplicated",
  };
}

/** Validate the Lead payload envelope and derive its previous version from the committed event sequence. */
function readTransition(
  event: CommittedDomainEvent,
): ProjectLeadTransition {
  const payload = event.payload as unknown as {
    readonly type?: unknown;
    readonly action?: unknown;
    readonly state?: unknown;
  };
  if (
    payload.type !== PROJECT_LEAD_EVENT_SCHEMA ||
    typeof payload.action !== "string" ||
    typeof payload.state !== "object" ||
    payload.state === null
  ) {
    throw new ProjectLeadConflictError(
      "invalid Project Lead event payload",
    );
  }
  return {
    type: PROJECT_LEAD_EVENT_SCHEMA,
    action: payload.action as ProjectLeadTransition["action"],
    previousVersion: event.aggregate.sequence - 1,
    state: payload.state as ProjectLeadBindingState,
  };
}

/** Materialize the transition as JSON for durable event persistence. */
function toJsonObject(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
