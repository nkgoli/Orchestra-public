/** Bind fresh deliverable phase claims to persisted submissions without treating Manager prose as proof. */
import { nativeDesignObservation } from "./project-design-service.js";
import { PLANNING_STAGE_ID, ProjectPlanError, parseProjectPlanCriterion, PROJECT_PLAN_LIMITS,
  type ProjectJiraItem, type ProjectPlanProof, type ProjectPlanStage } from "../domain/index.js";

function refuse(reason: string, recovery = "Read the phase and latest Task reports. For missing evidence, verify the tested files in a later " +
    "linked fix or same-phase check naming the Task key. Submit each doneWhen criterion once with a new requestId. " +
    "Cite the relevant Task keys in its note if wording differs. Preserve required human reviews."): never {
  const error = new ProjectPlanError("PLAN_STAGE_EVIDENCE_REQUIRED");
  error.message = reason + " " + recovery;
  throw error;
}

const nativeDesign = /^design:v1:[a-z0-9][a-z0-9-]{0,39}:[1-9]\d*:[0-9a-f]{64}$/u;
const normalize = (text: string) => text.trim().replace(/\s+/gu, " ").toLowerCase();
const taskKeys = (text: string): readonly string[] => text.toUpperCase().match(/\bTASK-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/gu) ?? [];

/** A repair may supply missing owner observations, never bypass an unresolved service check. */
function settled(item: ProjectJiraItem): boolean {
  return !item.reconciliationRequired && item.checks.every(check => !check.required ||
    check.state === "PASSED" || check.state === "WAIVED");
}

/** Hash the accepted reports behind each criterion. The Manager still judges meaning, and owner claims stay owner claims. */
export function phaseProof(stage: ProjectPlanStage, input: readonly unknown[], items: readonly ProjectJiraItem[],
  digest: (text: string) => string): ProjectPlanProof | undefined {
  if (stage.id === PLANNING_STAGE_ID) return;
  const closed = items.filter(item => item.request?.stageId === stage.id && item.state === "CLOSED" &&
    ["COMPLETED", "VERIFIED", "FIXED"].includes(item.latestResolution?.code ?? ""));
  // A service check alone predates structured owner reports. Once a Task has used a report,
  // however, a lost latest report must not downgrade it to the legacy completion policy.
  const delivered = closed.filter(item => (item.executionContract?.artifactPolicy === "workspaceChanges" ||
    item.executionContract?.artifactPolicy === "projectOutput") && item.submissions.some(row => row.workReport ||
      row.checkRefs.some(ref => nativeDesign.test(ref) || /^(?:owner-check:|scene-mcp:v1:|playtest:v1:)[0-9a-f]{64}$/u.test(ref))));
  if (!delivered.length) return;
  if (input.length > PROJECT_PLAN_LIMITS.criteria) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  const criteria = input.map(parseProjectPlanCriterion);
  // Human review may explicitly consider unmet criteria. This is not a verified completion.
  if (stage.gate === "human" && criteria.some(check => !check.met)) return;
  if (criteria.some(check => !check.met) ||
      stage.doneWhen.some(rule => criteria.filter(check => normalize(check.criterion) === normalize(rule)).length !== 1)) {
    refuse("The phase is missing a passed completion criterion.");
  }
  const observations = closed.map(item => {
    const submission = item.submissions.at(-1);
    const report = submission?.workReport;
    if (!submission || !report || report.taskId !== item.id || !report.attemptId || !settled(item)) return;
    // Commit-only reports identify the source under test without a file inventory.
    const commit = item.executionContract?.artifactPolicy === "workspaceChanges" &&
      report.repositoryChanges?.mode === "commit" ? report.repositoryChanges.commitSha : undefined;
    // The bridge alone binds fileless design checks to this attempt's saved revision.
    // They cannot stand in for browser captures, source, or a different Task's checks.
    const native = (item.workKind ?? item.kind) === "design" && !report.repositoryChanges && !report.files.length &&
      (item.executionContract?.artifactPolicy === "workspaceChanges" ||
        (item.executionContract?.artifactPolicy === "projectOutput" && report.reportOnly === true));
    const passed = report.checks.filter(check => check.outcome === "passed" && submission.checkRefs.includes(check.referenceId) &&
      (nativeDesign.test(check.referenceId) ? native && nativeDesignObservation(check)
        : check.files.length > 0 || !!commit) && check.files.every(path => report.files.some(file =>
        file.path === path && submission.evidenceRefs.includes(file.referenceId))));
    if (!passed.length || report.checks.some(check => !passed.includes(check) && (check.required ||
      criteria.some(row => normalize(row.criterion) === normalize(check.name))))) return;
    return { item, passed, at: Date.parse(submission.submittedAt), seal: digest(JSON.stringify([item.id, submission.id,
      report.attemptId, report.inputDigest, report.workspaceDigest, commit, report.files.map(file => [file.referenceId, file.digest]),
      passed.map(check => check.referenceId)])) };
  }).filter(value => value !== undefined).sort((a, b) => b.at - a.at || a.seal.localeCompare(b.seal));

  const bindings = delivered.map(item => {
    const latest = item.submissions.at(-1)!;
    const requestId = item.request!.requestId;
    // A request-level fix is unambiguous for one delivery. A batch needs a Task-specific check.
    const single = !delivered.some(other => other !== item && other.request?.requestId === requestId);
    const source = observations.find(row => row.item === item) ?? observations.find(row =>
      !row.passed.some(check => nativeDesign.test(check.referenceId)) && row.at > Date.parse(latest.submittedAt) && (single && row.item.request?.fixOf === requestId ||
        row.passed.some(check => taskKeys(check.name).includes(item.key))));
    if (!source || !settled(item)) refuse(item.key + " lacks a current passing Task report with its required checks and referenced evidence.");
    return { item, source, seal: digest(JSON.stringify([item.id, latest.id, source.seal])) };
  });

  // Resolve all notes together so one corrected submission can address every bad citation.
  // Only the selected proof sources qualify, even when a separate verification Task closed.
  const issues: string[] = [];
  const matched = criteria.map(({ criterion, note }, index) => {
    const keys = taskKeys(note);
    const cites = (key: string, row: typeof bindings[number]) => key === row.item.key || key === row.source.item.key;
    const named = bindings.filter(row => keys.length ? keys.some(key => cites(key, row)) :
      row.source.passed.some(check => normalize(check.name) === normalize(criterion)) ||
      [row.item, row.source.item].some(task => task.executionContract?.acceptanceCriteria.some(text => normalize(text) === normalize(criterion))));
    const invalid = [...new Set(keys.filter(key => !named.some(row => cites(key, row))))];
    if (invalid.length) issues.push(`criteria[${index}].note cites ineligible ${invalid.join(", ")}.`);
    else if (!named.length) issues.push(`criteria[${index}].note needs a Task key because no check or acceptance criterion matches.`);
    return { criterion, named };
  });
  if (issues.length) {
    const eligible = [...new Set(bindings.flatMap(row => [row.item.key, row.source.item.key]))];
    refuse(issues.join(" "), "Eligible Task keys for this phase are " + eligible.join(", ") + ". " +
      "Cite only the delivery or linked proof that supports each criterion. Mention other Tasks in the summary. " +
      "If the existing reports support the criteria, correct the notes and retry submit_stage with a new requestId. " +
      "No new Task or recheck is needed for a citation correction. Preserve required human reviews.");
  }
  const checks = [...new Set(bindings.map(row => row.source))].flatMap(row => row.passed);
  return { tasks: delivered.length, checks: checks.length,
    sceneReceipts: checks.filter(check => check.name === "creative-3d" && /^scene-mcp:v1:[0-9a-f]{64}$/u.test(check.referenceId)).length,
    criteria: matched.map(({ criterion, named }) => ({
      criterion, digest: digest(JSON.stringify([stage.id, criterion, named.map(row => row.seal).sort()])),
    })) };
}
