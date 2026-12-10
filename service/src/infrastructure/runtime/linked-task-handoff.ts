/** Historical Task results selected from the same Jira snapshot as the assigned Task. */
import { limitAmount, type AdjustableLimitsPort, type JsonValue,
  type ProjectJiraItem, type ProjectReviewFinding, type ReviewTaskContract } from "../../domain/index.js";
import type { LinkedTaskHandoffItem, ManagedWorkTaskContext, ManagerProjectContinuityContext, TaskPredecessorRelation } from "../../ports/index.js";

type Handoff = NonNullable<ManagerProjectContinuityContext["linkedTaskHandoff"]>;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** Bound each list before projecting it, then fit the combined result to the brief's UTF-8 budget. */
export function linkedTaskHandoff(task: ManagedWorkTaskContext, links: ReadonlyMap<string, TaskPredecessorRelation>, review: ReviewTaskContract | undefined,
  items: readonly ProjectJiraItem[], findings: readonly ProjectReviewFinding[], indexed: boolean,
  limits: AdjustableLimitsPort): Handoff | undefined {
  if (links.size === 0) return undefined;
  const result = { items: [] as LinkedTaskHandoffItem[], omittedTasks: links.size, detailsTool: "get_related_work" as const };
  const byId = new Map(items.filter(item => links.has(item.id)).map(item => [item.id, item]));
  const maxRows = limits.value("subagentRelatedTasks");
  const maxDetails = limits.value("memoryBriefRecords");
  const maxText = limits.value("replyExcerptCharacters");
  const byteLimit = limitAmount(limits, "memoryBriefKib");
  let remainingBytes = byteLimit - bytes(result);
  for (const [workItemId, relation] of links) {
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
      add("recordedChecks", item.checks, check => ({ key: check.key, version: check.version,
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
  }
  return result;
}
