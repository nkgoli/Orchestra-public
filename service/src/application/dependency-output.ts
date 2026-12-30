/** Resolve the exact owner-reported files a private One shot continuation may inherit. */
import type { WorkItemState } from "../domain/index.js";
import type { DependencyOutput, DependencyOutputSource } from "../ports/index.js";
import { reviewKind, reviewPath } from "./artifact-review-ledger.js";
import { routineDelivery, settledMedia } from "./artifact-output-registration.js";
import type { ReviewedAssetSnapshot } from "./manager-reviewed-assets.js";

/** Only inherit Output when every direct producer is eligible. Other dependencies only order work. */
export function dependencyOutput(projectId: string, tenantId: string, workItemId: string,
  tasks: readonly WorkItemState[], snapshot: ReviewedAssetSnapshot, manualReviewIds: ReadonlySet<string>): DependencyOutput | undefined {
  if (snapshot.mode !== "oneShot") return;
  const local = tasks.filter(task => task.projectId === projectId && task.tenantId === tenantId);
  const task = local.find(item => item.id === workItemId);
  const contract = task?.executionContract;
  if (!task || task.lifecycle !== "IN_PROGRESS" || task.kind !== "implementation" || task.reconciliationRequired ||
      contract?.action !== "work" || contract.artifactPolicy !== "projectOutput" || contract.remoteExecution ||
      contract.reviewTask || contract.humanDirection || contract.reviewedAssets ||
      (contract.git && (contract.git.operation !== "work" || contract.git.targetRef || contract.git.historyPolicy === "rewrite"))) return;
  const ids = new Set(task.links.filter(link => link.kind === "depends_on" && link.hard && link.sourceId === task.id)
    .map(link => link.targetId));
  if (!ids.size) return;
  const dependencies = local.filter(item => ids.has(item.id));
  if (dependencies.length !== ids.size) return;
  const sources: DependencyOutputSource[] = [];
  for (const dependency of dependencies) {
    if (dependency.executionContract?.artifactPolicy !== "projectOutput") continue;
    const source = verifiedSource(dependency, task, snapshot, manualReviewIds);
    if (!source) return;
    sources.push(source);
  }
  if (sources.length <= 1) return sources[0];
  sources.sort((a, b) => a.workItemId < b.workItemId ? -1 : a.workItemId > b.workItemId ? 1 : 0);
  return { sources };
}

function verifiedSource(source: WorkItemState, task: WorkItemState,
  snapshot: ReviewedAssetSnapshot, manualReviewIds: ReadonlySet<string>): DependencyOutputSource | undefined {
  const { projectId, tenantId, executionContract: contract } = task;
  const previous = source.executionContract;
  if (!contract || source.lifecycle !== "CLOSED" || source.reconciliationRequired ||
      !["COMPLETED", "FIXED", "VERIFIED"].includes(source.resolutions.at(-1)?.code ?? "") ||
      !routineDelivery(source, manualReviewIds) || previous?.action !== "work" || previous.remoteExecution ||
      (previous.git && (previous.git.operation !== "work" || previous.git.targetRef || previous.git.historyPolicy === "rewrite")) ||
      previous.git?.repositoryId !== contract.git?.repositoryId ||
      previous.git?.repositoryGeneration !== contract.git?.repositoryGeneration ||
      source.evidence.some(entry => entry.quarantined) || source.invalidations.length ||
      source.checks.some(check => check.required && check.state !== "PASSED" && check.state !== "WAIVED")) return;
  const submission = source.submissions.at(-1);
  const report = submission?.workReport;
  if (!submission || submission.submittedBy.kind !== "agent" || !report || report.taskId !== source.id ||
      report.source !== "taskOwner" || report.reportOnly ||
      report.checks.some(check => check.required && (check.outcome !== "passed" || !submission.checkRefs.includes(check.referenceId))) ||
      report.files.some(file => !submission.evidenceRefs.includes(file.referenceId))) return;
  const refs = submission.artifactRefs.filter(ref => ref.startsWith("artifact:project-output-revision:"));
  const revision = refs.length === 1 && /^artifact:project-output-revision:([a-f0-9]{64})$/u.exec(refs[0]!)?.[1];
  if (!revision) return;
  const files = report.files.filter(file => file.path.startsWith("output/"))
    .map(file => ({ path: file.path.slice(7), digest: file.digest }));
  if (!files.length || files.some(file => !reviewPath(file.path) || !/^sha256:[a-f0-9]{64}$/u.test(file.digest) ||
      reviewKind(file.path) === "studio")) return;

  // The registrar deduplicates identical media across submissions. Require an effective grant for each
  // registered digest, including an older source reused by this Task. An explicit rejection always wins.
  const media = settledMedia([source], tenantId, projectId, 1)[0];
  const pending = new Set(media?.files.map(file => file.sha256));
  // A model or soundtrack still needs its grant when the owner also used it as browser evidence.
  for (const file of files) {
    const kind = reviewKind(file.path);
    if (kind === "audio" || kind === "video" || kind === "model3d") pending.add(file.digest.slice(7));
  }
  const cited = new Set(files.map(file => file.digest.slice(7)));
  for (const asset of snapshot.assets) {
    for (const entry of asset.revisions) {
      if (!cited.has(entry.sha256)) continue;
      if (asset.kind === "studio" || (asset.approvedRevision ?? asset.oneShotRevision) !== entry.revision) return;
      pending.delete(entry.sha256);
    }
  }
  if (pending.size) return;
  return { workItemId: source.id, submissionId: submission.id, revision, files };
}
