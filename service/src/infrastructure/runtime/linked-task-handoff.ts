/** Historical Task results selected from the same Jira snapshot as the assigned Task. */
import { limitAmount, type AdjustableLimitsPort, type JsonObject, type JsonValue,
  type ProjectJiraItem, type ProjectReviewFinding, type ReviewTaskContract } from "../../domain/index.js";
import type { LinkedTaskHandoffItem, ManagedWorkTaskContext, ManagerProjectContinuityContext, TaskPredecessorRelation } from "../../ports/index.js";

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
  if (commit !== assigned.baseCommit) return "baseChanged";
  if (item.latestResolution?.code !== "COMPLETED" || item.state !== "CLOSED" || item.reconciliationRequired ||
      item.checks.some(check => check.required && check.state !== "PASSED") || item.evidence.some(entry => entry.quarantined)) return "unsettled";
  return "sameBaseConfirmInputs";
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
        add("reportedFiles", report?.files ?? [], file => ({ path: file.path, digest: file.digest, referenceId: file.referenceId }));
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
  return result;
}

function isRecord(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Prompt view only. The receipt-bound handoff and the related-work reader retain the full evidence. */
export function briefLinkedTaskHandoff(handoff: Handoff): Handoff {
  const items = handoff.items.map(item => {
    if (!isRecord(item.latestSubmission)) return item;
    const { reportedChecks, reportedFiles, evidenceRefs: _evidence, checkRefs: _checks, resolution, ...summary } = item;
    const { attemptId: _attempt, inputDigest: _input, workspaceDigest: _workspace, ...latestSubmission } = item.latestSubmission;
    const checks: readonly JsonObject[] = Array.isArray(reportedChecks) ? reportedChecks.filter(isRecord) : [];
    const passed = checks.flatMap(check => check.outcome === "passed" && typeof check.name === "string" ? [check.name] : []);
    const outstanding = checks.filter(check => check.outcome !== "passed").map(({ referenceId: _reference, ...check }) => check);
    const files = Array.isArray(reportedFiles) ? reportedFiles.flatMap(file => isRecord(file) && typeof file.path === "string" ? [file.path] : []) : [];
    return {
      ...summary, latestSubmission,
      ...(resolution === undefined ? {} : { resolution: isRecord(resolution) && resolution.summary === latestSubmission.summary
        ? { code: resolution.code ?? null } : resolution }),
      ...(checks.length && !item.reportedCheckScope ? { reportedCheckScope: "historical" } : {}),
      ...(passed.length ? { ownerReportedPassed: passed } : {}),
      ...(outstanding.length ? { ownerReportedOutstanding: outstanding } : {}),
      ...(files.length ? { reportedPaths: files } : {}),
    };
  });
  return { ...handoff, items };
}
