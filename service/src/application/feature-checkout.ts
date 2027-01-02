/** Choose a shared checkout for a Manager-authored feature without assigning work.
 * The serialized Manager command records this choice. Git independently checks
 * repository identity, branch ancestry and physical custody on every allocation. */
import { completedTaskDependency, isFeatureCheckout, ownedPathsOverlap, type ProjectJiraSource, type TaskGitContract } from "../domain/index.js";
import type { ManagerFeatureAssignment } from "../ports/index.js";

function ordinary(task: ManagerFeatureAssignment) {
  return task.action === "work" && task.completion !== "managerReview" &&
    !["approval", "decision", "review", "release", "security", "incident"].includes(task.kind) &&
    !task.reviewTask && !task.remoteExecution && !task.gitUpstreamRefresh && !task.githubOperations?.length &&
    !task.deliberation && !task.research && !task.attachmentIds?.length &&
    task.git?.operation === "work" && !task.git.targetRef && !task.git.historyPolicy &&
    !task.git.baseCandidate && !task.git.sourceCandidates && !task.git.upstreamSource;
}

/** A previous assignment can retain uncommitted files or be retried. Never
 * lend its directory to another writer on the strength of a title or a path hint. */
function canJoin(members: readonly ProjectJiraSource[], writers: readonly ManagerFeatureAssignment[], base: TaskGitContract) {
  const policy = writers[0]!.artifactPolicy;
  for (const { state } of members) {
    const task = state.executionContract, git = task?.git;
    if (!git || task?.artifactPolicy !== policy || task.action !== "work" || task.humanDirection ||
        task.reviewTask || task.remoteExecution || task.gitUpstreamRefresh || task.githubOperations?.length ||
        git.repositoryId !== base.repositoryId || git.repositoryGeneration !== base.repositoryGeneration ||
        git.operation !== "work" || git.targetRef || git.historyPolicy || git.baseCandidate || git.sourceCandidates || git.upstreamSource ||
        state.reconciliationRequired || state.lifecycle === "CANCELLED") return false;
    if (state.lifecycle === "CLOSED") {
      if (!completedTaskDependency(state) || !state.submissions.length) return false;
      continue;
    }
    // An outstanding review, recovery, unknown scope or moving base retains exclusivity.
    if (!["BACKLOG", "READY", "CLAIMED", "IN_PROGRESS"].includes(state.lifecycle) ||
        !["NONE", "DEPENDENCY", "CAPACITY"].includes(state.waitKind) || state.attention !== "NORMAL" ||
        git.baseCommit !== base.baseCommit ||
        state.submissions.length || !git.ownedPaths?.length) return false;
    for (const writer of writers) {
      const paths = writer.git!.ownedPaths;
      if (!paths?.length || git.ownedPaths.some(a => paths.some(b => ownedPathsOverlap(a, b)))) return false;
    }
  }
  return true;
}

/** Use a phase as the feature boundary. Keep separate requests isolated when
 * ownership is unclear, a review is required or there is no authoritative phase.
 * A new group gets its own stable identity even if another group shares its phase. */
export function featureAssignments(
  stageId: string | undefined, features: readonly ManagerFeatureAssignment[], sources: readonly ProjectJiraSource[],
  requestId: string,
): readonly ManagerFeatureAssignment[] {
  const writers = features.filter(item => item.git);
  const base = writers[0]?.git;
  if (!stageId || !base || writers.some(item => !ordinary(item) || item.artifactPolicy !== writers[0]!.artifactPolicy) ||
      !["workspaceChanges", "projectOutput"].includes(writers[0]!.artifactPolicy ?? "")) return features;
  // A lone Output writer cannot acquire another peer later. Keep its prompt
  // and tool catalog unchanged. Multiple producers share only this request.
  const output = writers[0]!.artifactPolicy === "projectOutput";
  if (output && writers.length === 1) return features;
  const groups = new Map<string, ProjectJiraSource[]>();
  for (const source of output ? [] : sources) {
    const id = source.state.executionContract?.git?.sharedCheckout;
    if (!isFeatureCheckout(id)) continue;
    const group = groups.get(id) ?? [];
    group.push(source);
    groups.set(id, group);
  }
  // Prefer a compatible live group, then the most recently filed completed group.
  // Include every member in the checks, including Tasks with missing or stale links.
  const candidates = [...groups].filter(([, members]) => members.every(m => m.request?.stageId === stageId) &&
    canJoin(members, writers, base)).map(([id, members]) => ({
      id, live: members.some(m => m.state.lifecycle !== "CLOSED"),
      latest: members.reduce((date, m) => m.request?.filedAt && m.request.filedAt > date ? m.request.filedAt : date, ""),
    }));
  candidates.sort((a, b) => Number(b.live) - Number(a.live) || b.latest.localeCompare(a.latest) || a.id.localeCompare(b.id));
  const sharedCheckout = candidates[0]?.id ?? requestId.replace(/^request-/u, "feature-");
  return features.map(task => task.git ? { ...task, git: { ...task.git, sharedCheckout } } : task);
}
