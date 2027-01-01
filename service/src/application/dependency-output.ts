/** Resolve the exact owner-reported files a private One shot continuation may inherit. */
import { taskReportDigest, type TaskWorkReport, type WorkItemState } from "../domain/index.js";
import type { DependencyOutput, DependencyOutputSource } from "../ports/index.js";
import { reviewKind, reviewPath } from "./artifact-review-ledger.js";
import { routineDelivery, settledMedia } from "./artifact-output-registration.js";
import type { ReviewedAssetSnapshot } from "./manager-reviewed-assets.js";

type Digest = (preimage: string) => string;

/** Only inherit Output when every direct producer is eligible. Other dependencies only order work. */
export function dependencyOutput(projectId: string, tenantId: string, workItemId: string,
  tasks: readonly WorkItemState[], snapshot: ReviewedAssetSnapshot, manualReviewIds: ReadonlySet<string>,
  digest: Digest): DependencyOutput | undefined {
  if (snapshot.mode !== "oneShot") return;
  const local = tasks.filter(task => task.projectId === projectId && task.tenantId === tenantId);
  const task = local.find(item => item.id === workItemId);
  const contract = task?.executionContract;
  const build = task?.kind === "implementation" && contract?.action === "work" && contract.artifactPolicy === "projectOutput";
  const verify = task?.kind === "test" && contract?.action === "verifyPreview" && contract.artifactPolicy === "evidenceOnly" && !contract.git;
  if (!task || !contract || (!build && !verify) || task.lifecycle !== "IN_PROGRESS" || task.reconciliationRequired || contract.remoteExecution ||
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
    const source = verifiedSource(dependency, task, snapshot, manualReviewIds, digest);
    if (!source) return;
    sources.push(source);
  }
  if (sources.length <= 1) return sources[0];
  // A verifier needs one immutable revision. Only an implementation can assemble a new tree.
  if (verify) return;
  sources.sort((a, b) => a.workItemId < b.workItemId ? -1 : a.workItemId > b.workItemId ? 1 : 0);
  return { sources };
}

// bindTaskWorkReport appends check-only paths after the owner's top-level files. Only the
// latter were validated against live Blender jobs. Recover the exact prefix from the input
// digest, starting with the common case of all files. Reports are bounded to 64 paths.
function deliveredPaths(report: TaskWorkReport, digest: Digest): ReadonlySet<string> {
  const files = report.files.map(file => file.path);
  if (files.length > 64 || new Set(files).size !== files.length) return new Set();
  const checks = report.checks.map(({ referenceId: _referenceId, ...check }) => check);
  const cited = new Set(checks.flatMap(check => check.files));
  while (files.length >= 2) {
    if (taskReportDigest({ repositoryChanges: report.repositoryChanges, reportOnly: report.reportOnly,
      files, checks }, digest) === report.inputDigest) return new Set(files);
    if (!cited.has(files.pop()!)) break;
  }
  return new Set();
}

// A review sheet lives in a separate job folder. It can accompany a complete export in
// the same stamped check, but cannot supply proof by itself or by matching bytes alone.
function sceneReceipts(report: TaskWorkReport, checkRefs: readonly string[], digest: Digest): ReadonlyMap<string, string> {
  const receipts = new Map<string, string>();
  let paths: ReadonlySet<string> | undefined;
  for (const check of report.checks) {
    if (check.name !== "creative-3d" || check.required !== true || check.outcome !== "passed" ||
        !/^scene-mcp:v1:[a-f0-9]{64}$/u.test(check.referenceId) || !checkRefs.includes(check.referenceId)) continue;
    const delivered = paths ??= deliveredPaths(report, digest);
    const cited = new Set(check.files.filter(path => delivered.has(path)));
    const exports: string[] = [], reviews: string[] = [];
    for (const path of cited) {
      const match = /^(output\/three-d\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/)((?:godot\/)?[a-z0-9.-]+)$/u.exec(path);
      if (!match) continue;
      if (match[2] === "review.png") reviews.push(path);
      else if (cited.has(match[1] + "scene.blend") && cited.has(match[1] + "model.glb")) exports.push(path);
    }
    if (exports.length) for (const path of [...exports, ...reviews]) receipts.set(path, check.referenceId);
  }
  return receipts;
}

function verifiedSource(source: WorkItemState, task: WorkItemState,
  snapshot: ReviewedAssetSnapshot, manualReviewIds: ReadonlySet<string>, digest: Digest): DependencyOutputSource | undefined {
  const { projectId, tenantId, executionContract: contract } = task;
  const previous = source.executionContract;
  if (!contract || source.lifecycle !== "CLOSED" || source.reconciliationRequired ||
      !["COMPLETED", "FIXED", "VERIFIED"].includes(source.resolutions.at(-1)?.code ?? "") ||
      !routineDelivery(source, manualReviewIds) || previous?.action !== "work" || previous.remoteExecution ||
      (previous.git && (previous.git.operation !== "work" || previous.git.targetRef || previous.git.historyPolicy === "rewrite")) ||
      // The local verifyPreview test has no checkout. It can read only the complete
      // sealed Output. Implementations still need matching repository generations.
      (contract.action !== "verifyPreview" && (previous.git?.repositoryId !== contract.git?.repositoryId ||
        previous.git?.repositoryGeneration !== contract.git?.repositoryGeneration)) ||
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
  const receipts = sceneReceipts(report, submission.checkRefs, digest);
  const files = report.files.filter(file => file.path.startsWith("output/")).map(file => {
    const sceneReceipt = receipts.get(file.path);
    return { path: file.path.slice(7), digest: file.digest, ...(sceneReceipt && { sceneReceipt }) };
  });
  if (!files.length || files.some(file => !reviewPath(file.path) || !/^sha256:[a-f0-9]{64}$/u.test(file.digest) ||
      reviewKind(file.path) === "studio")) return;

  // The registrar deduplicates identical media across submissions. Require an effective grant for each
  // registered digest, including an older source reused by this Task. An explicit rejection always wins.
  const media = settledMedia([source], tenantId, projectId, 1)[0];
  const pending = new Map(media?.files.map(file => [file.path, file.sha256] as const));
  // A model or soundtrack still needs its grant when the owner also used it as browser evidence.
  for (const file of files) {
    const kind = reviewKind(file.path);
    if (kind === "audio" || kind === "video" || kind === "model3d") pending.set(file.path, file.digest.slice(7));
  }
  const cited = new Set(files.map(file => file.digest.slice(7)));
  const granted = new Set<string>();
  for (const asset of snapshot.assets) {
    for (const entry of asset.revisions) {
      if (!cited.has(entry.sha256)) continue;
      if (asset.kind === "studio" || (asset.approvedRevision ?? asset.oneShotRevision) !== entry.revision) return;
      granted.add(entry.sha256);
      // The registrar stores a paired cover on its model or video, not as another asset.
      // Accept only that exact path in that same sealed submission, never a lookalike
      // from a different export. An explicit restriction above still blocks the handoff.
      if (entry.thumbnail && (asset.kind === "model3d" || asset.kind === "video") &&
          entry.workItemId === source.id && entry.submissionId === submission.id && entry.outputRevision === revision &&
          pending.get(entry.path) === entry.sha256 && reviewKind(entry.thumbnail) === "image") {
        pending.delete(entry.thumbnail);
      }
    }
  }
  for (const hash of pending.values()) if (!granted.has(hash)) return;
  return { workItemId: source.id, submissionId: submission.id, revision, files };
}
