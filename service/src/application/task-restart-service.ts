/**
 * ADR-373: the break glass. A restart runs in phases, and nothing changes until the checks before the first
 * one pass: 1. check the Task as it is now, and resolve the dependencies its copy waits on; 2. stop its turns
 * and wait for them to end, so two subagents never share its checkout; 3. file the copy as its one successor
 * (ADR-372: journaled reservation, `supersedes` link); 4. move the Tasks that waited on it to the copy; 5.
 * tombstone it: cancelled, then closed as won't do, with its history kept; 6. start the copy. Every phase is
 * idempotent under the restart's identity. A restart cut short resumes from where it stopped, whoever asks
 * again, and one Task is restarted by one caller at a time. The Agent restarts with restart_work; the human
 * with Reset and retry.
 */
import type { RegisteredProject, WorkItemState } from "../domain/index.js";
import { spawnSubagentId, TASK_RESTART_REASON_PREFIX } from "../domain/index.js";
import type { ManagerFeatureAssignment, ManagerTurnDecision } from "../ports/index.js";
import type { ManagerJiraActivation, ManagerJiraCommandService } from "./manager-jira-command-service.js";
import type { WorkItemCommandAuthority, WorkItemService } from "./work-item-service.js";

export interface TaskRestartDependencies {
  readonly workItems: Pick<WorkItemService, "read" | "cancel" | "projectLeadClose" | "retargetDependency">;
  readonly jira: Pick<ManagerJiraCommandService, "persistPlan" | "resumeSourcePlan" | "replacementFor">;
  /** Every Task of the project, read when the restart runs, for the Tasks that wait on the restarted one. */
  readonly projectWork: (projectId: string) => Promise<readonly WorkItemState[]>;
  /** Asks the Task's running turns to stop; resolves to how many it asked. */
  readonly interrupt: (projectId: string, workItemId: string, key: string) => Promise<number>;
  /** Whether the Task still has a turn running. */
  readonly running: (projectId: string, workItemId: string) => boolean;
  /** Waits between checks that a stopped turn has ended; injected so tests never sleep. */
  readonly pause?: (milliseconds: number) => Promise<void>;
  /** Queues the copy's start, after the old Task closed. */
  readonly activate: (project: RegisteredProject, sourceId: string, activation: ManagerJiraActivation) => void;
  /**
   * ADR-374: retires the tombstone's pending notices (failures, blockers, questions) so the Agent recovers the copy, never the
   * tombstone; resolves to how many it retired. Best effort: a failure leaves the restart done.
   */
  readonly retireNotices?: (projectId: string, workItemId: string) => Promise<number>;
}

/** One restart, as the Agent or the human asked for it. */
export interface TaskRestart {
  readonly project: RegisteredProject;
  readonly state: WorkItemState;
  /** The durable identity of the restart: the copy's request, its subagent and every idempotency key derive from it. */
  readonly sourceId: string;
  /** The profile whose fresh subagent does the copy. */
  readonly profileId: string;
  readonly managerId: string;
  readonly reason: string;
  /** Who restarts: the Agent, or the human. */
  readonly authority: WorkItemCommandAuthority;
  /** The plan phase and planned task the old Task was filed under; the copy continues that phase's round. */
  readonly stageId?: string;
  readonly planTaskId?: string;
  /** ADR-385: the request the old Task's request fixed; the copy is still that request's one fix. */
  readonly fixOf?: string;
  /** Whether the Agent reviews the copy's result before it closes, as it would have reviewed the old one's. */
  readonly manualReview: boolean;
}

export interface TaskRestartResult {
  readonly workItemId: string;
  readonly replacementId: string;
  readonly ownerId: string;
  readonly requestId: string;
  /** Dependencies of the old Task that ended without completing and have no successor; the copy does not wait on them. */
  readonly droppedDependencyIds: readonly string[];
  /** What the copy waits on: each live dependency of the old Task, or the successor of one that ended. */
  readonly dependencyIds: readonly string[];
  /** Unfinished Tasks that waited on the old Task and now wait on the copy. */
  readonly retargetedDependentIds: readonly string[];
  /** Turns this call asked to stop; each had ended before the copy was filed. */
  readonly interruptedTurns: number;
}

/** ADR-373: what the human's Reset and retry did, by Task. The same request sent again reports the same restarts and does nothing more. */
export interface ProjectResetResult {
  readonly status: "reset";
  readonly restarted: readonly { readonly workItemId: string; readonly replacementId: string }[];
  /** Tasks this call could not restart; a repeated request tries none again. */
  readonly failed: readonly { readonly workItemId: string; readonly reasonCode: string }[];
  /** The Agent's turns this call stopped: only a whole-project reset's first run stops any. */
  readonly interruptedAgentTurns: number;
  /** Whether this call also restarted the Agent's side, as Retry does: only a whole-project reset's first run does. */
  readonly agentRecovery: boolean;
  /** The chat message that records the reset and wakes the Agent. */
  readonly messageId?: string;
}

/**
 * ADR-373: the note the human's Reset and retry posts in the chat, which wakes the Agent. It names what restarted and what could
 * not, each in Task order, so the same outcome always reads the same.
 */
export function projectResetNote(restarted: readonly { readonly workItemId: string; readonly title: string }[],
  failed: readonly { readonly workItemId: string; readonly title: string }[]): string {
  const quote = (entries: readonly { readonly workItemId: string; readonly title: string }[]) => {
    const ordered = [...entries].sort((left, right) => left.workItemId.localeCompare(right.workItemId));
    return ordered.slice(0, 8).map(entry => `“${entry.title}”`).join(", ") + (ordered.length > 8 ? ` and ${ordered.length - 8} more` : "");
  };
  return "Reset and retry: " + (restarted.length === 0 ? failed.length === 0 ? "no Task was stuck." : "no Task restarted."
    : `I restarted ${restarted.length === 1 ? "this stuck Task" : `these ${restarted.length} stuck Tasks`} with fresh subagents: ${quote(restarted)}. `
      + "Each copy keeps the same work and starts when the Tasks it depends on allow.")
    + (failed.length === 0 ? "" : ` ${failed.length === 1 ? "This one could not restart and stays as it is" : "These could not restart and stay as they are"}: ${quote(failed)}.`)
    + " Check where the work stands and carry on.";
}

/** A Task the break glass cannot restart now, with a stable code; nothing changed. */
export class TaskRestartError extends Error {
  constructor(readonly code: "TASK_RESTART_NOT_FOUND" | "TASK_RESTART_NOT_A_TASK" | "TASK_RESTART_ALREADY_COMPLETED" | "TASK_RESTART_UNSUPPORTED"
    | "TASK_RESTART_UNDER_REVIEW" | "TASK_RESTART_ALREADY_REPLACED" | "TASK_RESTART_TURN_STOPPING") { super(code); }
}

/** How long a restart waits for a stopped turn to end: the same bound as the human's takeover (ADR-356). */
export const TASK_RESTART_STOP_POLLS = 40, TASK_RESTART_STOP_POLL_MS = 250;
/** How often a step that met a concurrent change is read again and retried before the restart reports a conflict. */
const CONFLICT_RETRIES = 3;

const ended = (state: WorkItemState): boolean => state.lifecycle === "CLOSED" || state.lifecycle === "CANCELLED";
const completed = (state: WorkItemState): boolean => state.lifecycle === "CLOSED" && state.resolutions.at(-1)?.code === "COMPLETED";
const committed = (status: string): boolean => status === "appended" || status === "deduplicated";
/** Whether `state` waits on `workItemId` through a dependency of its own. */
const waitsOn = (state: WorkItemState, workItemId: string): boolean =>
  state.links.some(link => link.kind === "depends_on" && link.sourceId === state.id && link.targetId === workItemId);

/** The text of a `title:`/`description:` reference. */
function refText(reference: string, fallback: string): string {
  const separator = reference.indexOf(":");
  const value = (separator >= 0 ? reference.slice(separator + 1) : reference).trim();
  return value === "" ? fallback : value;
}

/**
 * ADR-373: the Tasks that waited on `fromId` wait on its successor `toId` instead, so none is left waiting on a tombstone. A
 * Task changed meanwhile is read again and retried; the move is idempotent under `key`. Resolves to the unfinished Tasks that
 * now wait on `toId`.
 */
export async function moveWaitingTasks(dependencies: Pick<TaskRestartDependencies, "workItems" | "projectWork">, input: {
  readonly projectId: string; readonly fromId: string; readonly toId: string; readonly key: string; readonly authority: WorkItemCommandAuthority;
}): Promise<readonly string[]> {
  for (const candidate of await dependencies.projectWork(input.projectId)) {
    if (candidate.id === input.toId || candidate.projectId !== input.projectId || ended(candidate) || !waitsOn(candidate, input.fromId)) continue;
    const key = `${input.key}:${candidate.id}`;
    for (let attempt = 1, current: WorkItemState | undefined = candidate; ; attempt++) {
      const result = await dependencies.workItems.retargetDependency({ workItemId: current.id, expectedVersion: current.version,
        idempotencyKey: key, idempotencyFingerprint: key, fromId: input.fromId, toId: input.toId }, input.authority);
      if (committed(result.append.status)) break;
      if (result.append.status !== "versionConflict" || attempt >= CONFLICT_RETRIES) throw new Error("TASK_RESTART_DEPENDENT_CONFLICT");
      current = await dependencies.workItems.read(candidate.id, input.authority);
      if (current === undefined || ended(current) || !waitsOn(current, input.fromId)) break;
    }
  }
  return (await dependencies.projectWork(input.projectId))
    .filter(state => state.projectId === input.projectId && state.id !== input.toId && !ended(state) && waitsOn(state, input.toId))
    .map(({ id }) => id);
}

/** Restarts stuck Tasks as fresh copies; Orchestra restarts only what the Agent or the human names. */
export class TaskRestartService {
  /** The restart running for each Task, so a second caller waits for it and then finds its successor. */
  readonly #running = new Map<string, Promise<unknown>>();

  constructor(private readonly dependencies: TaskRestartDependencies) {}

  /**
   * Why a Task cannot be restarted, or undefined when it can. Completed work stays finished; a result waiting for review is
   * decided with accept_work or request_changes; a chatroom round, a research run or a review Task keeps its own lifecycle,
   * so it is stopped and filed again instead.
   */
  static refusal(state: WorkItemState): TaskRestartError["code"] | undefined {
    const contract = state.executionContract;
    if (contract === undefined || state.planTask === undefined || state.kind === "epic" || state.kind === "feature") return "TASK_RESTART_NOT_A_TASK";
    if (completed(state)) return "TASK_RESTART_ALREADY_COMPLETED";
    if (state.lifecycle === "VERIFYING" || state.lifecycle === "RESOLVED") return "TASK_RESTART_UNDER_REVIEW";
    if (contract.deliberation !== undefined || contract.research !== undefined || contract.reviewTask !== undefined) return "TASK_RESTART_UNSUPPORTED";
    return undefined;
  }

  /**
   * Whether Reset and retry restarts this Task: it works or holds a turn, waits on a recovery or a decision, or can never start
   * because a Task it depends on ended without completing. Finished work and results waiting for review stay as they are.
   */
  static stuck(state: WorkItemState, read: (workItemId: string) => WorkItemState | undefined): boolean {
    if (TaskRestartService.refusal(state) !== undefined || ended(state)) return false;
    if (state.lifecycle === "IN_PROGRESS" || state.reconciliationRequired || state.waitKind !== "NONE") return true;
    return state.lifecycle === "CLAIMED" && state.links.some(link => {
      const dependency = link.kind === "depends_on" && link.hard ? read(link.targetId) : undefined;
      return dependency !== undefined && ended(dependency) && !completed(dependency);
    });
  }

  /** Restart one Task through every phase; one caller at a time per Task, and a replay or a resumed restart repeats nothing done. */
  restart(input: TaskRestart): Promise<TaskRestartResult> {
    const key = `${input.project.id}\0${input.state.id}`;
    const run = (this.#running.get(key) ?? Promise.resolve()).then(() => this.#restart(input), () => this.#restart(input));
    const settled = run.then(() => undefined, () => undefined);
    this.#running.set(key, settled);
    void settled.then(() => { if (this.#running.get(key) === settled) this.#running.delete(key); });
    return run;
  }

  async #restart(input: TaskRestart): Promise<TaskRestartResult> {
    const { project, authority } = input;
    // Phase 1: the Task as it is now, not as the caller last saw it, and every refusal before anything changes.
    const state = await this.dependencies.workItems.read(input.state.id, authority);
    if (state === undefined || state.projectId !== project.id) throw new TaskRestartError("TASK_RESTART_NOT_FOUND");
    const refusal = TaskRestartService.refusal(state);
    if (refusal !== undefined) throw new TaskRestartError(refusal);
    // ADR-372 keeps one successor per retired Task. A restart cut short resumes under its own identity, whoever asks again;
    // a Task already tombstoned, or replaced with delegate_work(replaces), points to its successor instead.
    const prior = await this.dependencies.jira.replacementFor({ tenantId: authority.tenantId, projectId: project.id, workItemId: state.id });
    let sourceId = input.sourceId;
    if (prior !== undefined && prior.sourceId !== sourceId) {
      if (!prior.restart || state.lifecycle === "CLOSED") throw new TaskRestartError("TASK_RESTART_ALREADY_REPLACED");
      sourceId = prior.sourceId;
    }
    const contract = state.executionContract!;
    const { live, dropped } = await this.#dependencies(project.id, state, authority);
    // Phase 2: stop the old execution and wait for it to end before anything is filed for the copy.
    const interruptedTurns = await this.#stop(project.id, state, sourceId);
    // Phase 3: the copy, reserved in the command journal as the old Task's one successor and linked by `supersedes`.
    const title = refText(state.titleRef, state.key);
    const description = refText(state.descriptionRef, title);
    const feature: ManagerFeatureAssignment = {
      clientRef: "restart",
      agentId: spawnSubagentId(input.profileId, "delegation", sourceId, "restart"),
      kind: state.kind as ManagerFeatureAssignment["kind"],
      action: contract.action,
      ...(contract.designSkill === undefined ? {} : { designSkill: contract.designSkill }),
      ...(contract.helperProfileIds === undefined ? {} : { helperProfileIds: [...contract.helperProfileIds] }),
      ...(contract.reviewedAssets === undefined ? {} : { reviewedAssets: structuredClone(contract.reviewedAssets) }),
      ...(contract.artifactPolicy === undefined ? {} : { artifactPolicy: contract.artifactPolicy }),
      ...(contract.previewOperationBudget === undefined ? {} : { previewOperationBudget: contract.previewOperationBudget }),
      // The same Git contract keeps the request's shared checkout, so the copy continues from the work already there (ADR-290).
      ...(contract.git === undefined ? {} : { git: structuredClone(contract.git) }),
      ...(contract.githubOperations === undefined ? {} : { githubOperations: structuredClone(contract.githubOperations) }),
      ...(contract.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(contract.gitUpstreamRefresh) }),
      ...(contract.remoteExecution === undefined ? {} : { remoteExecution: structuredClone(contract.remoteExecution) }),
      title,
      description,
      acceptanceCriteria: [...contract.acceptanceCriteria],
      evidenceRequirements: [...contract.evidenceRequirements],
      stopCondition: contract.stopCondition,
      requirementRefs: ["REQ-1"],
      ...(live.length === 0 ? {} : { taskDependencyWorkItemIds: live }),
      ...(input.stageId !== undefined && input.planTaskId !== undefined ? { planTaskId: input.planTaskId } : {}),
    };
    const decision: Extract<ManagerTurnDecision, { kind: "projectWork" }> = {
      kind: "projectWork", intent: description, reply: `Restarted: ${title}`,
      iteration: { title: `Restart: ${title}`.slice(0, 256), description },
      // The old Task's round is still open, so the copy continues it rather than starting another (ADR-326).
      ...(input.stageId === undefined ? {} : { stageId: input.stageId, continuesRound: true }),
      ...(input.fixOf === undefined ? {} : { fixOf: input.fixOf }),
      features: [feature],
      requirements: { desiredOutcome: description, assumptions: [], openQuestions: [],
        requirements: [{ clientRef: "REQ-1", text: description, priority: "P1", priorityRationale: `Restarts ${state.key}: ${input.reason}`.slice(0, 1000) }] },
    };
    // Human-directed work stays the human's: its copy keeps their direction and completion policy (ADR-171).
    const humanDirection = contract.humanDirection === undefined ? undefined : { ...contract.humanDirection, sourceMessageId: sourceId };
    // A restart already persisted resumes exactly as it was filed; otherwise the copy is filed now.
    const plan = await this.dependencies.jira.resumeSourcePlan({ tenantId: authority.tenantId, projectId: project.id, sourceMessageId: sourceId, authority })
      ?? await this.dependencies.jira.persistPlan({ tenantId: authority.tenantId, projectId: project.id, sourceMessageId: sourceId,
      replaces: { workItemId: state.id, expectedVersion: state.version, restart: true },
      managerId: input.managerId, decision, authority, attachments: new Map(),
      ...(humanDirection === undefined ? { executionPolicy: "orchestra-owner-submission-v1" as const, manualReviewTaskRefs: input.manualReview ? ["restart"] : [] }
        : { humanDirection }) }).catch((error: unknown) => {
        // Another caller reserved the Task's successor first (an authored replacement); this restart files nothing.
        throw (error as { orchestraReasonCode?: unknown }).orchestraReasonCode === "MANAGER_JIRA_REPLACEMENT_EXISTS"
          ? new TaskRestartError("TASK_RESTART_ALREADY_REPLACED") : error;
      });
    const replacementId = plan.taskIds[0];
    if (replacementId === undefined) throw new Error("TASK_RESTART_COPY_MISSING");
    // Phase 4: the Tasks that waited on the old one wait on the copy before the old one closes, so none is ever left unable to start.
    const retargetedDependentIds = await moveWaitingTasks(this.dependencies, { projectId: project.id, fromId: state.id, toId: replacementId,
      key: `restart-retarget:${sourceId}`, authority });
    // Phase 5: the tombstone. Its turns have ended and the copy takes over its contract and checkout, so its effects are the copy's.
    await this.#tombstone(state.id, sourceId, input.reason, authority);
    // ADR-374: the copy's steps start over, and nothing pending points the Agent at the tombstone.
    await this.dependencies.retireNotices?.(project.id, state.id).catch(() => 0);
    // Phase 6: start the copy.
    for (const activation of plan.activations) this.dependencies.activate(project, sourceId, activation);
    const copy = await this.dependencies.workItems.read(replacementId, authority);
    return { workItemId: state.id, replacementId, ownerId: copy?.assignments.findLast(({ active }) => active)?.owner.id ?? feature.agentId,
      requestId: plan.requestId, retargetedDependentIds, interruptedTurns, droppedDependencyIds: dropped,
      dependencyIds: copy?.links.filter(link => link.kind === "depends_on" && link.hard && link.sourceId === replacementId).map(link => link.targetId) ?? live };
  }

  /** The copy's dependencies: each hard dependency that can still complete, the latest successor of one that ended, else none. */
  async #dependencies(projectId: string, state: WorkItemState, authority: WorkItemCommandAuthority) {
    const live: string[] = [], dropped: string[] = [];
    for (const link of state.links) {
      if (link.kind !== "depends_on" || !link.hard || link.sourceId !== state.id) continue;
      const current = await this.#standIn(projectId, link.targetId, authority);
      if (current === undefined) dropped.push(link.targetId);
      else if (!live.includes(current)) live.push(current);
    }
    return { live, dropped };
  }

  /** The Task a dependency now stands for: itself while it can still complete or once it completed, else its latest successor. */
  async #standIn(projectId: string, workItemId: string, authority: WorkItemCommandAuthority): Promise<string | undefined> {
    const seen = new Set<string>();
    for (let id: string | undefined = workItemId; id !== undefined && !seen.has(id);) {
      seen.add(id);
      const dependency = await this.dependencies.workItems.read(id, authority);
      if (dependency === undefined) return undefined;
      if (!ended(dependency) || completed(dependency)) return id;
      id = (await this.dependencies.jira.replacementFor({ tenantId: authority.tenantId, projectId, workItemId: id }))?.workItemIds[0];
    }
    return undefined;
  }

  /** Ask the Task's turns to stop, then wait until none runs; a turn that does not end in time refuses the restart, changing nothing else. */
  async #stop(projectId: string, state: WorkItemState, sourceId: string): Promise<number> {
    const running = () => this.dependencies.running(projectId, state.id);
    if (ended(state) && !running()) return 0;
    const asked = await this.dependencies.interrupt(projectId, state.id, `restart:${sourceId}`).catch(() => 0);
    for (let poll = 0; poll < TASK_RESTART_STOP_POLLS && running(); poll++) {
      await (this.dependencies.pause ?? (() => Promise.resolve()))(TASK_RESTART_STOP_POLL_MS);
    }
    if (running()) throw new TaskRestartError("TASK_RESTART_TURN_STOPPING");
    return asked;
  }

  /** Cancel the old Task, then close it as won't do; a step that met a concurrent change is read again and retried. */
  async #tombstone(workItemId: string, sourceId: string, reason: string, authority: WorkItemCommandAuthority): Promise<void> {
    // At most a cancel and a close, each retried after a concurrent change.
    for (let step = 0, conflicts = 0; step < 2 + CONFLICT_RETRIES; step++) {
      const current = await this.dependencies.workItems.read(workItemId, authority);
      if (current === undefined) throw new Error("TASK_RESTART_TOMBSTONE_MISSING");
      if (current.lifecycle === "CLOSED") return;
      const cancelled = current.lifecycle === "CANCELLED";
      const key = `${cancelled ? "restart-close" : "restart-cancel"}:${sourceId}:${workItemId}`;
      const result = cancelled
        // ADR-374: the close reason marks the restart, so the copy's line counts the Agent's restarts.
        ? await this.dependencies.workItems.projectLeadClose({ workItemId, expectedVersion: current.version, idempotencyKey: key,
          idempotencyFingerprint: key, downstreamAcknowledged: true, reasonRef: `${TASK_RESTART_REASON_PREFIX}${sourceId}:${reason}`.slice(0, 2000) }, authority)
        : await this.dependencies.workItems.cancel({ workItemId, expectedVersion: current.version, idempotencyKey: key,
          idempotencyFingerprint: key, effectsReconciled: true }, authority);
      if (committed(result.append.status)) continue;
      if (result.append.status !== "versionConflict" || ++conflicts >= CONFLICT_RETRIES) throw new Error("TASK_RESTART_TOMBSTONE_CONFLICT");
    }
    throw new Error("TASK_RESTART_TOMBSTONE_CONFLICT");
  }
}
