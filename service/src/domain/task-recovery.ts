/**
 * ADR-374: the steps that get a stalled Task moving again, in order. Orchestra names the next one; the Agent
 * takes it. Orchestra's own bookkeeping never refuses a step: a choice it would not have made is a warning.
 * The limits guard against a subagent failing again and again, and once every step is used up the human
 * decides. Pure. 1. retry: the same subagent, while it has retries left; 2. handover: a fresh subagent, while
 * takeovers are left, profiles of models that have not failed the Task first; 3. agentRescue: once, a fresh
 * subagent of the Agent, which the human allows (ADR-358); 4. restart: a fresh copy of the Task; on the copy
 * every step starts over; 5. human: the human chooses how to go on.
 */
import type { AdjustableLimitsPort } from "./adjustable-limits.js";
import type { ProjectTeam } from "./project-registry.js";
import type { WorkItemLink, WorkItemResolution } from "./work-item.js";
import { agentRescue, isAgentAssignableProfile, resolveTeamAgent, subagentModel, subagentProfileId, subagentsDoTheWork, triedModels,
  type TaskOwnership } from "./subagent.js";

/** A new assignment fences stale turns after login, even for direct Tasks without an activation journal. */
export function isSignInContinuation(responsibilityAssignmentId: string): boolean {
  return responsibilityAssignmentId.startsWith("responsibility:sign-in:human-provider-retry:");
}

/** The human-set bounds of the steps (ADR-327): retries of one subagent, fresh-subagent takeovers, and the Agent's restarts of one Task. */
export interface TaskRecoveryLimits {
  readonly retries: number;
  readonly takeovers: number;
  readonly restarts: number;
}

/** The recovery bounds in force, read from the human-set limits. */
export function taskRecoveryLimits(limits: AdjustableLimitsPort): TaskRecoveryLimits {
  return { retries: limits.value("taskRetries"), takeovers: limits.value("taskTakeovers"), restarts: limits.value("taskRestarts") };
}

/** The next recovery step for a stalled Task, with what the Agent needs to take it. */
export type TaskRecoveryStep =
  | { readonly next: "retry"; readonly retriesLeft: number }
  | { readonly next: "handover"; readonly profiles: readonly string[]; readonly takeoversLeft: number }
  | { readonly next: "agentRescue" }
  | { readonly next: "restart"; readonly profiles: readonly string[]; readonly restartsLeft: number }
  | { readonly next: "human" };

/** The close reason a restart gives the Task it tombstones; it begins with this and names the restart. */
export const TASK_RESTART_REASON_PREFIX = "restart:";

/**
 * ADR-374: the profiles a fresh subagent may come from, in the order to try them. Models that have not failed the Task since its
 * last submission come first (ADR-356: subagents of one model tend to fail it the same way), and within each the profile whose
 * subagent just failed comes last; then the fewest active Tasks, then team order (ADR-357). Advisory only: the Agent names it.
 */
export function taskRecoveryProfiles(team: ProjectTeam, task: TaskOwnership,
  activeTasks: ReadonlyMap<string, number> = new Map()): readonly string[] {
  const tried = triedModels(team, task);
  const owner = task.assignments.findLast(({ active }) => active)?.owner;
  const ownerProfile = owner?.kind === "agent" ? subagentProfileId(owner.id) : undefined;
  return [team.manager, ...team.consultants]
    .flatMap((binding, index) => binding === undefined || !isAgentAssignableProfile(team, binding.id) ? []
      : [{ id: binding.id, tried: tried.has(subagentModel(binding)) ? 1 : 0, owner: binding.id === ownerProfile ? 1 : 0,
        load: activeTasks.get(binding.id) ?? 0, index }])
    .sort((left, right) => left.tried - right.tried || left.owner - right.owner || left.load - right.load || left.index - right.index)
    .map(({ id }) => id);
}

/** ADR-374: whether a profile's model has failed the Task since its last submission; taking it over with that profile is a warning. */
export function taskRecoveryRepeatsModel(team: ProjectTeam, task: TaskOwnership, profileId: string): boolean {
  const binding = resolveTeamAgent(team, profileId);
  return binding !== undefined && triedModels(team, task).has(subagentModel(binding));
}

/** ADR-374: the next step for a stalled Task, from what it has used since its last submission and the human-set limits. */
export function taskRecoveryStep(input: {
  readonly team: ProjectTeam;
  readonly task: TaskOwnership;
  /** The current subagent's retries since the last submission. */
  readonly retries: number;
  /** The times the Task passed to another owner since the last submission. */
  readonly takeovers: number;
  /** The Agent's restarts of the Task's line since the human last reset it. */
  readonly restarts: number;
  readonly limits: TaskRecoveryLimits;
  readonly activeTasks?: ReadonlyMap<string, number> | undefined;
}): TaskRecoveryStep {
  const { team, task, limits } = input;
  if (input.retries < limits.retries) return { next: "retry", retriesLeft: limits.retries - input.retries };
  const profiles = taskRecoveryProfiles(team, task, input.activeTasks);
  if (input.takeovers < limits.takeovers && profiles.length > 0) {
    return { next: "handover", profiles, takeoversLeft: limits.takeovers - input.takeovers };
  }
  if (subagentsDoTheWork(team) && agentRescue(team, task, input.takeovers, limits.takeovers) === "available") return { next: "agentRescue" };
  if (input.restarts < limits.restarts && profiles.length > 0) return { next: "restart", profiles, restartsLeft: limits.restarts - input.restarts };
  return { next: "human" };
}

/** The parts of a Task the restart count reads. */
export interface TaskLineState {
  readonly id: string;
  readonly links: readonly WorkItemLink[];
  readonly resolutions: readonly Pick<WorkItemResolution, "summaryRef" | "verifiedBy">[];
}

/**
 * ADR-374: how many times the Agent has restarted this Task's line since the human last reset it: each Task
 * this one supersedes, back along the chain, that the Agent's restart tombstoned. The human's Reset and a
 * replacement the Agent filed with its own contract start the count over, and on every copy its retries and
 * takeovers are its own.
 */
export function agentRestarts(state: Pick<TaskLineState, "id" | "links">, read: (workItemId: string) => TaskLineState | undefined): number {
  const seen = new Set([state.id]);
  let count = 0;
  for (let current: Pick<TaskLineState, "id" | "links"> = state; ;) {
    const link = current.links.find(({ kind, sourceId }) => kind === "supersedes" && sourceId === current.id);
    const previous = link === undefined || seen.has(link.targetId) ? undefined : read(link.targetId);
    const resolution = previous?.resolutions.at(-1);
    if (previous === undefined || resolution === undefined || !resolution.summaryRef.startsWith(TASK_RESTART_REASON_PREFIX) ||
      resolution.verifiedBy.kind !== "agent") return count;
    seen.add(previous.id);
    count += 1;
    current = previous;
  }
}
