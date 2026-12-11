/** Historical Task results selected from the same Jira snapshot as the assigned Task. */
import { limitAmount, type AdjustableLimitsPort, type JsonObject, type JsonValue,
  type ProjectJiraItem, type ProjectReviewFinding, type ReviewTaskContract } from "../../domain/index.js";
import type { LinkedTaskHandoffItem, ManagedWorkTaskContext, ManagerProjectContinuityContext, TaskPredecessorRelation } from "../../ports/index.js";
import { MAX_MANAGED_WORKSPACE_BYTES } from "./managed-workspace-limits.js";
import { captureSelectedWorkspaceEvidence } from "./workspace-snapshot-evidence.js";

type Handoff = NonNullable<ManagerProjectContinuityContext["linkedTaskHandoff"]>;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

function checkScope(item: ProjectJiraItem, task: ManagedWorkTaskContext, commit: string | undefined,
  row: LinkedTaskHandoffItem) {
  if (row.relation === "previousSubmission") return "reopened";
  if (row.requestedVersion !== undefined && row.requestedVersion !== item.version) return "reviewVersionChanged";
  const prior = item.executionContract?.git;
  const assigned = task.executionContract?.git;
  if (!prior || !assigned || !commit || !prior.repositoryId || !prior.repositoryGeneration || !assigned.baseCommit) return "unconfirmed";
  if (prior.repositoryId !== assigned.repositoryId || prior.repositoryGeneration !== assigned.repositoryGeneration) return "repositoryChanged";
  if (item.latestResolution?.code !== "COMPLETED" || item.state !== "CLOSED" || item.reconciliationRequired ||
      item.checks.some(check => check.required && check.state !== "PASSED") || item.evidence.some(entry => entry.quarantined)) return "unsettled";
  return commit === assigned.baseCommit ? "sameBaseConfirmInputs" : "baseChanged";
}

/** Bound each list before projecting it, then fit the combined result to the brief's UTF-8 budget. */
export function linkedTaskHandoff(task: ManagedWorkTaskContext, links: ReadonlyMap<string, TaskPredecessorRelation>, review: ReviewTaskContract | undefined,
  items: readonly ProjectJiraItem[], findings: readonly ProjectReviewFinding[], indexed: boolean,
  limits: AdjustableLimitsPort, current?: ProjectJiraItem): Handoff | undefined {
  const reopened = !indexed && current?.id === task.workItemId && current.state === "IN_PROGRESS" &&
    current.detail !== "summary" && current.submissions.length > 0;
  if (links.size === 0 && !reopened) return undefined;
  const sources = reopened
    ? new Map<string, LinkedTaskHandoffItem["relation"]>([[current.id, "previousSubmission"], ...links])
    : links;
  const result = { items: [] as LinkedTaskHandoffItem[], omittedTasks: sources.size, detailsTool: "get_related_work" as const };
  const byId = new Map(items.filter(item => links.has(item.id)).map(item => [item.id, item]));
  if (reopened) byId.set(current.id, current);
  const maxRows = limits.value("subagentRelatedTasks");
  const maxDetails = limits.value("memoryBriefRecords");
  const maxText = limits.value("replyExcerptCharacters");
  const byteLimit = limitAmount(limits, "memoryBriefKib");
  const annotations: { row: Record<string, JsonValue>; scope: string; omittedTotals?: Record<string, number> }[] = [];
  let remainingBytes = byteLimit - bytes(result);
  for (const [workItemId, relation] of sources) {
    if (result.items.length === maxRows) break;
    const item = byId.get(workItemId);
    let detailsOmitted = false;
    const excerpt = (value: string) => {
      if (value.length <= maxText) return value;
      detailsOmitted = true;
      return value.slice(0, maxText - 1) + "…";
    };
    const row: Record<string, JsonValue> & LinkedTaskHandoffItem = { workItemId, relation };
    const groups: { entries: JsonValue[]; size: number }[] = [];
    const add = <T>(name: string, values: readonly T[], project: (value: T) => JsonValue) => {
      if (!values.length) return;
      if (values.length > maxDetails) detailsOmitted = true;
      const selected = values.slice(0, maxDetails).map(project);
      row[name] = selected;
      groups.push({ entries: selected, size: bytes(selected) });
    };
    if (!item || indexed || item.detail === "summary") row.detailAvailability = "unavailable";
    if (item) {
      row.version = item.version;
      row.state = item.state;
      row.title = excerpt(item.title);
      if (review?.kind === "consolidatedReview" && relation === "reviewSubject") row.requestedVersion = review.subjectVersion;
      if (item.waitReason) row.waitReason = excerpt(item.waitReason);
    }
    if (item && row.detailAvailability === undefined) {
      row.resolution = item.latestResolution ? { code: item.latestResolution.code, summary: excerpt(item.latestResolution.summary) } : null;
      const submission = item.submissions.at(-1);
      row.latestSubmission = null;
      if (submission) {
        const report = submission.workReport;
        const commit = report?.repositoryChanges?.commitSha;
        const base = task.executionContract?.git?.baseCommit;
        row.latestSubmission = { id: submission.id, submittedAt: submission.submittedAt, summary: excerpt(submission.summary),
          ...(report ? { attemptId: report.attemptId, inputDigest: report.inputDigest, workspaceDigest: report.workspaceDigest } : {}),
          ...(commit ? { commitSha: commit } : {}),
          currentTaskBase: !commit || !base ? "unconfirmed" : commit === base ? "sameCommit" : "differentCommit" };
        const checks = report?.checks ?? [];
        // Surface failed or unrun checks first when the results cannot all fit.
        const ordered = checks.length <= maxDetails ? checks : [...checks].sort((a, b) => Number(a.outcome === "passed") - Number(b.outcome === "passed"));
        add("reportedChecks", ordered, c => ({ name: c.name, outcome: c.outcome, required: c.required,
          details: excerpt(c.details), referenceId: c.referenceId }));
        add("reportedRisks", submission.risks, excerpt);
        add("artifactRefs", submission.artifactRefs, ref => ref);
        const inputs = new Set(ordered.slice(0, maxDetails).flatMap(check =>
          check.kind === "fileInputs" && check.outcome === "passed" ? check.files : []));
        const files = report?.files ?? [];
        add("reportedFiles", inputs.size ? [...files].sort((a, b) => Number(inputs.has(b.path)) - Number(inputs.has(a.path))) : files,
          file => ({ path: file.path, digest: file.digest, referenceId: file.referenceId }));
        add("evidenceRefs", submission.evidenceRefs, ref => ref);
        add("checkRefs", submission.checkRefs, ref => ref);
      }
      const checks = item.checks.length <= maxDetails ? item.checks : [...item.checks].sort((left, right) =>
        Number(left.state === "PASSED" || left.state === "WAIVED") - Number(right.state === "PASSED" || right.state === "WAIVED"));
      add("recordedChecks", checks, check => ({ key: check.key, version: check.version,
        required: check.required, state: check.state, verifierKind: check.verifierKind }));
      const requested = review?.kind === "findingFix" || review?.kind === "focusedRecheck" ? review.findings : undefined;
      const scopedFindings = findings.filter(finding => (finding.subjectWorkItemId === workItemId ||
        finding.sourceReviewWorkItemId === workItemId || finding.fix?.workItemId === workItemId) &&
        (requested === undefined || requested.some(ref => ref.findingId === finding.findingId)));
      if (scopedFindings.length > maxDetails) scopedFindings.sort((a, b) => Number(a.lifecycle === "resolved") - Number(b.lifecycle === "resolved"));
      add("reviewFindings", scopedFindings, finding => ({ findingId: finding.findingId, generation: finding.generation,
        ...(requested ? { requestedGeneration: requested.find(ref => ref.findingId === finding.findingId)!.expectedGeneration } : {}),
        lifecycle: finding.lifecycle, subjectVersion: finding.subjectVersion, severity: finding.severity,
        requestedDisposition: excerpt(finding.requestedDisposition), fullArtifactRoute: finding.fullArtifactRoute }));
    }
    if (detailsOmitted) row.detailsOmitted = true;
    // Prefer a few entries from each category over allowing one large list to crowd out everything else.
    let size = bytes(row) + Number(result.items.length > 0);
    if (size > remainingBytes && !row.detailsOmitted) {
      row.detailsOmitted = true;
      size = bytes(row) + Number(result.items.length > 0);
    }
    while (size > remainingBytes && groups.length) {
      const largest = groups.reduce((a, b) => a.size >= b.size ? a : b);
      const last = largest.entries.pop();
      if (last === undefined) break;
      const removed = bytes(last) + Number(largest.entries.length > 0);
      largest.size -= removed;
      size -= removed;
    }
    let delivered = row;
    if (size > remainingBytes) {
      delivered = { workItemId, relation, detailsOmitted: true,
        ...(item ? { version: item.version, state: item.state } : { detailAvailability: "unavailable" }) };
      size = bytes(delivered) + Number(result.items.length > 0);
      if (size > remainingBytes) break;
    }
    result.items.push(delivered);
    result.omittedTasks--;
    remainingBytes -= size;
    const report = item?.submissions.at(-1)?.workReport;
    if (item && delivered === row && isRecord(row.latestSubmission) && report?.checks.length) {
      const scope = checkScope(item, task, report.repositoryChanges?.commitSha, row);
      if (Array.isArray(row.reportedChecks) && row.reportedChecks.length < report.checks.length) {
        const omittedTotals: Record<string, number> = {};
        for (const { outcome } of report.checks) omittedTotals[outcome] = (omittedTotals[outcome] ?? 0) + 1;
        annotations.push({ row, scope, omittedTotals });
      } else annotations.push({ row, scope });
    }
  }
  for (const { row, scope } of annotations) {
    const size = bytes({ reportedCheckScope: scope }) - 1;
    if (size > remainingBytes) continue;
    row.reportedCheckScope = scope;
    remainingBytes -= size;
  }
  for (const { row, omittedTotals } of annotations) {
    if (!omittedTotals) continue;
    const size = bytes({ reportedCheckTotals: omittedTotals }) - 1;
    if (size > remainingBytes) continue;
    row.reportedCheckTotals = omittedTotals;
    remainingBytes -= size;
  }
  // Optional annotations come last. Refer to the exact positions in reportedFiles so a
  // truncated or reordered list never silently reduces the set of required inputs.
  for (const { row } of annotations) {
    if (row.reportedCheckScope !== "sameBaseConfirmInputs" && row.reportedCheckScope !== "baseChanged") continue;
    const report = byId.get(String(row.workItemId))?.submissions.at(-1)?.workReport;
    if (!report?.checks.some(check => check.kind === "fileInputs") || report.source !== "taskOwner" || report.taskId !== row.workItemId ||
        report.repositoryChanges?.mode !== "commit" || report.checks.some(check => check.required && check.outcome !== "passed") ||
        new Set(report.checks.map(check => check.referenceId)).size !== report.checks.length ||
        new Set(report.files.map(file => file.path)).size !== report.files.length ||
        !Array.isArray(row.reportedChecks) || !Array.isArray(row.reportedFiles)) continue;
    const files = row.reportedFiles;
    for (const projected of row.reportedChecks) {
      if (!isRecord(projected) || projected.outcome !== "passed") continue;
      const check = report.checks.find(entry => entry.referenceId === projected.referenceId);
      if (check?.kind !== "fileInputs" || !check.files.length) continue;
      const indexes = check.files.map(path => files.findIndex(file => isRecord(file) && file.path === path));
      if (indexes.includes(-1)) continue;
      const fileInputs = Object.fromEntries(indexes.map(index => [index, "unconfirmed"]));
      const size = bytes({ fileInputs }) - 1;
      if (size > remainingBytes) continue;
      Object.assign(projected, { fileInputs });
      remainingBytes -= size;
    }
  }
  return result;
}

function isRecord(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reobserve only expressly declared inputs, once per path, in this turn's prepared checkout.
 * Never walk the workspace or carry a previous turn's positive observation through a read failure. */
export async function observeHandoffInputs(handoff: Handoff, root: string): Promise<Handoff> {
  if (!handoff.items.some(item => Array.isArray(item.reportedChecks) &&
      item.reportedChecks.some(check => isRecord(check) && isRecord(check.fileInputs)))) return handoff;
  const result = structuredClone(handoff);
  const budget = { remainingBytes: MAX_MANAGED_WORKSPACE_BYTES, signal: AbortSignal.timeout(1_000) };
  const seen = new Map<string, string | undefined>();
  for (const row of result.items) {
    if (!Array.isArray(row.reportedChecks) || !Array.isArray(row.reportedFiles)) continue;
    for (const check of row.reportedChecks) {
      if (!isRecord(check) || !isRecord(check.fileInputs)) continue;
      const inputs = check.fileInputs as Record<string, JsonValue>;
      for (const key of Object.keys(inputs)) {
        inputs[key] = "unconfirmed";
        const file = row.reportedFiles[Number(key)];
        if (!isRecord(file) || typeof file.path !== "string" || typeof file.digest !== "string" ||
            !/^sha256:[0-9a-f]{64}$/u.test(file.digest)) continue;
        const path = file.path;
        if (!seen.has(path)) {
          if (seen.size >= 64 || budget.signal.aborted || path.split(/[\\/]/u).some(part =>
            part.startsWith(".") || /^(?:node_modules|__pycache__|venv)$/iu.test(part))) continue;
          // Missing, linked, unstable or oversized inputs cannot establish a match.
          const snapshot = await captureSelectedWorkspaceEvidence(root, [path], undefined, budget).catch(() => undefined);
          seen.set(path, snapshot?.files[0]?.digest);
        }
        const digest = seen.get(path);
        if (digest) inputs[key] = digest === file.digest ? "matched" : "changed";
      }
    }
  }
  return result;
}

/** Prompt view only. The receipt-bound handoff and the related-work reader retain the full evidence. */
export function briefLinkedTaskHandoff(handoff: Handoff): Handoff {
  const items = handoff.items.map(item => {
    if (!isRecord(item.latestSubmission)) return item;
    const { reportedChecks, reportedFiles, evidenceRefs: _evidence, checkRefs: _checks, resolution, ...summary } = item;
    const { attemptId: _attempt, inputDigest: _input, workspaceDigest: _workspace, ...latestSubmission } = item.latestSubmission;
    const checks: readonly JsonObject[] = Array.isArray(reportedChecks) ? reportedChecks.filter(isRecord) : [];
    const passed = checks.flatMap(check => check.outcome === "passed" && !check.fileInputs && typeof check.name === "string" ? [check.name] : []);
    const outstanding = checks.filter(check => check.outcome !== "passed").map(({ referenceId: _reference, ...check }) => check);
    const files = Array.isArray(reportedFiles) ? reportedFiles.flatMap(file => isRecord(file) && typeof file.path === "string" ? [file.path] : []) : [];
    const ownerFileChecks = checks.flatMap(check => {
      if (!isRecord(check.fileInputs) || check.outcome !== "passed") return [];
      const entries = Object.entries(check.fileInputs);
      const changed = entries.flatMap(([index, state]) => state === "changed" ? [files[Number(index)]!] : []);
      const unknown = entries.flatMap(([index, state]) => state !== "matched" && state !== "changed" ? [files[Number(index)]!] : []);
      const matched = entries.length > 0 && entries.every(([index, state]) => state === "matched" && files[Number(index)] !== undefined);
      return [{ name: check.name!, status: changed.length ? "changed" : matched ? "matched" : "unconfirmed",
        ...(changed.length ? { changed } : {}), ...(unknown.length ? { unknown } : {}) }];
    });
    return {
      ...summary, latestSubmission,
      ...(resolution === undefined ? {} : { resolution: isRecord(resolution) && resolution.summary === latestSubmission.summary
        ? { code: resolution.code ?? null } : resolution }),
      ...(checks.length && !item.reportedCheckScope ? { reportedCheckScope: "historical" } : {}),
      ...(passed.length ? { ownerReportedPassed: passed } : {}),
      ...(ownerFileChecks.length ? { ownerFileChecks } : {}),
      ...(outstanding.length ? { ownerReportedOutstanding: outstanding } : {}),
      ...(files.length ? { reportedPaths: files } : {}),
    };
  });
  return { ...handoff, items };
}
