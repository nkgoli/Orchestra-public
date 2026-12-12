/** ADR-273 subagent identities: one per Task, spawned from a human-set profile. Pure; the ID derives from durable spawn coordinates so journal replay yields the same subagent. */
import type { ProjectAgentBinding, ProjectTeam } from "./project-registry.js";
import { customEndpointLocation } from "./custom-model-endpoint.js";

const SUBAGENT_ID = /^(.+)\.sub-([0-9a-f]{12})$/u;

/** ADR-276: at most this many subagent Task turns run at once in one project. */
export const MAX_PARALLEL_SUBAGENTS = 6;

/** FNV-1a 64-bit over the joined coordinates; identity only, never a security boundary. */
function digest12(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const unit of new TextEncoder().encode(value)) {
    hash ^= BigInt(unit);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0").slice(0, 12);
}

/** True when an ID names a spawned subagent rather than a profile or the Agent. */
export function isSubagentId(agentId: string): boolean {
  return SUBAGENT_ID.test(agentId);
}

/** Spawn the subagent ID for one profile and the spawn's durable coordinates. A subagent is never re-spawned from another subagent: its own profile is used. */
export function spawnSubagentId(profileId: string, ...coordinates: readonly string[]): string {
  const profile = subagentProfileId(profileId);
  return `${profile}.sub-${digest12([profile, ...coordinates].join("\u0000"))}`;
}

/** The profile a subagent was spawned from, or the ID itself for a profile or the Agent. */
export function subagentProfileId(agentId: string): string {
  return SUBAGENT_ID.exec(agentId)?.[1] ?? agentId;
}

/** The short display suffix, e.g. `sub-3f2a`, or undefined for a profile ID. */
export function subagentShortLabel(agentId: string): string | undefined {
  const match = SUBAGENT_ID.exec(agentId);
  return match === null ? undefined : `sub-${match[2]!.slice(0, 4)}`;
}

/** Resolve any team agent ID (the Agent, a profile or a spawned subagent) to its launch configuration, keeping the requested ID. */
export function resolveTeamAgent(team: ProjectTeam, agentId: string): ProjectAgentBinding | undefined {
  const profileId = subagentProfileId(agentId);
  const profile = team.manager?.id === profileId ? team.manager : team.consultants.find(({ id }) => id === profileId);
  if (profile === undefined) return undefined;
  return profile.id === agentId ? profile : { ...profile, id: agentId };
}

/** Resolve a subagent (or directly named profile) spawned from a subagent profile; the Agent's own ID is excluded. */
export function resolveSubagent(team: ProjectTeam, agentId: string): ProjectAgentBinding | undefined {
  const profileId = subagentProfileId(agentId);
  if (team.manager?.id === profileId && !isSubagentId(agentId)) return undefined;
  return resolveTeamAgent(team, agentId);
}

/** True when the ID is the Agent, a profile or a subagent spawned from one of the team's profiles. */
export function isTeamAgent(team: ProjectTeam, agentId: string): boolean {
  return resolveTeamAgent(team, agentId) !== undefined;
}

/**
 * ADR-356: one way of working. While the team has a subagent profile, subagents do the work and
 * the Agent plans, delegates and reviews: the rules ADR-290/291 gave Conserve tokens mode always
 * apply. A team with only the Agent runs Tasks through subagents of the Agent's own profile. A
 * stored `conserveTokens` or `delegateOnly` setting is retired and changes nothing.
 */
export function subagentsDoTheWork(team: ProjectTeam): boolean {
  return team.consultants.length > 0;
}

/** ADR-357: the states of a Task its subagent holds before submitting: waiting to start, starting or running. */
const UNSUBMITTED_TASK_STATES = new Set(["BACKLOG", "READY", "CLAIMED", "IN_PROGRESS"]);

/**
 * ADR-357: how many unsubmitted Tasks the subagents of each profile hold, keyed by profile ID, so the Agent
 * can spread new work across profiles before giving one several.
 */
export function activeTasksByProfile(items: readonly { readonly level: string; readonly state: string;
  readonly assignedTo: { readonly kind: string; readonly id: string } | null }[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { level, state, assignedTo } of items) {
    if (level !== "task" || assignedTo?.kind !== "agent" || !UNSUBMITTED_TASK_STATES.has(state)) continue;
    const profileId = subagentProfileId(assignedTo.id);
    counts.set(profileId, (counts.get(profileId) ?? 0) + 1);
  }
  return counts;
}

/** A Task's owners as the takeover rules read them. */
export interface TaskOwnership {
  readonly assignments: readonly { readonly owner: { readonly kind: string; readonly id: string }; readonly assignedAt: string; readonly active: boolean }[];
  readonly submissions: readonly { readonly submittedAt: string }[];
}

/**
 * ADR-356: the model a profile runs, its configured model or else its runtime's default. Subagents of one
 * model tend to fail a Task the same way, so a takeover changes model.
 */
export function subagentModel(binding: Pick<ProjectAgentBinding, "runtimeKind" | "configuredModel" | "providerProfileId">): string {
  return binding.configuredModel?.toLowerCase() ?? `default:${binding.runtimeKind ?? ""}:${binding.providerProfileId ?? ""}`;
}

/** ADR-356: the profiles that have owned the Task since its last submission, the current owner included. */
export function recentOwnerProfiles(task: TaskOwnership): Set<string> {
  const submittedAt = task.submissions.at(-1)?.submittedAt;
  return new Set(task.assignments.filter(({ active, assignedAt }) => active || submittedAt === undefined || assignedAt > submittedAt)
    .flatMap(({ owner }) => owner.kind === "agent" ? [subagentProfileId(owner.id)] : []));
}

/** ADR-356: the models that have owned the Task since its last submission; a takeover names a profile of another model. */
export function triedModels(team: ProjectTeam, task: TaskOwnership): Set<string> {
  return new Set([...recentOwnerProfiles(task)].flatMap(profileId => {
    const binding = resolveTeamAgent(team, profileId);
    return binding === undefined ? [] : [subagentModel(binding)];
  }));
}

/** ADR-356: the subagent profiles whose model has not owned the Task since its last submission. */
export function untriedModelProfileIds(team: ProjectTeam, task: TaskOwnership): string[] {
  const tried = triedModels(team, task);
  return team.consultants.filter(binding => !tried.has(subagentModel(binding))).map(({ id }) => id);
}

/**
 * ADR-356: whether the Agent's own profile may take a Task over while subagents do the work. It is a rescue,
 * available once no subagent is left to try: every subagent model on the team has owned the Task since its
 * last submission (the current owner included), or fresh subagents have taken it over as often as the
 * takeover limit allows. It happens once per Task without a submission, and never while the human has
 * switched takeovers off. ADR-374: the Agent's own model having failed the Task is a warning on the request
 * (`agentModelFailed`), no longer a refusal.
 */
export function agentRescue(team: ProjectTeam, task: TaskOwnership, takeovers: number,
  takeoverLimit: number): "available" | "notYet" | "used" | "off" {
  if (takeoverLimit < 1) return "off";
  if (team.manager !== undefined && recentOwnerProfiles(task).has(team.manager.id)) return "used";
  return untriedModelProfileIds(team, task).length === 0 || takeovers >= takeoverLimit ? "available" : "notYet";
}

/** ADR-374: whether a subagent of the Agent's own model has failed the Task since its last submission, so its rescue may fail the same way. */
export function agentModelFailed(team: ProjectTeam, task: TaskOwnership): boolean {
  return team.manager !== undefined && triedModels(team, task).has(subagentModel(team.manager));
}

/** The parts of a dependency's state that decide whether its dependents may start. */
interface TaskDependencyBinding {
  readonly executionContract?: { readonly humanDirection?: unknown; readonly git?: { readonly sharedCheckout?: string | undefined } | undefined } | null | undefined;
}

export interface DependencyState extends TaskDependencyBinding {
  readonly lifecycle: string;
  readonly resolutions: readonly { readonly code: string }[];
  readonly planTask?: { readonly planVersionId: string } | undefined;
}

/**
 * ADR-356: whether a Task has not started because a result it depends on waits for review outside a
 * shared checkout, so it cannot start until that result is accepted. Such a Task is waiting, not
 * working: it holds back no batched review and keeps no check-in going.
 */
export function waitsForReview(team: ProjectTeam, state: {
  readonly lifecycle: string; readonly links: readonly { readonly kind: string; readonly hard: boolean; readonly targetId: string }[];
  readonly executionContract?: DependencyState["executionContract"]; readonly planTask?: DependencyState["planTask"];
}, read: (workItemId: string) => DependencyState | undefined): boolean {
  return subagentsDoTheWork(team) && state.lifecycle === "CLAIMED" && state.links.some(({ kind, hard, targetId }) => {
    if (kind !== "depends_on" || !hard) return false;
    const dependency = read(targetId);
    return dependency?.lifecycle === "VERIFYING" && !dependencySatisfied(team, dependency, state);
  });
}

/**
 * ADR-293: the turn lock for a model server on this machine or the local network, keyed
 * by host and port, or undefined for any other endpoint. Local servers share one GPU, so
 * every profile pointed at one runs one Task turn at a time.
 */
export function localModelEndpointKey(baseUrl: string): string | undefined {
  // ADR-415: the same host rule says where an endpoint runs; only a remote one runs without the lock.
  const location = customEndpointLocation(baseUrl);
  if (location === undefined || location === "remote") return undefined;
  const url = new URL(baseUrl);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const loopback = host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host);
  return `local-model:${loopback ? "loopback" : host}:${port}`;
}

/** ADR-291: marks the Agent's review findings among a reopened Task's acceptance criteria. */
export const AGENT_REVIEW_FINDING_PREFIX = "Agent review finding (fix before resubmitting): ";

/**
 * Whether a dependency lets its dependents start: it closed as completed, or (ADR-291/356) while
 * subagents do the work it submitted a shared-checkout result that now waits for the Agent's
 * review, so the result is already in the checkout its dependents use.
 */
export function dependencySatisfied(team: ProjectTeam, dependency: DependencyState, dependent: Pick<DependencyState, "executionContract" | "planTask">): boolean {
  if (dependency.lifecycle === "CLOSED") return completedTaskDependency(dependency);
  const plan = dependency.planTask?.planVersionId;
  return subagentsDoTheWork(team) && dependency.lifecycle === "VERIFYING" &&
    canUseSubmittedDependency(dependency, dependent, plan !== undefined && plan === dependent.planTask?.planVersionId);
}

/** Tasks with another checkout wait for settlement. A reader within the originating request can use its shared result. */
export function canUseSubmittedDependency(dependency: TaskDependencyBinding, dependent: TaskDependencyBinding, sameRequest: boolean): boolean {
  const checkout = dependency.executionContract?.git?.sharedCheckout;
  return checkout !== undefined && dependency.executionContract?.humanDirection === undefined &&
    (dependent.executionContract?.git?.sharedCheckout === checkout || (sameRequest && dependent.executionContract?.git === undefined));
}

/** A closed Task supplies its result only after a successful resolution. */
export function completedTaskDependency(state: Pick<DependencyState, "lifecycle" | "resolutions">): boolean {
  return state.lifecycle === "CLOSED" && ["COMPLETED", "FIXED", "VERIFIED"].includes(state.resolutions.at(-1)?.code ?? "");
}

/** Whether the Agent may name this profile for a Task it authors; while subagents do the work it may not name its own (ADR-290/356). */
export function isAgentAssignableProfile(team: ProjectTeam, profileId: string): boolean {
  if (team.manager?.id === profileId && subagentsDoTheWork(team)) return false;
  return isTeamAgent(team, profileId);
}

/** The profile IDs the Agent may name for Tasks it authors. */
export function agentAssignableProfileIds(team: ProjectTeam): Set<string> {
  return new Set([team.manager, ...team.consultants].flatMap((binding) =>
    binding !== undefined && isAgentAssignableProfile(team, binding.id) ? [binding.id] : []));
}

/** Display name: `<profile name> · sub-xxxx` for a subagent, the profile name otherwise. */
export function teamAgentName(team: ProjectTeam, agentId: string): string | undefined {
  const binding = resolveTeamAgent(team, agentId);
  if (binding === undefined) return undefined;
  const suffix = subagentShortLabel(agentId);
  return suffix === undefined ? binding.name : `${binding.name} · ${suffix}`;
}

/** Profile IDs must stay distinguishable from spawned subagent IDs. */
export function isValidSubagentProfileId(profileId: string): boolean {
  return !SUBAGENT_ID.test(profileId);
}

/** Explicit helper choices name profiles, never spawned instances. The issuing command checks team membership. */
export function validHelperProfileIds(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 3 &&
    new Set(value).size === value.length && value.every((id: unknown) =>
      typeof id === "string" && id.length > 0 && id.length <= 512 && id.trim() === id &&
      !id.includes("\0") && isValidSubagentProfileId(id));
}
