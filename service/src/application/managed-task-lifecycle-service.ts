/** Reconcile work enrolled in a persisted completion policy: settle owner submissions, close eligible parents and start declared successful dependencies. Exact owners and explicit review/human policies remain fenced. */
import { compareStarts, projectTaskRanks, type StartRank } from "./task-scheduling.js";
import { completedTaskDependency, type TaskGitContract, type WorkItemState } from "../domain/index.js";
import type { WorkItemCommandAuthority, WorkItemService } from "./work-item-service.js";
import type { ManagerJiraCommandService, ManagerJiraActivation } from "./manager-jira-command-service.js";
import type { TaskResultMergeOutcome } from "./task-result-merge.js";

export interface ManagedTaskLifecycleDependencies {
  readonly workItems: Pick<WorkItemService, "read" | "completeManagedSubmission" | "projectLeadClose">;
  readonly jira: Pick<ManagerJiraCommandService, "automatedWorkGroups" | "startAssignedFeature" | "activationForHandover">;
  readonly validate: () => Promise<void>;
  readonly authority: (sourceId: string) => WorkItemCommandAuthority;
  readonly activate: (sourceId: string, activation: ManagerJiraActivation) => void;
  readonly activationState: (state: WorkItemState) => Promise<"notStarted" | "other">;
  readonly ready: (agentId: string) => boolean;
  readonly projectWork: () => Promise<readonly WorkItemState[]>;
  readonly refreshRanks?: (ranks: ReadonlyMap<string, StartRank>) => void;
  readonly failed: (state: WorkItemState, error: unknown) => Promise<void>;
  /**
   * ADR-279: this pass ended the last open Task of a request with at least two
   * Tasks. The handler records one join fact for the Agent; it advances no work.
   */
  readonly requestSettled?: (group: { readonly sourceMessageId: string }, tasks: readonly WorkItemState[]) => Promise<void>;
  /**
   * ADR-326: this pass finished Tasks of a request whose other Tasks still work, so subagent
   * slots are free. The handler records one fact that wakes the Agent to start independent
   * work instead of waiting for the whole request; it advances no work. The request's last
   * Task wakes the Agent through its join instead. ADR-398: the handler skips the wake when
   * queued Tasks take every slot the finished ones free.
   */
  readonly taskSettled?: (group: { readonly sourceMessageId: string }, finished: readonly WorkItemState[],
    working: readonly WorkItemState[]) => Promise<void>;
  /**
   * ADR-283: the Git starting point for a dependent Task whose declared dependencies
   * all completed. Undefined keeps the authored contract unchanged.
   */
  /** ADR-291/356: whether the Agent reviews a request's results together (while subagents do the work). */
  readonly batchReview?: () => boolean;
  /**
   * ADR-356: whether a Task has not started because a result it depends on waits for review outside a
   * shared checkout. Such a Task is waiting, not working, so it keeps no check-in going.
   */
  readonly waitsForReview?: (state: WorkItemState, read: (workItemId: string) => WorkItemState | undefined) => boolean;
  /** ADR-291: whether a dependency lets dependents start; defaults to closed as completed. */
  readonly dependencyReady?: (dependency: WorkItemState, dependent: WorkItemState) => boolean;
  readonly dependencyGit?: (state: WorkItemState, dependencies: readonly WorkItemState[]) => Promise<TaskGitContract | undefined>;
  /**
   * ADR-300: merge a settled result's changes into the project branch before its Task
   * closes. A blocked merge keeps the Task submitted and reaches the Agent as a failure.
   */
  readonly mergeResult?: (state: WorkItemState) => Promise<TaskResultMergeOutcome>;
}

/** A settled result whose changes did not merge; its Task stays submitted for the Agent. */
export class TaskResultMergeBlockedError extends Error {
  readonly mergeReasonCode: string;
  readonly detail?: string;
  /** ADR-344: `detail` names the checks that failed and how their output ends. */
  constructor(readonly outcome: Extract<TaskResultMergeOutcome, { readonly status: "blocked" }>) {
    super("TASK_RESULT_MERGE_BLOCKED");
    this.mergeReasonCode = outcome.reasonCode;
    if (outcome.detail !== undefined) this.detail = outcome.detail;
  }
}

/** ADR-373: a Task that never started cannot start, because Tasks it depends on ended without completing. The Agent decides what next. */
export class TaskDependencyEndedError extends Error {
  constructor(readonly dependencyIds: readonly string[]) { super("TASK_DEPENDENCY_ENDED"); }
}

/** ADR-279/292: every Agent-filed request, even a one-Task one, ends with one join turn so the Agent reports its outcome. */
export const REQUEST_JOIN_MINIMUM_TASKS = 1;

/** The durable completion policy enrolls work, independently of the authoring interface (ADR-207). */
export class ManagedTaskLifecycleService {
  /** Inject durable work reads/commands and addressed activation without adding assignment selection. */
  constructor(private readonly dependencies: ManagedTaskLifecycleDependencies) {}

  /**
   * Retry bounded optimistic/storage races from fresh durable state, then deliver remaining failures through the supplied handler.
   * `submittedWorkItemId` names the Task whose owner just submitted: the submission may have closed it already (ADR-271) or,
   * with batched review, left it waiting for the Agent (ADR-291). Either way it finished just now (ADR-326).
   */
  async reconcile(tenantId: string, projectId: string, managerId: string, submittedWorkItemId?: string): Promise<ReadonlySet<string>> {
    // Re-read durable state on a bounded retry. Never ask the Manager to repair an
    // optimistic-version race, and never replay successful external operations.
    for (let attempt = 0; ; attempt++) {
      const failures = new Map<string, { state: WorkItemState; error: unknown }>();
      const settled = await this.reconcileOnce(tenantId, projectId, managerId,
        async (state, error) => { failures.set(state.id, { state, error }); }, submittedWorkItemId);
      if (attempt < 2 && [...failures.values()].some(({ error }) => retryableLifecycleFailure(error))) continue;
      for (const { state, error } of failures.values()) await this.dependencies.failed(state, error);
      return settled;
    }
  }

  /** Reconcile this manager’s enrolled groups in settlement, parent closure and dependency-start order, rereading children and Tasks before dependent changes. */
  private async reconcileOnce(tenantId: string, projectId: string, managerId: string,
    failed: ManagedTaskLifecycleDependencies["failed"], submittedWorkItemId?: string): Promise<ReadonlySet<string>> {
    const settled = new Set<string>();
    const revisit: Array<() => Promise<void>> = [];
    const groups = (await this.dependencies.jira.automatedWorkGroups({ tenantId, projectId }))
      .filter(group => group.managerId === managerId);
    if (groups.length === 0) return settled;
    // Historical requests vastly outnumber live ones. Classify them once per
    // pass, never using this projection to authorize a write or a new wake-up.
    const observed = await this.dependencies.projectWork();
    const byId = new Map(observed.filter(state => state.projectId === projectId).map(state => [state.id, state]));
    let ranks = projectTaskRanks(projectId, observed);
    this.dependencies.refreshRanks?.(ranks);
    const rank = (state: WorkItemState) => ({ ...ranks.get(state.id), priority: state.priority });
    const subjects = (work: readonly WorkItemState[]) => new Set(work.filter(state => state.projectId === projectId &&
      !["CLOSED", "CANCELLED"].includes(state.lifecycle)).flatMap(state => {
        const review = state.executionContract?.reviewTask;
        return review?.kind === "consolidatedReview" ? [review.subjectWorkItemId] : [];
      }));
    const observedSubjects = subjects(observed);
    for (const group of groups) {
      const canSettle = (state: WorkItemState, reviewSubjects: ReadonlySet<string>) =>
        state.kind !== "epic" && state.kind !== "feature" && state.kind !== "approval" &&
        !state.executionContract?.humanDirection && !state.executionContract?.reviewTask && !state.reconciliationRequired &&
        !reviewSubjects.has(state.id) && !group.manualWorkItemIds.includes(state.id);
      // A just-submitted owner result can already be closed but still owes its
      // request a join. Missing, cancelled, reopened and mixed groups also take
      // the normal path with fresh authoritative reads and review checks.
      if (group.workItemIds.every(id => {
        const item = byId.get(id);
        return item && id !== submittedWorkItemId &&
          (item.kind === "epic" || item.kind === "feature" || item.lifecycle === "CLOSED");
      })) {
        for (const id of group.workItemIds) {
          const item = byId.get(id)!;
          if (canSettle(item, observedSubjects) && completedTaskDependency(item)) settled.add(id);
        }
        continue;
      }
      const authority = this.dependencies.authority(group.sourceMessageId);
      const states: WorkItemState[] = [];
      for (const id of group.workItemIds) {
        const state = await this.dependencies.workItems.read(id, authority);
        if (state?.projectId === projectId) states.push(state);
      }
      const reviewSubjects = subjects(await this.dependencies.projectWork());
      const tasks = states.filter(state => state.kind !== "epic" && state.kind !== "feature");
      // ADR-279: only a transition made by this pass, or by the owner submission that started it,
      // can end a request, so older settled requests never produce a join turn after an upgrade or restart.
      let ended = false;
      // ADR-326: Tasks whose owners finished in this pass; a cancellation is the Agent's own decision. A deliberation
      // (chatroom) keeps its own grouped delivery (PM-132), so a participant's result never counts.
      const finished: WorkItemState[] = [];
      const deliberation = (state: WorkItemState) => state.executionContract?.deliberation !== undefined;
      for (let state of tasks) {
        if (state.lifecycle === "CANCELLED" && !state.executionContract?.humanDirection) {
          try {
            await this.dependencies.validate();
            const key = `managed-cancel:${state.id}:${state.version}`;
            const result = await this.dependencies.workItems.projectLeadClose({ workItemId: state.id, expectedVersion: state.version,
              idempotencyKey: key, idempotencyFingerprint: key, downstreamAcknowledged: true, reasonRef: group.sourceMessageId }, authority);
            requireAppend(result.append.status, "MANAGED_CANCELLATION_VERSION_CONFLICT");
            state = (await this.dependencies.workItems.read(state.id, authority))!;
            byId.set(state.id, state);
            ended = true;
          } catch (error) { await failed(state, error); continue; }
        }
        if (!canSettle(state, reviewSubjects)) continue;
        if (state.lifecycle === "VERIFYING") {
          try {
          await this.dependencies.validate();
          const merge = await this.dependencies.mergeResult?.(state);
          // ADR-344: the project's checks still run on this result; it settles when they end.
          if (merge?.status === "waiting") continue;
          if (merge?.status === "blocked") throw new TaskResultMergeBlockedError(merge);
          if (merge !== undefined) await this.dependencies.validate();
          const key = `managed-submit:${state.id}:${state.version}`;
          const result = await this.dependencies.workItems.completeManagedSubmission({ workItemId: state.id,
            expectedVersion: state.version, idempotencyKey: key, idempotencyFingerprint: key,
            policyRef: group.sourceMessageId }, authority);
          requireAppend(result.append.status, "MANAGED_SUBMISSION_VERSION_CONFLICT");
          state = (await this.dependencies.workItems.read(state.id, authority))!;
          byId.set(state.id, state);
          // Deliberation has its own delivery whether closure happened in
          // this pass or the owner had already closed it before the pass.
          if (!deliberation(state)) { ended = true; finished.push(state); }
          } catch (error) { await failed(state, error); continue; }
        }
        if (completedTaskDependency(state)) settled.add(state.id);
      }
      // ADR-291: with batched review, a result waiting for the Agent's review also counts as done working.
      const awaitsReview = (state: WorkItemState | undefined) => this.dependencies.batchReview?.() === true &&
        state?.lifecycle === "VERIFYING" && group.manualWorkItemIds.includes(state.id);
      // ADR-373: a Task that can never start, because a Task it depends on ended without completing, is not working either.
      const endedDependencies = async (state: WorkItemState | undefined): Promise<readonly string[]> => {
        if (state?.lifecycle !== "CLAIMED") return [];
        const ids = state.links.filter(link => link.kind === "depends_on" && link.hard).map(link => link.targetId);
        const dependencies = await Promise.all(ids.map(id => this.dependencies.workItems.read(id, authority)));
        return dependencies.filter((dependency): dependency is WorkItemState => endedWithoutCompleting(dependency)).map(({ id }) => id);
      };
      const stranded = new Set<string>();
      /** Mark the request's never-started Tasks that cannot start: directly, or because they wait on one that cannot. */
      const markStranded = async (current: readonly (WorkItemState | undefined)[]): Promise<void> => {
        const unstarted = current.filter((state): state is WorkItemState => state?.lifecycle === "CLAIMED");
        for (const state of unstarted) if ((await endedDependencies(state)).length > 0) stranded.add(state.id);
        for (let grew = true; grew;) {
          grew = false;
          for (const state of unstarted) {
            if (stranded.has(state.id) || !state.links.some(link => link.kind === "depends_on" && link.hard && stranded.has(link.targetId))) continue;
            stranded.add(state.id);
            grew = true;
          }
        }
      };
      const done = (state: WorkItemState | undefined) => state?.lifecycle === "CLOSED" || state?.lifecycle === "CANCELLED" || awaitsReview(state) ||
        (state !== undefined && stranded.has(state.id));
      // ADR-326: the owner's submission that started this pass finished its Task too. A routine one closed
      // it already (ADR-271); with batched review it waits for the Agent's review (ADR-291).
      const submitted = tasks.find(({ id }) => id === submittedWorkItemId);
      if (submitted !== undefined && !deliberation(submitted) && !finished.some(({ id }) => id === submitted.id)) {
        if (submitted.lifecycle === "CLOSED") { finished.push(submitted); ended = true; }
        else if (awaitsReview(submitted)) finished.push(submitted);
      }
      if (ended && this.dependencies.requestSettled !== undefined && tasks.length >= REQUEST_JOIN_MINIMUM_TASKS) {
        const current = await Promise.all(tasks.map(task => this.dependencies.workItems.read(task.id, authority)));
        await markStranded(current);
        if (current.every(done)) {
          // The join is information only; failing to record it never fails settlement.
          try {
            await this.dependencies.validate();
            await this.dependencies.requestSettled(group, current as WorkItemState[]);
          } catch { /* The handler reports its own failure. */ }
        }
      }
      if (ended) {
        ranks = projectTaskRanks(projectId, [...byId.values()]);
        this.dependencies.refreshRanks?.(ranks);
      }
      // Only the dispatch pass is ranked. Settlement, joins and durable receipts keep their order.
      const dispatch = async (task: WorkItemState, recheck = false): Promise<void> => {
        const state = await this.dependencies.workItems.read(task.id, authority);
        if (recheck && (state?.lifecycle !== "CLAIMED" || state.version !== task.version)) return;
        const contract = state?.executionContract;
        const owner = state?.assignments.findLast(assignment => assignment.active)?.owner;
        if (!state || (state.lifecycle !== "CLAIMED" && state.lifecycle !== "IN_PROGRESS") ||
            !contract || contract.humanDirection || contract.reviewTask || state.reconciliationRequired ||
            owner?.kind !== "agent" || !this.dependencies.ready(owner.id) || state.waitKind !== "NONE") return;
        const dependencyIds = state.links.filter(link => link.kind === "depends_on" && link.hard).map(link => link.targetId);
        const dependencies = await Promise.all(dependencyIds.map(id => this.dependencies.workItems.read(id, authority)));
        if (!dependencies.every(dependency => dependency?.projectId === projectId &&
          (this.dependencies.dependencyReady?.(dependency, state) ?? completedTaskDependency(dependency)))) {
          // ADR-373: tell the Agent once, by the failure handler, about a Task whose dependency ended without completing.
          const endedIds = state.lifecycle === "CLAIMED" ? dependencies.filter((dependency): dependency is WorkItemState =>
            endedWithoutCompleting(dependency)).map(({ id }) => id) : [];
          if (endedIds.length > 0) {
            stranded.add(state.id);
            await failed(state, new TaskDependencyEndedError(endedIds));
          } else if (!recheck && state.lifecycle === "CLAIMED") {
            // A restart can move an older request's dependencies to a newer request.
            // Revisit only claims whose prerequisites settle later in this pass.
            const pending = dependencies.flatMap(item => item?.lifecycle === "VERIFYING" ? [item.id] : []);
            if (pending.length) revisit.push(async () => {
              if (pending.some(id => settled.has(id))) await dispatch(state, true);
            });
          }
          return;
        }
        try {
        await this.dependencies.validate();
        if (state.lifecycle === "CLAIMED") {
          const git = contract.git === undefined || dependencyIds.length === 0 ? undefined
            : await this.dependencies.dependencyGit?.(state, dependencies as WorkItemState[]);
          const result = await this.dependencies.jira.startAssignedFeature({ tenantId, projectId, sourceMessageId: group.sourceMessageId, managerId,
            state, authority, ...(this.dependencies.dependencyReady === undefined ? {} : { dependencyReady: this.dependencies.dependencyReady }),
            action: { ...contract, ...(git === undefined ? {} : { git }), clientRef: `ready:${state.id}`, action: "start", taskAction: contract.action,
              kind: state.kind as Exclude<WorkItemState["kind"], "epic" | "feature">, workItemId: state.id, expectedVersion: state.version,
              agentId: owner.id, dependencyWorkItemIds: dependencyIds, reason: "Recorded dependencies completed." } });
          this.dependencies.activate(group.sourceMessageId, { ...result.activation, rank: rank(state) });
        } else if (state.lifecycle === "IN_PROGRESS" && await this.dependencies.activationState(state) === "notStarted") {
          // Crash after durable start, before dispatch: reconstruct only an attempt that never ran.
          const activation = await this.dependencies.jira.activationForHandover({ tenantId, projectId, sourceMessageId: group.sourceMessageId,
            managerId, state, targetAgentId: owner.id, kind: state.kind as Exclude<WorkItemState["kind"], "epic" | "feature">,
            taskAction: contract.action, acceptanceCriteria: contract.acceptanceCriteria, evidenceRequirements: contract.evidenceRequirements,
            stopCondition: contract.stopCondition, authority });
          if (activation) this.dependencies.activate(group.sourceMessageId, { ...activation, rank: rank(state) });
        }
        } catch (error) { await failed(state, error); }
      };
      for (const task of [...tasks].sort((a, b) => compareStarts(rank(a), rank(b)))) await dispatch(task);
      // ADR-326: after ready dependents start, a request that still works wakes the Agent once for
      // what finished, so free subagent slots get independent work instead of waiting for the rest.
      if (finished.length > 0 && this.dependencies.taskSettled !== undefined) {
        const current = (await Promise.all(tasks.map(task => this.dependencies.workItems.read(task.id, authority))))
          .filter((state): state is WorkItemState => state !== undefined);
        const read = (workItemId: string) => current.find(({ id }) => id === workItemId);
        const waits = (state: WorkItemState, from = read) => this.dependencies.waitsForReview?.(state, from) === true;
        await markStranded(current);
        // ADR-356: a result some Task cannot start without wakes the Agent's review at once, which serves as its check-in,
        // and a Task waiting for such a result is not working.
        const checkIn = finished.filter(({ id: resultId }) => {
          const result = read(resultId);
          return result === undefined || !current.some(state => waits(state, id => id === resultId ? result : undefined));
        });
        const working = current.filter(state => !done(state) && !waits(state));
        if (checkIn.length > 0 && working.length > 0) {
          // The wake is information only; failing to record it never fails settlement.
          try {
            await this.dependencies.validate();
            await this.dependencies.taskSettled(group, checkIn, working);
          } catch { /* The handler reports its own failure. */ }
        }
      }
    }
    for (const recheck of revisit) await recheck();
    return settled;
  }
}

/** ADR-373: cancelled work, or work closed any other way than completed, never lets its dependents start. */
function endedWithoutCompleting(state: WorkItemState | undefined): boolean {
  return state !== undefined && (state.lifecycle === "CANCELLED" || state.lifecycle === "CLOSED" && !completedTaskDependency(state));
}


/** Accept durable append or deduplicated replay, preserving version races as retryable symbolic conflicts. */
function requireAppend(status: string, conflict: string): void {
  if (["appended", "deduplicated"].includes(status)) return;
  throw new Error(status === "versionConflict" ? conflict : "MANAGED_LIFECYCLE_APPEND_REJECTED");
}

const RETRYABLE_LIFECYCLE_FAILURES = new Set(["MANAGED_SUBMISSION_VERSION_CONFLICT",
  "MANAGED_CANCELLATION_VERSION_CONFLICT", "MANAGER_JIRA_VERSION_CONFLICT", "SQLITE_BUSY", "SQLITE_LOCKED", "PROJECT_GIT_OPERATION_BUSY"]);

/** Recognize explicit lifecycle races and SQLite busy/locked conditions; unrelated failures are reported without retry. */
function retryableLifecycleFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as { code?: string; message?: string; errcode?: number };
  return RETRYABLE_LIFECYCLE_FAILURES.has(failure.code ?? "") || RETRYABLE_LIFECYCLE_FAILURES.has(failure.message ?? "") ||
    failure.code === "ERR_SQLITE_ERROR" && typeof failure.errcode === "number" && [5, 6].includes(failure.errcode & 0xff);
}
