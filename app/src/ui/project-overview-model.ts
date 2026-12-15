import type { GitChangeReference, ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { ReleaseNote } from "@orchestra/schemas/wire/project-library";
import { workExecution } from "./plan-execution.js";
import { providerReset, withProviderLabel } from "./task-execution.js";

/** Use the same scheduler and wait categories as Work. A Task with no current turn is never counted as running. */
export function projectHealth(projection: ProjectCockpitProjection) {
  const live = new Map(projection.agentActivity?.agents.flatMap(agent => agent.tasks.map(task => [task.id, withProviderLabel(task, agent.agent)] as const)));
  const tasks = (projection.workHierarchy?.items ?? []).filter(item =>
    item.level === "task" && item.state !== "CLOSED" && item.state !== "CANCELLED").map(item => {
    const task = live.get(item.id);
    const state = workExecution(item, task);
    const attention = task?.attention ?? item.attention;
    const needsHelp = ["retry", "failed", "blocked", "waitingOnYou"].includes(state) ||
      (!(task && providerReset(task)) && ["STALE", "AT_RISK", "ESCALATED", "NEEDS_INPUT"].includes(attention) &&
        !["paused", "recovering", "starting", "running", "queued"].includes(state));
    return { item, task, state, needsHelp } as const;
  });
  const changes = recentChanges(projection.gitChanges);
  // An older failed submission is history once a replacement is submitted.
  const seen = new Set<string>();
  const failures = changes.filter(change => {
    if (seen.has(change.workItemId)) return false;
    seen.add(change.workItemId);
    return !change.revertedBy && (change.checks?.status === "failed" || change.status === "blocked");
  });
  return { tasks, failures, running: tasks.filter(t => t.state === "running").length,
    queued: tasks.filter(t => t.state === "queued").length, attention: tasks.filter(t => t.needsHelp) };
}

export function recentChanges(changes: readonly GitChangeReference[] = []) {
  const seen = new Set<string>();
  return [...changes].sort((a, b) => Date.parse(b.sealedAt) - Date.parse(a.sealedAt) ||
    Date.parse(b.statusRecordedAt) - Date.parse(a.statusRecordedAt)).filter(change => {
    if (seen.has(change.candidateId)) return false;
    seen.add(change.candidateId);
    return true;
  });
}

/** A merge, a push and a successful rollout each require their own evidence. */
export function releaseStages(change: GitChangeReference, saved?: ReleaseNote) {
  const record = saved?.candidateId === change.candidateId && saved.commitSha === change.commitSha ? saved : undefined;
  const checks = change.checks?.status;
  return [
    ["Implemented", "Submitted", "done"],
    ["Verified", checks === "passed" ? "Checks passed" : checks === "failed" ? "Checks failed" :
      checks === "running" ? "Checking" : checks === "waiting" ? "Waiting" : "No check result",
      checks === "passed" ? "done" : checks === "failed" ? "issue" : "pending"],
    ["Merged", change.revertedBy ? "Reverted" : change.status === "integrated" ? "Merged locally" :
      change.status === "blocked" ? "Blocked" : "Pending",
      change.revertedBy || change.status === "blocked" ? "issue" : change.status === "integrated" ? "done" : "pending"],
    ...([["Pushed", record?.pushed], ["Deployed", record?.deployed], ["Production verified", record?.productionVerified]] as const)
      .map(([label, proof]) => [label, proof ? "Recorded by you" : "Unconfirmed", proof ? "recorded" : "pending"] as const),
  ] as const;
}
