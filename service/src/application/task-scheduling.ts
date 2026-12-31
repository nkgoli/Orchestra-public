/** PM-125. Rank already authorized starts and account for shared local compute.
 * These hints never create work, relax dependencies or choose an owner. */
import { completedTaskDependency, subagentProfileId, type WorkItemExecutionContract, type WorkItemState } from "../domain/index.js";
import type { TaskDurationHistory } from "../ports/index.js";

/** Count distinct direct consumers, as in the execution plan. A diamond counts
 * its two independent branches once each, without inflating their common join. */
export function dependentCounts(dependencies: Iterable<readonly string[]>): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const ids of dependencies) for (const id of new Set(ids)) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

/** The authored priority wins. Equal ranks keep submission order. */
export type StartRank = {
  readonly priority?: WorkItemState["priority"];
  readonly dependents?: number;
  readonly depth?: number;
  readonly chain?: { readonly ms: number; readonly typicalMs: number; readonly unmatched: number; readonly minSamples: number };
};

function prerequisites(state: WorkItemState) {
  return (state.links ?? []).filter(link => link.kind === "depends_on" && link.hard && link.sourceId === state.id)
    .map(link => link.targetId);
}

/** Compare equivalent kinds of work on the same profile, including its execution and delivery mode. */
function cohort(state: WorkItemState) {
  const contract = state.executionContract;
  const owner = state.assignments?.at(-1)?.owner;
  if (!contract || owner?.kind !== "agent" || contract.humanDirection || contract.deliberation) return undefined;
  return JSON.stringify([subagentProfileId(owner.id), state.kind, contract.action, contract.artifactPolicy,
    contract.git?.operation, !!contract.remoteExecution, contract.reviewTask?.kind, contract.designSkill,
    taskResources(undefined, state.titleRef, contract)]);
}

function median(samples: number[]) {
  samples.sort((a, b) => a - b);
  return (samples[Math.floor((samples.length - 1) / 2)]! + samples[Math.floor(samples.length / 2)]!) / 2;
}

/** Estimate wall time from eligible assignment to owner submission, using only
 * completed work in this project. Exclude ambiguous attempts and time waiting
 * for predecessor results. Queue and tool waits within a Task can still count.
 * Call on current heads so reopened or failed results stop contributing. */
export function taskDurationHistory(projectId: string, states: readonly WorkItemState[]): TaskDurationHistory | undefined {
  const project = new Map(states.filter(state => state.projectId === projectId).map(state => [state.id, state]));
  const samples = new Map<string, number[]>();
  const all: number[] = [];
  for (const state of project.values()) {
    if (state.lifecycle !== "CLOSED" || state.reconciliationRequired || !state.resolutions?.length ||
        !completedTaskDependency(state) || state.reopens?.length || state.assignments?.length !== 1 ||
        state.submissions?.length !== 1) continue;
    const key = cohort(state);
    const assignment = state.assignments[0]!, submission = state.submissions[0]!;
    if (!key || assignment.owner.id !== submission.submittedBy.id || submission.submittedBy.kind !== "agent") continue;
    let start = Date.parse(assignment.assignedAt);
    for (const id of prerequisites(state)) {
      const prior = project.get(id);
      const result = prior?.submissions?.at(-1);
      if (!prior || !result || prior.reconciliationRequired || !completedTaskDependency(prior)) { start = NaN; break; }
      start = Math.max(start, Date.parse(result.submittedAt));
    }
    const ms = Date.parse(submission.submittedAt) - start;
    if (!Number.isSafeInteger(ms) || ms <= 0) continue;
    const bucket = samples.get(key) ?? [];
    bucket.push(ms);
    samples.set(key, bucket);
    all.push(ms);
  }
  if (!all.length) return undefined;
  const estimates = new Map([...samples].map(([key, times]) => [key, { ms: median(times), samples: times.length }]));
  const matches: Record<string, { ms: number; samples: number }> = Object.create(null);
  for (const state of project.values()) {
    if (state.lifecycle === "CLOSED" || state.lifecycle === "CANCELLED") continue;
    const estimate = estimates.get(cohort(state) ?? "");
    if (estimate) matches[state.id] = estimate;
  }
  return Object.keys(matches).length ? { typicalMs: median(all), matches } : undefined;
}

/** Ignore unreachable descendants of failed or held prerequisites for ranking.
 * Eligibility itself remains the dispatcher's decision. */
function removeUnavailable(graph: Map<string, readonly string[]>, unavailable: ReadonlySet<string>) {
  if (!unavailable.size) return;
  const children = new Map<string, string[]>();
  for (const [child, parents] of graph) for (const parent of parents) {
    const group = children.get(parent) ?? [];
    group.push(child);
    children.set(parent, group);
  }
  const blocked = new Set(unavailable);
  for (const id of blocked) {
    graph.delete(id);
    for (const child of children.get(id) ?? []) blocked.add(child);
  }
}

/** Rank current work after each settlement or recovery. Finished and cancelled
 * Tasks have no remaining owner time. A failed branch cannot inflate a sibling. */
export function projectTaskRanks(projectId: string, states: readonly WorkItemState[]) {
  const graph = new Map<string, string[]>(), blocked = new Set<string>();
  for (const state of states) {
    if (state.projectId !== projectId || state.kind === "feature" || state.kind === "epic") continue;
    if (state.lifecycle === "CANCELLED" || state.reconciliationRequired || state.attention === "BLOCKED" ||
        (state.lifecycle === "CLOSED" && !completedTaskDependency(state))) blocked.add(state.id);
    if (state.lifecycle !== "CLOSED" && state.lifecycle !== "CANCELLED") graph.set(state.id, prerequisites(state));
  }
  return dependencyRanks(graph, taskDurationHistory(projectId, states), blocked);
}

/** Find the longest chain by time, retaining edge depth for cold starts and
 * ties. Unknown steps cost one typical Task and are explicitly counted. A
 * reverse traversal visits a shared join once and avoids recursive stack use. */
export function dependencyRanks(entries: Iterable<readonly [string, readonly string[]]>, history?: TaskDurationHistory,
  unavailable: ReadonlySet<string> = new Set()): ReadonlyMap<string, StartRank> {
  const graph = new Map(entries);
  removeUnavailable(graph, unavailable);
  const counts = dependentCounts(graph.values());
  const remaining = new Map(counts);
  const depths = new Map<string, number>();
  const chains = new Map<string, NonNullable<StartRank["chain"]>>();
  const leaves = [...graph.keys()].filter(id => !remaining.has(id));
  for (let i = 0; i < leaves.length; i++) {
    const id = leaves[i]!;
    const depth = (depths.get(id) ?? 0) + 1;
    if (history) {
      const tail = chains.get(id), own = history.matches[id];
      chains.set(id, {
        ms: (tail?.ms ?? 0) + (own?.ms ?? history.typicalMs), typicalMs: history.typicalMs,
        unmatched: (tail?.unmatched ?? 0) + (own ? 0 : 1),
        minSamples: Math.min(tail?.minSamples ?? own?.samples ?? 0, own?.samples ?? 0),
      });
    }
    for (const prerequisite of new Set(graph.get(id))) {
      if (!graph.has(prerequisite)) continue;
      depths.set(prerequisite, Math.max(depths.get(prerequisite) ?? 0, depth));
      const chain = chains.get(id);
      if (chain && chain.ms > (chains.get(prerequisite)?.ms ?? 0)) chains.set(prerequisite, chain);
      const pending = remaining.get(prerequisite)! - 1;
      remaining.set(prerequisite, pending);
      if (pending === 0) leaves.push(prerequisite);
    }
  }
  return new Map([...graph.keys()].map(id => [id, {
    dependents: counts.get(id) ?? 0,
    depth: remaining.get(id) ? 0 : depths.get(id) ?? 0,
    ...(chains.has(id) && !remaining.get(id) ? { chain: chains.get(id)! } : {}),
  }]));
}

// Normalize to the project's typical Task so cold starts and other projects
// sharing a server retain a consistent, transitive comparison.
const cost = (rank: StartRank) => rank.chain ? rank.chain.ms / rank.chain.typicalMs : (rank.depth ?? 0) + 1;

/** Compare only competing starts. A resumed or human-directed turn keeps its own lane. */
export function compareStarts(a: StartRank, b: StartRank): number {
  return (a.priority ?? "P1").localeCompare(b.priority ?? "P1") || cost(b) - cost(a) ||
    (b.depth ?? 0) - (a.depth ?? 0) || (b.dependents ?? 0) - (a.dependents ?? 0);
}

/** Preserve the runtime endpoint fence. Reserve only resources named by the
 * assignment or implied by specific expensive operations, never by project type.
 * A remote job does not consume local compute. No assignment text leaves this call. */
export function taskResources(endpoint: string | undefined, title?: string, contract?: WorkItemExecutionContract): string[] {
  const keys = endpoint ? [endpoint] : [];
  if (contract?.remoteExecution) return keys;
  const work = [title, ...(contract?.acceptanceCriteria ?? []), ...(contract?.evidenceRequirements ?? [])].join("\n");
  if (/\b(?:cpu[- ](?:heavy|intensive|bound|render(?:ing)?)|(?:full|clean|release|production) build|(?:encode|transcode|render) (?:the )?(?:video|animation)|ffmpeg (?:encod|transcod)\w*)\b/iu.test(work))
    keys.push("host-work:cpu");
  if (/\b(?:gpu[- ](?:heavy|intensive|bound|render(?:ing)?)|cuda|image[- ]to[- ]3d|(?:blender|cycles|eevee) (?:render\w*|bak\w+)|(?:render\w*|bak\w+) [^.\n]{0,80}\b(?:blender|cycles|eevee))\b/iu.test(work))
    keys.push("host-work:gpu");
  if (/\b(?:(?:ram|memory)[- ](?:heavy|intensive|bound)|image[- ]to[- ]3d|(?:large|high[- ]resolution) (?:mesh|texture) (?:bake|export))\b/iu.test(work))
    keys.push("host-work:memory");
  return keys;
}
