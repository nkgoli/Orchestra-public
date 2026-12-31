/** PM-125, FR-GIT-001. Read-only scheduling advice from the current Task graph.
 * A suggested batch reserves nothing and cannot start, retry or assign a Task. */
import { compareStarts, dependencyRanks, type StartRank } from "./task-scheduling.js";
import type { PlanningItem, ProjectIntelligenceView } from "@orchestra/schemas/wire";
import { canUseSubmittedDependency, ownedPathsOverlap, resolveTeamAgent, subagentProfileId, type ProjectJiraItem, type ProjectTeam } from "../domain/index.js";
import type { CodingAgentReadinessObservation, ManagerProjectContext } from "../ports/index.js";

/** Use saved holds and the last known route-specific observation. Never ask a
 * provider to discover models in order to make a planning suggestion. */
export function taskPlanningHolds(team: ProjectTeam, items: readonly ProjectJiraItem[],
  paused: (id: string) => boolean, observations: readonly CodingAgentReadinessObservation[]) {
  const holds: Record<string, string> = Object.create(null);
  for (const item of items) {
    if (item.level !== "task" || !item.assignedTo || item.state === "CLOSED" || item.state === "CANCELLED") continue;
    const id = item.assignedTo.id;
    if (paused(id) || paused(subagentProfileId(id))) {
      holds[item.id] = "The assigned agent is paused";
      continue;
    }
    const agent = resolveTeamAgent(team, id);
    if (!agent) { holds[item.id] = "Check the assigned profile"; continue; }
    const route = observations.find(row => row.runtimeKind === agent.runtimeKind &&
      (row.executionBackendId ?? "acp-runtime") === (agent.executionBackendId ?? "acp-runtime"));
    if (route?.discoveryState === "checking") holds[item.id] = "Checking the assigned runtime";
    else if (route && route.discoveryState !== "notChecked" && route.state !== "available")
      holds[item.id] = route.state === "loginRequired" ? "The assigned runtime needs sign-in" : "The assigned runtime is unavailable";
  }
  return holds;
}

type Source = Pick<ManagerProjectContext, "jira" | "subagentTurns" | "workActivationFailures">;
type Advice = Pick<PlanningItem, "group" | "reason">;
const inspect = (reason: string): Advice => ({ group: "inspect", reason });
const after = (reason: string): Advice => ({ group: "after", reason });

function scope(task: ProjectJiraItem) {
  const contract = task.executionContract;
  if (!contract || contract.action !== "work" || contract.githubOperations?.length || contract.gitUpstreamRefresh ||
      contract.git?.operation === "integration" || contract.git?.historyPolicy === "rewrite" || task.workKind === "release")
    return { kind: "exclusive" as const };
  if (!contract.git && contract.artifactPolicy === "evidenceOnly") return { kind: "read" as const };
  if (!contract.git?.ownedPaths?.length) return { kind: "unknown" as const };
  return { kind: "write" as const, paths: contract.git.ownedPaths.map(path => path.normalize().toLowerCase()) };
}

type Scope = ReturnType<typeof scope>;
function collision(a: Scope, b: Scope): string | undefined {
  if (a.kind === "exclusive" || b.kind === "exclusive") return "Separate effects or an unknown contract";
  if (a.kind === "read" || b.kind === "read") return undefined;
  if (a.kind === "unknown" || b.kind === "unknown") return "Confirm separate write paths";
  const path = a.paths.find(left => b.paths.some(right => ownedPathsOverlap(left, right)));
  return path === undefined ? undefined : `Shared path ${path.slice(0, 120)}`;
}

function shortList(keys: readonly string[]) {
  return keys.slice(0, 3).join(", ") + (keys.length > 3 ? ` and ${keys.length - 3} more` : "");
}

/** Keep the estimate visibly approximate, including fallback steps or the
 * smallest number of comparable past Tasks behind any step of this chain. */
function estimate(rank: StartRank | undefined) {
  const chain = rank?.chain;
  if (!chain) return "";
  const duration = chain.ms < 60000 ? Math.ceil(chain.ms / 1000) + "s" : Math.ceil(chain.ms / 60000) + "m";
  const basis = chain.unmatched ? `${chain.unmatched} unmatched` : `min ${chain.minSamples} sample${chain.minSamples === 1 ? "" : "s"}/step`;
  return ` · Chain ~${duration} (${basis})`;
}

/** Start with actual occupied slots, then fit the independent, prerequisite-ready
 * subset in priority and remaining chain order. An unresolved prerequisite stays a wait.
 * This view cannot observe a provider's next admission or an external side effect. */
export function projectExecutionPlan(source: Source, delegating: boolean): ProjectIntelligenceView["plan"] {
  const turns = source.subagentTurns;
  const projectActive = turns?.planning?.active ?? true;
  const limit = turns?.limit ?? 0, running = turns?.running ?? 0;
  const items = source.jira.items;
  const current = new Map(items.map(item => [item.id, item]));
  const open = items.filter(item => item.level === "task" && !["CLOSED", "CANCELLED"].includes(item.state));
  const queued = new Set(turns?.queued);
  const failed = new Set((source.workActivationFailures ?? []).filter(item => current.get(item.workItemId)?.version === item.workItemVersion)
    .map(item => item.workItemId));
  const unavailable = new Set(failed);
  for (const item of items) {
    if (item.state === "CANCELLED" || item.attention === "BLOCKED" || item.reconciliationRequired ||
        (item.state === "CLOSED" && !["COMPLETED", "FIXED", "VERIFIED"].includes(item.latestResolution?.code ?? "")))
      unavailable.add(item.id);
  }
  const ranks = dependencyRanks(open.map(task => [task.id, task.dependencyWorkItemIds ?? []] as const),
    turns?.planning?.durations, unavailable);
  const rows: PlanningItem[] = [];
  const occupied: { key: string; scope: Scope }[] = [];
  let observedRunning = 0;
  let scheduled = 0;
  function record(task: ProjectJiraItem, advice: Advice) {
    const forecast = advice.group === "inspect" || task.state === "VERIFYING" || task.state === "RESOLVED"
      ? "" : estimate(ranks.get(task.id));
    rows.push({ id: task.id, key: task.key.slice(0, 128), title: task.title.slice(0, 240) || task.key,
      group: advice.group, reason: (advice.reason + forecast).slice(0, 320) });
  }
  const candidates: ProjectJiraItem[] = [];
  for (const task of open) {
    const owner = task.assignedTo;
    const matches = turns?.attempts?.filter(attempt => attempt.workItemId === task.id && attempt.agentId === owner?.id &&
      (!owner?.agentAttemptId || attempt.agentAttemptId === owner.agentAttemptId));
    const active = task.state === "IN_PROGRESS" && !queued.has(task.id) && matches?.length === 1 ? matches[0] : undefined;
    if (!active) {
      // A queued writer can claim the next free slot before another proposal
      // reaches dispatch. Reserve its paths as well as counting its slot.
      if (queued.has(task.id)) occupied.push({ key: task.key, scope: scope(task) });
      candidates.push(task);
      continue;
    }
    observedRunning++;
    record(task, { group: "active", reason: active.state === "interruptRequested" ? "Stopping" : "Current owner has an active turn" });
    occupied.push({ key: task.key, scope: scope(task) });
  }
  // Hidden occupants, truncated Tasks and unknown capacity cannot prove independence.
  const incomplete = !turns || source.jira.truncated || source.jira.contextForm === "index" ||
    running !== observedRunning || occupied.length !== running + queued.size || open.some(task => task.detail === "summary");
  const knownBlocked = (task: ProjectJiraItem): Advice | undefined => {
    if (task.reconciliationRequired || task.waitKind === "RECONCILIATION") return inspect("Reconcile the saved result first");
    if (failed.has(task.id)) return inspect("Review the current attempt failure");
    if (task.detail === "summary") return inspect("Open the full Task before planning");
    if (task.state === "VERIFYING" || task.state === "RESOLVED") return after("Awaiting verification or settlement");
    const unmet = (task.dependencyWorkItemIds ?? []).filter(id => {
      const prior = current.get(id);
      return !(prior && !prior.reconciliationRequired && prior.detail !== "summary" &&
        (prior.state === "CLOSED" && prior.latestResolution?.code === "COMPLETED" ||
          delegating && prior.state === "VERIFYING" && canUseSubmittedDependency(prior, task,
            prior.request?.requestId !== undefined && prior.request.requestId === task.request?.requestId)));
    });
    if (unmet.length) return after("Requires " + shortList(unmet.map(id => current.get(id)?.key ?? "a missing prerequisite")));
    if (!projectActive) return after("Project is paused or starting");
    if (turns?.planning?.budget === "reached") return after("Project budget reached. Check Settings → Token budget");
    if (turns?.planning?.budget === "unknown") return inspect("Project budget could not be checked");
    const hold = turns?.planning?.holds;
    if (hold && Object.hasOwn(hold, task.id)) return after(hold[task.id]!);
    const slot = turns?.progress?.[task.id]?.kind;
    if (slot === "localModel") return after("Waiting for the local model");
    if (slot === "resource") return after("Waiting for a shared resource");
    if (queued.has(task.id) || slot === "projectSlot") return after("Already queued for a turn");
    if (slot === "admitted") return after("Turn admitted, awaiting runtime activity");
    if (task.waitKind !== "NONE" || task.attention !== "NORMAL")
      return inspect(task.waitReason || `Check ${(task.waitKind === "NONE" ? task.attention : task.waitKind).toLowerCase().replaceAll("_", " ")}`);
    if (task.state === "IN_PROGRESS") return inspect("No matching live turn. Check the saved attempt before retrying.");
    if (task.state === "BACKLOG" || !task.assignedTo || !task.executionContract) return inspect("Confirm scope and owner");
    if (incomplete) return inspect("Confirm active work and capacity");
    return undefined;
  };

  const rankOf = (task: ProjectJiraItem) => ({ ...ranks.get(task.id), priority: task.priority ?? "P2" });
  candidates.sort((a, b) => compareStarts(rankOf(a), rankOf(b)) || a.key.localeCompare(b.key));
  for (const task of candidates) {
    const wait = knownBlocked(task);
    if (wait) { record(task, wait); continue; }
    const own = scope(task);
    const overlap = occupied.map(other => ({ key: other.key, cause: collision(own, other.scope) })).find(row => row.cause);
    if (overlap) record(task, after(`${overlap.cause} · ${overlap.key}`));
    else if (running + queued.size + scheduled >= limit) record(task, after("After another turn frees a slot"));
    else {
      scheduled++;
      occupied.push({ key: task.key, scope: own });
      const { dependents: count = 0, depth = 0 } = ranks.get(task.id) ?? {};
      const reason = own.kind === "read" ? "Read-only investigation" : own.kind === "write" ? "Separate write paths"
        : own.kind === "unknown" ? "Only writer without declared paths" : "Run separately";
      const chain = depth > 1 ? ` · ${depth} steps downstream` : "";
      record(task, { group: "together", reason: count ? `${reason} · ${count} dependent ${count === 1 ? "Task" : "Tasks"}${chain}` : reason });
    }
  }
  const rank = { active: 0, together: 1, inspect: 2, after: 3 };
  rows.sort((a, b) => rank[a.group] - rank[b.group]);
  return { active: projectActive, limit, running, queued: queued.size, incomplete, items: rows.slice(0, 64), omitted: Math.max(0, rows.length - 64) };
}
