/**
 * ADR-257: the Task recovery coordinator. Startup, activation and runtime-readiness
 * passes ask it to resume retained consultant work; it selects at most one exact
 * attempt per owner, revalidates current authority before and during the resume,
 * and hands a final failure to its decision owner. It never creates, reassigns or
 * replays work (ADR-071/072/202), and it runs each exact Task coordinate once
 * unless a later readiness transition reopens a typed transient failure or the
 * human issues a new Resume for that exact attempt.
 */
import type { JsonObject, RegisteredProject, WorkItemState } from "../domain/index.js";
import { subagentProfileId } from "../domain/index.js";
import type { ProviderSessionWaits } from "./provider-session-waits.js";
import { activationFailureCause } from "./human-task-retry.js";
import { executionFailureOf, executionFailureProviderResetAt, executionHoldKind, preservesRetryAllowance, providerRequestTooLarge, executionFailureNeedsRuntimeReconciliation, type ExecutionFailure, type ManagedWorkExecutorPort, type OperationalDiagnosticEvent } from "../ports/index.js";
import { taskResources } from "./task-scheduling.js";
import type { SubagentTurnSlots } from "./subagent-turn-slots.js";

/** Runtime/transport losses a later readiness transition may resume; authority and workspace failures stay final. */
const READINESS_RECOVERABLE_REASONS = new Set([
  "ACP_RUNTIME_PROVIDER_UNAVAILABLE",
  "CODING_AGENT_RUNTIME_UNAVAILABLE",
  "PROJECT_EXECUTION_BACKEND_UNAVAILABLE",
  "ACP_RUNTIME_RECONNECT_UNAVAILABLE",
  "ACP_RUNTIME_HOST_EXITED",
  "ACP_RUNTIME_HOST_FAILED",
  "ACP_RUNTIME_PIPE_FAILED",
  "ACP_RUNTIME_HOST_START_FAILED",
  "ACP_RUNTIME_HOST_CLOSED",
  "PERSISTENT_BACKEND_TRANSPORT_FAILURE",
  "PERSISTENT_BACKEND_PROTOCOL_FAILURE",
  "LOCAL_CODING_TERMINAL_NOTIFICATION_MISSING_AFTER_REPAIR",
  "AGENT_BRIDGE_UPDATE_MISSING",
]);

/** Keep the readiness retry allowlist centralized for thrown and durably recorded failures. */
export function taskRecoveryReasonCanWaitForReadiness(reason: string | undefined, retryable = true): boolean {
  if (reason === undefined || !retryable) return false;
  if (/AUTHORITY|CANCEL|CONFIGURATION|INVALID|WORKSPACE|FENCED|PERMISSION/u.test(reason)) return false;
  return READINESS_RECOVERABLE_REASONS.has(reason);
}

/** Admit another recovery only after a later readiness transition for known transport/runtime loss. */
export function taskRecoveryCanWaitForReadiness(error: unknown, reasonCode: string): boolean {
  const failure = executionFailureOf(error);
  if (executionFailureNeedsRuntimeReconciliation(failure)) return true;
  if (failure?.effect === "uncertain" || failure?.recovery === "none") return false;
  return taskRecoveryReasonCanWaitForReadiness(reasonCode,
    failure === undefined || failure.budget === undefined || failure.budget.attemptsUsed < failure.budget.maximumAttempts);
}

/** The project-room messages the coordinator reads to find a consultant's latest terminal update. */
export interface TaskRecoveryChannel {
  readonly messages: readonly {
    readonly authorId: string;
    readonly committedAt: string;
    readonly consultantUpdate?: { readonly workItemId: string; readonly kind: string } | undefined;
  }[];
}

/** Everything the coordinator reads or tells; the composition root binds these to real stores and runtimes. */
export interface TaskRecoveryCoordinatorDependencies {
  readonly providerWaits?: ProviderSessionWaits;
  readonly restoreHumanHold?: (project: RegisteredProject, sourceId: string, agentId: string, taskId: string, generation: number) => Promise<boolean>;
  readonly taskBudgetReached?: (projectId: string, taskId: string) => Promise<boolean>;
  /** Re-read decisions and terminal notifications after a long provider wait. */
  readonly recoveryChannel?: (projectId: string) => Promise<TaskRecoveryChannel | undefined>;
  readonly resumeReceipt?: (projectId: string, agentId: string, taskId: string, attemptId: string | undefined) => Promise<string | undefined>;
  readonly paused?: (projectId: string, agentId: string) => Promise<boolean>;
  readonly executor: () => ManagedWorkExecutorPort | undefined;
  /** ADR-276: a resume takes one of the project's subagent slots, ahead of new starts. */
  readonly slots: Pick<SubagentTurnSlots, "run">;
  /** ADR-293: the turn lock of a model server on this machine or network the agent's profile uses, if any. */
  readonly localModelEndpoint?: (project: RegisteredProject, agentId: string) => Promise<string | undefined>;
  /** Latest recovery states of the project's Work items (ADR-224: Orchestra-owned state only). */
  readonly recoveryStates: (projectId: string) => Promise<readonly WorkItemState[]>;
  /** True for a Task recorded under a managed-execution policy. */
  readonly isManagedActivation: (state: WorkItemState) => boolean;
  /** True while an activation for this Task version is already running here. */
  readonly activationInProgress: (projectId: string, workItemId: string, version: number) => boolean;
  /** The ADR-202 activation-journal record for one assignment generation. */
  readonly activationObservation: (projectId: string, workItemId: string, generation: number) => Promise<JsonObject | undefined>;
  /** True when the owner already has a live provider turn. */
  readonly ownerHasLiveAttempt: (projectId: string, agentId: string) => boolean;
  /** True while the project remains activated at this revision. */
  readonly projectActive: (project: RegisteredProject) => boolean;
  /** Read one Work item under recovery authority. */
  readonly readWorkItem: (project: RegisteredProject, sourceId: string, workItemId: string) => Promise<WorkItemState | undefined>;
  /** A resume finished (or was not needed): settle any attention it left pending. */
  readonly settled: (project: RegisteredProject, sourceId: string) => Promise<void>;
  /** A resume failed finally: give the failure to its decision owner. */
  readonly blocked: (input: {
    readonly project: RegisteredProject;
    readonly state: WorkItemState;
    readonly ownerId: string;
    readonly sourceId: string;
    readonly reasonCode: string;
  }) => Promise<void>;
  readonly record: (event: OperationalDiagnosticEvent) => Promise<void>;
  /** Bounded symbolic reason for a thrown failure. */
  readonly reasonCode: (error: unknown) => string;
}

/** Options for one recovery pass. */
export interface TaskRecoveryPass {
  readonly workItemIds?: ReadonlySet<string>;
  readonly resumeAfterPause?: ReadonlySet<string>;
  /** Tasks another path already owns in this pass. */
  readonly excluded?: ReadonlySet<string>;
  /** Only owners whose runtime just became ready. */
  readonly eligibleAgentIds?: ReadonlySet<string>;
  /** A readiness transition may reopen a coordinate that stopped on a transient runtime failure. */
  readonly afterReadiness?: boolean;
}

type Candidate = {
  readonly resumeReceipt: string | undefined;
  readonly state: WorkItemState;
  readonly assignment: NonNullable<WorkItemState["assignments"][number]>;
  readonly recovery?: Awaited<ReturnType<NonNullable<ManagedWorkExecutorPort["taskRecoveryObservation"]>>>;
};

/** Selects and resumes retained consultant attempts; one instance per sidecar. */
export class TaskRecoveryCoordinator {
  /** Settled or running resumes by exact Task coordinate. */
  readonly #activeOwners = new Map<string, string>();
  readonly #runs = new Map<string, { run: Promise<unknown>; resumeReceipt: string | undefined; duplicateObserved?: boolean }>();
  /** Coordinates a later readiness transition may reopen. */
  readonly #readinessWaits = new Map<string, string>();

  /** Bind the stores, runtime and decision-owner handoffs. */
  constructor(private readonly deps: TaskRecoveryCoordinatorDependencies) {}

  busyAgent(projectId: string, agentId: string): boolean {
    return [...this.#activeOwners].some(([key, owner]) => key.startsWith(projectId + "\0") && (owner === agentId || subagentProfileId(owner) === agentId));
  }
  /** Observe exact resume custody, including preparation and a retained wait for runtime readiness. */
  owns(projectId: string, workItemId: string, agentId: string, assignmentGeneration: number): boolean {
    const key = `${projectId}\0${workItemId}\0${assignmentGeneration}`;
    return this.#activeOwners.get(key) === agentId || this.#readinessWaits.get(key) === agentId;
  }
  /** Queue resumes for the project's retained attempts and return the Tasks it considered. */
  async queue(project: RegisteredProject, channel: TaskRecoveryChannel | undefined, pass: TaskRecoveryPass = {}): Promise<ReadonlySet<string>> {
    const considered = new Set<string>();
    const executor = this.deps.executor();
    if (executor?.recover === undefined || project.team.manager === undefined) return considered;
    for (const candidate of await this.#select(project, executor, pass)) {
      considered.add(candidate.state.id);
      await this.#resume(project, channel, executor, candidate, pass.afterReadiness === true);
    }
    return considered;
  }

  /** Find each owner's one exact retained attempt; an ambiguous owner is reported and left alone. */
  async #select(project: RegisteredProject, executor: ManagedWorkExecutorPort, pass: TaskRecoveryPass): Promise<Candidate[]> {
    const states = (await this.deps.recoveryStates(project.id))
      .filter(state => state.lifecycle === "IN_PROGRESS" && state.kind !== "epic" && state.kind !== "feature" && this.deps.isManagedActivation(state));
    const candidates: Candidate[] = [];
    for (const state of states) {
      if (pass.workItemIds !== undefined && !pass.workItemIds.has(state.id)) continue;
      if (pass.excluded?.has(state.id) || this.deps.activationInProgress(project.id, state.id, state.version)) continue;
      const assignment = state.assignments.findLast(value => value.active);
      if (assignment?.owner.kind !== "agent" || state.executionContract === undefined) continue;
      if (pass.eligibleAgentIds !== undefined && !pass.eligibleAgentIds.has(subagentProfileId(assignment.owner.id))) continue;
      if (this.deps.ownerHasLiveAttempt(project.id, assignment.owner.id)) continue;
      // An activation that never began has no interrupted execution to resume.
      // Keep its original activation/reconciliation facts with the decision owner;
      // do not turn absence of a recovery packet into a replacement-Task policy.
      const execution = await this.deps.activationObservation(project.id, state.id, state.assignmentGeneration);

      const recovery = await executor.taskRecoveryObservation?.({
        projectId: project.id, workItemId: state.id, assignmentGeneration: state.assignmentGeneration, targetAgentId: assignment.owner.id,
      });
      // A hard stop never grants replay, even when the service was closed at reset.
      // Trust the exact retained attempt. An admission refusal may have no runtime packet.
      const admission = execution?.["status"] === "failed" ? execution["failure"] as ExecutionFailure | undefined : undefined;
      const failure = recovery?.status === "current" && recovery.phase === "failed" &&
        recovery.failure?.identity.taskId === state.id && recovery.failure.identity.attemptId === recovery.attemptId
        ? recovery.failure : (!recovery || recovery.status === "absent" || recovery.status === "stale") &&
          admission?.identity.taskId === state.id ? admission : undefined;
      // A mid-turn budget stop can persist as an interrupted turn. Check the
      // ledger only on these failed attempts. An ordinary cancellation alone
      // never implies exhaustion, and a later human grant supersedes the stop.
      const legacy = !admission && (!recovery || recovery.status === "absent" || recovery.status === "stale")
        ? activationFailureCause(execution) : undefined;
      const cause = failure?.cause ?? (recovery?.status === "current" && recovery.phase === "failed" && !recovery.failure
        ? recovery.failureReasonCode : preservesRetryAllowance(legacy) ? legacy : undefined);
      const budgetStop = cause === "TASK_TOKEN_BUDGET_REACHED";
      const cancelled = /^(?:PERSISTENT_BACKEND_)?CANCELLED$/u.test(cause ?? "");
      let limit = cause;
      if (budgetStop || cancelled) {
        if (await this.deps.taskBudgetReached?.(project.id, state.id) ?? budgetStop) {
          limit = "TASK_TOKEN_BUDGET_REACHED";
        } else if (budgetStop) {
          this.deps.providerWaits?.clearTaskBudget(project, state);
          continue;
        }
      }
      if (executionHoldKind(limit) || providerRequestTooLarge(limit)) {
        this.deps.providerWaits?.requireChoice(project, assignment.owner.id, state.id, state.assignmentGeneration,
          limit, executionFailureProviderResetAt(failure));
        this.#readinessWaits.delete(`${project.id}\0${state.id}\0${state.assignmentGeneration}`);
        continue;
      }
      if (this.deps.providerWaits?.decision(project, state)) continue;
      const direct = state.executionContract.humanDirection;
      if (direct && (!recovery || recovery.status === "absent" || recovery.status === "stale") &&
          await this.deps.restoreHumanHold?.(project, direct.sourceMessageId, assignment.owner.id, state.id, state.assignmentGeneration)) continue;
      if (await this.deps.paused?.(project.id, assignment.owner.id)) continue;
      const resumeReceipt = this.deps.resumeReceipt !== undefined
        ? await this.deps.resumeReceipt(project.id, assignment.owner.id, state.id, recovery?.attemptId)
        : pass.resumeAfterPause?.has(assignment.owner.id) === true ? recovery?.attemptId : undefined;
      const resumeAfterPause = resumeReceipt !== undefined;
      const runtimeLost = recovery?.phase === "failed" && executionFailureNeedsRuntimeReconciliation(recovery.failure);
      if (execution && (execution["status"] !== "pending" || execution["executionStarted"] !== true) &&
          !resumeAfterPause && !runtimeLost) continue;
      if (recovery !== undefined) {
        if (recovery.status !== "current" || recovery.phase !== "executing" && !(recovery.phase === "failed" &&
          (runtimeLost ||
          taskRecoveryReasonCanWaitForReadiness(recovery.failureReasonCode, recovery.failureRetryable) ||
          resumeAfterPause && /^(?:PERSISTENT_BACKEND_)?(?:CANCELLED|AGENT_EXECUTION_PAUSED)$/u.test(recovery.failureReasonCode ?? "")))) continue;
      } else if (execution?.["executionStarted"] !== true && await executor.taskActivationState?.({
        projectId: project.id, workItemId: state.id, assignmentGeneration: state.assignmentGeneration,
      }) === "notStarted") continue;
      candidates.push({ state, assignment, resumeReceipt, ...(recovery === undefined ? {} : { recovery }) });
    }

    const byOwner = new Map<string, Candidate[]>();
    for (const candidate of candidates) {
      const ownerId = candidate.assignment.owner.id;
      byOwner.set(ownerId, [...(byOwner.get(ownerId) ?? []), candidate]);
    }
    const selected: Candidate[] = [];
    for (const [ownerId, owned] of byOwner) {
      owned.sort((left, right) => (right.recovery?.recordedAt ?? "").localeCompare(left.recovery?.recordedAt ?? ""));
      const newest = owned[0]!;
      const ambiguous = owned.length > 1 && (newest.recovery?.recordedAt === undefined || owned[1]!.recovery?.recordedAt === newest.recovery.recordedAt);
      if (ambiguous) {
        await this.deps.record({ severity: "warning", code: "CURRENT_TASK_RECOVERY_AMBIGUOUS", subsystem: "runtime", stage: "startupRecovery",
          projectId: project.id, operationId: `runtime-recovery:${project.id}:${ownerId}`, retryable: false,
          counters: { recoveryCandidates: owned.length } });
        continue;
      }
      selected.push(newest);
    }
    return selected;
  }

  /** Start one resume unless this coordinate already ran; its outcome settles attention or reaches the decision owner. */
  async #resume(project: RegisteredProject, channel: TaskRecoveryChannel | undefined, executor: ManagedWorkExecutorPort,
    { state, assignment, recovery, resumeReceipt }: Candidate, afterReadiness: boolean): Promise<void> {
    const key = `${project.id}\0${state.id}\0${state.assignmentGeneration}`;
    if (this.#activeOwners.has(key)) return;
    const previous = this.#runs.get(key);
    if (previous !== undefined) {
      // The durable receipt is visible to every scan until the next Pause.
      // It authorizes one recovery, not another workspace copy on each scan.
      const newResume = resumeReceipt !== undefined && resumeReceipt !== previous.resumeReceipt;
      if (!newResume && !(afterReadiness && this.#readinessWaits.has(key))) {
        if (resumeReceipt !== undefined && !previous.duplicateObserved) {
          previous.duplicateObserved = true;
          await this.deps.record({ severity: "info", code: "CURRENT_TASK_RECOVERY_DUPLICATE_SKIPPED", subsystem: "runtime",
            stage: "startupRecovery", projectId: project.id, workItemId: state.id, operationId: recovery?.attemptId ?? state.id,
            counters: { assignmentGeneration: state.assignmentGeneration } }).catch(() => undefined);
        }
        return;
      }
      this.#readinessWaits.delete(key);
      this.#runs.delete(key);
    }
    const sourceId = `runtime-recovery:${state.id}:${state.version}`;
    const defer = () => this.deps.providerWaits?.defer(project, assignment.owner.id, state.id, state.assignmentGeneration, async () => {
      if (!await this.#isCurrent(project, sourceId, state, assignment.owner.id)) return;
      const latest = this.deps.recoveryChannel ? await this.deps.recoveryChannel(project.id) : channel;
      await this.queue(project, latest, { workItemIds: new Set([state.id]) });
    });
    if (defer()) return;
    this.#activeOwners.set(key, assignment.owner.id);
    const endpointKey = await (async () => {
      try {
        await this.deps.record({ severity: "info", code: "CURRENT_TASK_RECOVERY_SELECTED", subsystem: "runtime", stage: "startupRecovery",
      projectId: project.id, workItemId: state.id, operationId: recovery?.attemptId ?? sourceId,
          counters: { assignmentGeneration: state.assignmentGeneration } });
        return await this.deps.localModelEndpoint?.(project, assignment.owner.id);
      } catch (error) { this.#activeOwners.delete(key); throw error; }
    })();
    const latestUpdate = channel?.messages.findLast(message => message.authorId === assignment.owner.id &&
      message.consultantUpdate?.workItemId === state.id && message.committedAt >= assignment.assignedAt);
    const kind = latestUpdate?.consultantUpdate?.kind;
    const terminalUpdate = latestUpdate !== undefined && (kind === "question" || kind === "blocked" || kind === "submission")
      ? { kind, committedAt: latestUpdate.committedAt } as const : undefined;
    // recover() checks isCurrent first, so authority is revalidated after any wait for a slot.
    const run = this.deps.slots.run(project.id, state.id, state.executionContract?.humanDirection === undefined ? "resume" : "immediate",
      async () => {
        if (defer()) return "providerWait" as const;
        try {
          return await executor.recover!({ projectId: project.id, targetAgentId: assignment.owner.id,
            workItem: state, ...(resumeReceipt !== undefined ? { resumeAfterPause: true } : {}),
            isCurrent: () => this.#isCurrent(project, sourceId, state, assignment.owner.id),
            ...(terminalUpdate === undefined ? {} : { terminalUpdate }) });
        } catch (error) {
          const failure = executionFailureOf(error);
          if (this.deps.providerWaits?.requireChoice(project, assignment.owner.id, state.id, state.assignmentGeneration,
              failure?.cause ?? this.deps.reasonCode(error), executionFailureProviderResetAt(failure))) return "providerWait" as const;
          throw error;
        }
      }, taskResources(endpointKey, [state.titleRef, state.descriptionRef].join("\n"), state.executionContract))
      .then(async turn => {
        // Shutdown while queued: the retained attempt is selected again on restart.
        if (turn.status === "closed") return undefined;
        if (turn.value === "providerWait") {
          this.#runs.delete(key);
          return;
        }
        const result = turn.value;
        this.#readinessWaits.delete(key);
        await this.deps.settled(project, sourceId);
        await this.deps.record({ severity: "info", code: result === undefined ? "CURRENT_TASK_RECOVERY_NOT_NEEDED" : "CURRENT_TASK_RECOVERY_CONTINUED",
          subsystem: "runtime", stage: "startupRecovery", projectId: project.id, workItemId: state.id, operationId: recovery?.attemptId ?? sourceId });
        return result;
      })
      .catch(async (error: unknown) => {
        const reasonCode = this.deps.reasonCode(error);
        if (reasonCode === "AGENT_EXECUTION_PAUSED" || /^(?:PERSISTENT_BACKEND_)?(?:CANCELLED|USER_CANCELLED|ABORTED)$/u.test(reasonCode) && await this.deps.paused?.(project.id, assignment.owner.id)) { this.#runs.delete(key); return; }
        const waitForReadiness = taskRecoveryCanWaitForReadiness(error, reasonCode);
        if (waitForReadiness) this.#readinessWaits.set(key, assignment.owner.id);
        else this.#readinessWaits.delete(key);
        await this.deps.record({ severity: "error", code: "CURRENT_TASK_RECOVERY_BLOCKED", subsystem: "runtime", stage: "startupRecovery",
          projectId: project.id, workItemId: state.id, operationId: sourceId, reasonCode, retryable: waitForReadiness });
        // A known runtime outage keeps the exact Task under its current owner;
        // a later readiness transition still owns its recovery.
        if (waitForReadiness) return;
        await this.deps.blocked({ project, state, ownerId: assignment.owner.id, sourceId, reasonCode });
      });
    void run.finally(() => { if (this.#runs.get(key)?.run === run || !this.#runs.has(key)) this.#activeOwners.delete(key); }).catch(() => undefined);
    this.#runs.set(key, { run, resumeReceipt });
    void run.catch(() => undefined);
  }

  /**
   * Reject recovery when owner, assignment generation, contract or project activation have changed. ADR-380: the Task already
   * started, so its dependency links and their state no longer gate the resume; the dependency gate is for starting.
   */
  async #isCurrent(project: RegisteredProject, sourceId: string, state: WorkItemState, ownerId: string): Promise<boolean> {
    if (!this.deps.projectActive(project) || await this.deps.paused?.(project.id, ownerId)) return false;
    const current = await this.deps.readWorkItem(project, sourceId, state.id);
    const owner = current?.assignments.findLast(value => value.active)?.owner;
    return current?.lifecycle === "IN_PROGRESS" && owner?.kind === "agent" && owner.id === ownerId &&
      (current.waitKind === undefined || current.waitKind === "NONE") && !current.reconciliationRequired &&
      current.assignmentGeneration === state.assignmentGeneration &&
      current.descriptionRef === state.descriptionRef && current.titleRef === state.titleRef && current.parentId === state.parentId &&
      current.aclSnapshotId === state.aclSnapshotId &&
      JSON.stringify(current.classification) === JSON.stringify(state.classification) &&
      JSON.stringify(current.executionContract) === JSON.stringify(state.executionContract) &&
      JSON.stringify(current.planTask) === JSON.stringify(state.planTask);
  }
}
