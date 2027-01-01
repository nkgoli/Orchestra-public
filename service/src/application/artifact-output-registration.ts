/** Select only owner-cited creative deliveries from settled Tasks. Never infer an approval from Task state. */
import type { ReviewAsset, ReviewSource } from "@orchestra/schemas/wire";
import type { WorkItemState } from "../domain/index.js";
import { parseReviewCommand, reviewKind } from "./artifact-review-ledger.js";

// Browser evidence also appears in the report's file list. Reserve obvious support files for manual review.
const auxiliary = /(?:^|[\/_. -])(?:drafts?|previews?|tests?|screenshots?|thumbnails?|thumbs?|proofs?|covers?|posters?|contact[-_ ]?sheets?|evidence|diagnostics|renders?|godot|studio)(?=$|[\/_. -])/iu;

/** Select latest successful submissions in the exact project. A manifest alone cannot prove ownership. */
export function settledMedia(tasks: readonly WorkItemState[], tenantId: string, projectId: string, limit: number) {
  return tasks.flatMap(task => {
    const contract = task.executionContract;
    if (task.projectId !== projectId || task.tenantId !== tenantId || task.lifecycle !== "CLOSED" || task.reconciliationRequired ||
        !["COMPLETED", "FIXED", "VERIFIED"].includes(task.resolutions.at(-1)?.code ?? "") ||
        ["feature", "epic", "test"].includes(task.kind) ||
        contract?.action !== "work" || contract.artifactPolicy !== "projectOutput" || contract.remoteExecution) return [];
    const submission = task.submissions.at(-1);
    const report = submission?.workReport;
    if (!submission || submission.submittedBy.kind !== "agent" || !report || report.source !== "taskOwner" ||
        report.taskId !== task.id || report.reportOnly || report.checks.some(check => check.required && check.outcome !== "passed")) return [];
    const refs = submission.artifactRefs.filter(ref => ref.startsWith("artifact:project-output-revision:"));
    const revision = refs.length === 1 && /^artifact:project-output-revision:([a-f0-9]{32}|[a-f0-9]{64})$/u.exec(refs[0]!)?.[1];
    if (!revision) return [];
    const browserFiles = new Set(report.checks.flatMap(check => check.kind === "browser" ? check.files : []));
    const delivered = new Set(report.files.map(file => file.path));
    const files = report.files.flatMap(file => {
      if (!file.path.startsWith("output/") || !/^sha256:[a-f0-9]{64}$/u.test(file.digest)) return [];
      const path = file.path.slice("output/".length);
      const kind = reviewKind(path);
      if (!kind || kind === "studio" || auxiliary.test(path)) return [];
      // Integration checks cite both screenshots and the media they exercised. Keep browser
      // evidence out of the library unless a separate, bound media check confirms the export.
      const cited = [file.path];
      if (browserFiles.has(file.path)) {
        // Creative Art exports a PNG, vector source and recipe together. A standalone
        // browser screenshot is not a delivery even if also cited by creative-art.
        if (kind === "image") {
          if (!/^art\/[^/]+\/art\.png$/u.test(path)) return [];
          const base = file.path.slice(0, -4);
          cited.push(base + ".svg", base + ".json");
          if (!cited.every(p => delivered.has(p))) return [];
        }
        const name = kind === "model3d" ? "creative-3d" : kind === "image" ? "creative-art" : "creative-" + kind;
        if (!report.checks.some(check => check.name === name && check.kind !== "browser" && check.required &&
            check.outcome === "passed" && submission.checkRefs.includes(check.referenceId) && cited.every(p => check.files.includes(p)))) return [];
      }
      return [{ path, kind, sha256: file.digest.slice(7), requiredSiblings: cited.slice(1).map(p => p.slice("output/".length)) }];
    });
    return files.length ? [{ task, submission, revision, files }] : [];
  }).sort((a, b) => b.submission.submittedAt.localeCompare(a.submission.submittedAt) || b.task.id.localeCompare(a.task.id))
    .slice(0, limit).reverse();
}

type Delivery = ReturnType<typeof settledMedia>[number];

/** A recorded owner-settlement policy can support private reuse. Anything else needs an independent decision. */
export function routineDelivery(task: WorkItemState, manualReviewIds?: ReadonlySet<string>): boolean {
  return !manualReviewIds?.has(task.id) && !task.executionContract?.humanDirection && !task.executionContract?.reviewTask &&
    task.kind !== "approval" && task.kind !== "review" &&
    ["orchestra-owner-submission-v1", "task-owner-self-reported-v1"].includes(task.resolutions.at(-1)?.policyDecisionId ?? "");
}

/** An explicit editing pin or a unique stable asset path can establish lineage. Common export names cannot. */
export function outputRegistration(assets: readonly ReviewAsset[], expectedVersion: number, delivery: Delivery,
  source: ReviewSource, clientRef: string) {
  const kind = reviewKind(source.path);
  const { task, files } = delivery;
  const pins = task.executionContract?.reviewedAssets?.filter(pin => pin.purpose === "revision") ?? [];
  const targets = assets.filter(asset => asset.kind === kind && pins.some(pin => pin.assetId === asset.id &&
    pin.sha256 === asset.revisions[pin.revision - 1]?.sha256));
  const base = { source, clientRef, expectedVersion };
  if (targets.length === 1 && files.filter(file => file.kind === kind).length === 1) {
    return parseReviewCommand({ ...base, action: "revise", assetId: targets[0]!.id });
  }
  const stem = source.path.slice(source.path.lastIndexOf("/") + 1, source.path.lastIndexOf("."));
  const generic = /^(?:art|asset|image|audio|model|video|output|final)$/iu.test(stem);
  if (!pins.length && (!generic || source.path.includes("/"))) {
    const same = assets.filter(asset => asset.kind === kind && asset.revisions.at(-1)?.verifiedOutput &&
      asset.revisions.at(-1)?.path === source.path);
    if (same.length === 1) return parseReviewCommand({ ...base, action: "revise", assetId: same[0]!.id });
  }
  const title = (generic ? task.titleRef.replace(/^title:/u, "") : stem.replace(/[-_]+/gu, " "))
    .replace(/[\x00-\x1f\x7f-\x9f]/gu, " ").trim().slice(0, 80).trim() || "Task Output";
  const names = new Set(assets.map(asset => asset.name.toLowerCase()));
  let name = title;
  for (let i = 2; names.has(name.toLowerCase()); i++) name = title.slice(0, 70) + " " + i;
  const category = kind === "image" ? "illustration" : kind === "audio" ? "sound" : kind === "video" ? "video" : "other";
  return parseReviewCommand({ ...base, action: "register", name, category });
}
