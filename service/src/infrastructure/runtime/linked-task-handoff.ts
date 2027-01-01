/** Historical Task results selected from the same Jira snapshot as the assigned Task. */
import { limitAmount, ownedPathsOverlap, type AdjustableLimitsPort, type JsonObject, type JsonValue,
  type ProjectJiraItem, type ProjectReviewFinding, type ReviewTaskContract } from "../../domain/index.js";
import type { LinkedTaskHandoffItem, ManagedWorkTaskContext, ManagerProjectContinuityContext, TaskPredecessorRelation } from "../../ports/index.js";
import { MAX_MANAGED_WORKSPACE_BYTES } from "./managed-workspace-limits.js";
import { captureSelectedWorkspaceEvidence } from "./workspace-snapshot-evidence.js";
import { observeSourceKnowledge } from "./task-source-knowledge.js";

type Handoff = NonNullable<ManagerProjectContinuityContext["linkedTaskHandoff"]>;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

// Require a real subject match. Common Task instructions and file extensions alone
// would otherwise select the same latest build for almost every new assignment.
const generic = new Set(("about after agent also analysis build changes check checks code complete completed current done " +
  "existing files from have implementation into latest must only project report results review should source " +
  "submit submitted task test tests that their this update using verify what when which with work your").split(" "));
function subjects(value: string): Set<string> {
  return new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length >= 4 && !generic.has(word) && !/^\d+$/u.test(word)));
}

/** A failure is a caution, never a solution. Admit typed causes or exact failed
 * check identities, without a runtime message, private diagnostics or a retry hint. */
function recordedFailure(item: ProjectJiraItem, failures: ManagerProjectContinuityContext["workActivationFailures"]): JsonObject | undefined {
  const attempt = failures.findLast(f => f.workItemId === item.id && f.workItemVersion === item.version);
  if (attempt) {
    const failure = attempt.executionFailure;
    if (!failure || !["notStarted", "completed"].includes(failure.effect) || failure.recovery === "reconcile" ||
        failure.identity.taskId !== undefined && failure.identity.taskId !== item.id ||
        !/^[A-Z][A-Z0-9_]{2,127}$/u.test(failure.cause) ||
        /(?:CANCEL|WITHDRAW|UNKNOWN|UNCERTAIN|ABORT)/u.test(failure.cause)) return undefined;
    return { stage: failure.stage, cause: failure.cause, effect: failure.effect };
  }
  const failed = item.checks.find(check => check.state === "FAILED" && /^[\w.:-]{1,96}$/u.test(check.key) &&
    item.evidence.some(entry => entry.outcome === "failed" && entry.checkKey === check.key &&
      entry.checkVersion === check.version && check.evidenceIds.includes(entry.id)));
  return failed ? { cause: "CHECK_FAILED", check: failed.key, version: failed.version } : undefined;
}

/** Reuse only owner evidence from the current, authorized project projection. This is
 * context, never a new Jira relationship, scope, completion grant or access to a thread. */
export function withRelevantTaskHistory(
  linked: Handoff | undefined, links: ReadonlyMap<string, TaskPredecessorRelation>,
  project: ManagerProjectContinuityContext, task: ManagedWorkTaskContext, query: string, limits: AdjustableLimitsPort,
): Handoff | undefined {
  const room = Math.min(limits.value("memoryBriefRecords"), limits.value("subagentRelatedTasks") - (linked?.items.length ?? 0));
  if (room <= 0 || project.jira.contextForm === "index" || linked?.omittedTasks || !project.projectMemory.length) return linked;
  const git = task.executionContract?.git;
  const paths = git?.ownedPaths ?? [];
  const terms = subjects(query.slice(0, 8192));
  const pins = new Map((task.executionContract?.reviewedAssets ?? task.managerTask?.reviewedAssets ?? [])
    .map(asset => [asset.assetId, asset]));
  if (!terms.size && !paths.length && !pins.size) return linked;
  const heads = new Map<string, ManagerProjectContinuityContext["projectMemory"][number]>();
  for (const note of project.projectMemory) {
    if (note.factKind !== "jira") continue;
    const prior = heads.get(note.recordId);
    if (!prior || prior.version < note.version) heads.set(note.recordId, note);
  }
  const candidates = project.jira.items.flatMap(item => {
    if (item.id === task.workItemId || item.level !== "task" || item.detail === "summary" ||
        item.reconciliationRequired || item.evidence.some(e => e.quarantined)) return [];
    const completed = item.state === "CLOSED" && item.latestResolution?.code === "COMPLETED";
    if (completed ? links.has(item.id) || item.checks.some(c => c.required && c.state !== "PASSED") :
      !(item.state === "IN_PROGRESS" || item.state === "CLOSED" && item.latestResolution?.code === "FAILED")) return [];
    const note = heads.get(`observed:jira:${item.id}`);
    if (!note || note.version !== item.version || note.origin !== "orchestraObserved" || note.trust !== "authorized_data" ||
        note.classification !== "internal" || note.epistemic !== "verified" || note.governance !== "accepted") return [];
    const prior = item.executionContract?.git;
    if (prior && (prior.repositoryId !== git?.repositoryId || prior.repositoryGeneration !== git.repositoryGeneration)) return [];
    // Match a revision across changing Task names and ownership. A different revision
    // or digest invalidates this automatic match even if the old title still matches.
    const common = item.executionContract?.reviewedAssets?.filter(asset => pins.has(asset.assetId)) ?? [];
    if (common.some(asset => {
      const pinned = pins.get(asset.assetId)!;
      return pinned.revision !== asset.revision || pinned.sha256 !== asset.sha256;
    })) return [];
    const failure = completed ? undefined : recordedFailure(item, project.workActivationFailures ?? []);
    if (!completed && !failure) return [];
    const submitted = item.submissions.at(-1);
    const report = submitted?.workReport;
    if (completed && (!submitted || report && (report.taskId !== item.id || report.source !== "taskOwner" ||
        report.checks.some(check => check.required && check.outcome !== "passed")))) return [];
    const files = [...(prior?.ownedPaths ?? []), ...(report?.repositoryChanges?.paths ?? []).slice(0, 64),
      ...(report?.files ?? []).slice(0, 64).map(file => file.path)];
    const overlap = paths.length && files.some(file => paths.some(path => ownedPathsOverlap(file, path)));
    const title = subjects(item.title);
    const label = subjects(`${completed ? submitted?.summary.slice(0, 1024) : ""} ${files.join(" ").slice(0, 1024)}`);
    let score = links.has(item.id) ? 200 : common.length ? 150 : overlap ? 100 : 0;
    for (const word of title) if (terms.has(word)) score += 3;
    for (const word of label) if (terms.has(word)) score++;
    return score >= 2 ? [{ item, score, at: submitted?.submittedAt ?? note.freshness, failure }] : [];
  }).sort((a, b) => b.score - a.score || b.at.localeCompare(a.at) || a.item.id.localeCompare(b.item.id));
  if (!candidates.length) return linked;

  // Allocate only the bytes left by explicitly linked results, including their file
  // check annotations. An automatic memory can never crowd out a declared dependency.
  const result = { items: [...(linked?.items ?? [])], omittedTasks: 0, detailsTool: "get_current_task_context" as const };
  let remaining = limitAmount(limits, "memoryBriefKib") - bytes(result);
  for (const { item, failure } of candidates.slice(0, room)) {
    const existing = result.items.findIndex(row => row.workItemId === item.id);
    if (failure && existing >= 0) {
      const prior = result.items[existing]!;
      const updated = { ...prior, historicalFailure: failure };
      const size = bytes(updated) - bytes(prior);
      if (size <= remaining) {
        result.items[existing] = updated;
        remaining -= size;
      }
      continue;
    }
    const row: LinkedTaskHandoffItem | undefined = failure
      ? { workItemId: item.id, version: item.version, relation: "projectHistory", historicalFailure: failure }
      : linkedTaskHandoff(task, new Map([[item.id, "projectHistory"]]), undefined, [item], [], false, limits)?.items[0];
    if (!row || !failure && !row.latestSubmission) continue;
    const size = bytes(row) + Number(result.items.length > 0);
    if (size > remaining) continue;
    result.items.push(row);
    remaining -= size;
  }
  return result.items.some((row, index) => linked?.items[index] !== row) ? result : linked;
}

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
export function linkedTaskHandoff(task: ManagedWorkTaskContext, links: ReadonlyMap<string, TaskPredecessorRelation | "projectHistory">, review: ReviewTaskContract | undefined,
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
  const requested = review?.kind === "findingFix" || review?.kind === "focusedRecheck" ? review.findings : undefined;
  const byTask = new Map<string, ProjectReviewFinding[]>();
  for (const finding of findings) {
    if (requested && !requested.some(ref => ref.findingId === finding.findingId)) continue;
    for (const id of new Set([finding.subjectWorkItemId, finding.sourceReviewWorkItemId, finding.fix?.workItemId])) {
      if (!id || !sources.has(id)) continue;
      const rows = byTask.get(id) ?? [];
      rows.push(finding);
      byTask.set(id, rows);
    }
  }
  const findingIdentity = (finding: ProjectReviewFinding) => ({
    findingId: finding.findingId, generation: finding.generation, lifecycle: finding.lifecycle,
    ...(requested ? { requestedGeneration: requested.find(ref => ref.findingId === finding.findingId)!.expectedGeneration } : {}),
  });
  // Reserve the identities of unresolved evidence before spending the shared byte budget
  // on successful checks, paths and prose. Keep the original link order and retrieval grants.
  const reserved = new Map<string, { row: LinkedTaskHandoffItem; size: number }>();
  let remainingBytes = byteLimit - bytes(result);
  let considered = 0;
  for (const [workItemId, relation] of sources) {
    if (++considered > maxRows || indexed) break;
    const item = byId.get(workItemId);
    if (!item || item.detail === "summary") continue;
    const latest = item.submissions.at(-1);
    const outstanding = latest?.workReport?.checks.filter(c => c.outcome !== "passed") ?? [];
    const pending = item.checks.filter(c => c.state !== "PASSED" && c.state !== "WAIVED");
    const open = byTask.get(workItemId)?.filter(f => f.lifecycle !== "resolved") ?? [];
    const risks = latest?.risks ?? [];
    if (!outstanding.length && !pending.length && !open.length && !risks.length && !item.reconciliationRequired &&
        item.latestResolution?.code !== "FAILED" && !item.waitReason) continue;
    const base = { workItemId, relation, version: item.version, state: item.state, detailsOmitted: true,
      ...(review?.kind === "consolidatedReview" && relation === "reviewSubject" ? { requestedVersion: review.subjectVersion } : {}),
      ...(latest ? { latestSubmission: { id: latest.id } } : {}),
      ...(item.reconciliationRequired ? { reconciliationRequired: true } : {}),
      ...(item.latestResolution?.code === "FAILED" ? { resolution: { code: "FAILED" } } : {}),
    };
    const compact: LinkedTaskHandoffItem = {
      ...base,
      ...(outstanding.length ? { reportedChecks: outstanding.slice(0, maxDetails).map(({ name, outcome, required }) =>
        ({ name, outcome, required })) } : {}),
      ...(pending.length ? { recordedChecks: pending.slice(0, maxDetails).map(({ key, version, state, required }) =>
        ({ key, version, state, required })) } : {}),
      ...(open.length ? { reviewFindings: open.slice(0, maxDetails).map(findingIdentity) } : {}),
      ...(risks.length ? { reportedRiskCount: risks.length } : {}),
      ...(item.waitReason ? { waitKind: item.waitKind } : {}),
    };
    const row = bytes(compact) + 1 <= remainingBytes ? compact : {
      ...base, outstandingChecks: outstanding.length, failedChecks: outstanding.filter(c => c.outcome === "failed").length,
      pendingRecordedChecks: pending.length, openFindings: open.length, reportedRiskCount: risks.length,
    };
    const size = bytes(row) + 1;
    if (size > remainingBytes) continue;
    reserved.set(workItemId, { row, size });
    remainingBytes -= size;
  }
  // Allocate any remaining space to Task coordinates before adding optional detail.
  const coordinates = new Map<string, { row: LinkedTaskHandoffItem; size: number }>();
  considered = 0;
  for (const [workItemId, relation] of sources) {
    if (++considered > maxRows) break;
    if (reserved.has(workItemId)) continue;
    const item = byId.get(workItemId);
    const row = { workItemId, relation, ...(item ? { version: item.version, state: item.state, detailsOmitted: true }
      : { detailAvailability: "unavailable" }) };
    const size = bytes(row) + Number(considered > 1);
    if (size > remainingBytes) continue;
    coordinates.set(workItemId, { row, size });
    remainingBytes -= size;
  }
  considered = 0;
  for (const [workItemId, relation] of sources) {
    if (++considered > maxRows) break;
    const reserve = reserved.get(workItemId);
    const fallback = reserve ?? coordinates.get(workItemId);
    if (!fallback) continue;
    remainingBytes += fallback.size;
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
      if (item.reconciliationRequired) row.reconciliationRequired = true;
    }
    if (item && row.detailAvailability === undefined) {
      const history = relation === "projectHistory";
      if (!history) row.resolution = item.latestResolution ? { code: item.latestResolution.code, summary: excerpt(item.latestResolution.summary) } : null;
      const submission = item.submissions.at(-1);
      row.latestSubmission = null;
      if (submission) {
        const report = submission.workReport;
        const commit = report?.repositoryChanges?.commitSha;
        const base = task.executionContract?.git?.baseCommit;
        row.latestSubmission = { id: submission.id, submittedAt: submission.submittedAt, summary: excerpt(submission.summary),
          ...(report && !history ? { attemptId: report.attemptId, inputDigest: report.inputDigest, workspaceDigest: report.workspaceDigest } : {}),
          ...(commit ? { commitSha: commit } : {}),
          currentTaskBase: !commit || !base ? "unconfirmed" : commit === base ? "sameCommit" : "differentCommit" };
        const checks = report?.checks ?? [];
        // Surface failed or unrun checks first when the results cannot all fit.
        const ordered = checks.length <= maxDetails ? checks : [...checks].sort((a, b) => Number(a.outcome === "passed") - Number(b.outcome === "passed"));
        add("reportedChecks", ordered, c => ({ name: c.name, outcome: c.outcome, required: c.required,
          details: excerpt(c.details), referenceId: c.referenceId }));
        add("reportedRisks", submission.risks, excerpt);
        if (!history) add("artifactRefs", submission.artifactRefs, ref => ref);
        const inputs = new Set(ordered.slice(0, maxDetails).flatMap(check =>
          check.kind === "fileInputs" && check.outcome === "passed" ? check.files : []));
        const files = report?.files ?? [];
        add("reportedFiles", inputs.size ? [...files].sort((a, b) => Number(inputs.has(b.path)) - Number(inputs.has(a.path))) : files,
          file => ({ path: file.path, digest: file.digest, referenceId: file.referenceId }));
        if (history) {
          const paths = report?.repositoryChanges?.paths ?? item.executionContract?.git?.ownedPaths ?? [];
          if (!files.length) add("priorScope", paths, path => path);
          // Earlier failure reasons can save the next owner from repeating a failed approach.
          // Do not carry the superseded solution or its successes forward.
          const prior = item.submissions.at(-2)?.workReport;
          if (prior?.source === "taskOwner" && prior.taskId === item.id) {
            add("previouslyFailed", prior.checks.filter(check => check.outcome === "failed"),
              check => ({ name: check.name, reason: excerpt(check.details) }));
          }
        } else {
          add("evidenceRefs", submission.evidenceRefs, ref => ref);
          add("checkRefs", submission.checkRefs, ref => ref);
        }
      }
      const checks = item.checks.length <= maxDetails ? item.checks : [...item.checks].sort((left, right) =>
        Number(left.state === "PASSED" || left.state === "WAIVED") - Number(right.state === "PASSED" || right.state === "WAIVED"));
      add("recordedChecks", checks, check => ({ key: check.key, version: check.version,
        required: check.required, state: check.state, verifierKind: check.verifierKind }));
      const scopedFindings = byTask.get(workItemId) ?? [];
      if (scopedFindings.length > maxDetails) scopedFindings.sort((a, b) => Number(a.lifecycle === "resolved") - Number(b.lifecycle === "resolved"));
      add("reviewFindings", scopedFindings, finding => ({ ...findingIdentity(finding),
        subjectVersion: finding.subjectVersion, severity: finding.severity,
        requestedDisposition: excerpt(finding.requestedDisposition), fullArtifactRoute: finding.fullArtifactRoute }));
    }
    if (detailsOmitted) row.detailsOmitted = true;
    // Prefer a few entries from each category over allowing one large list to crowd out everything else.
    let size = bytes(row) + Number(result.items.length > 0);
    if (size > remainingBytes && !row.detailsOmitted) {
      row.detailsOmitted = true;
      size = bytes(row) + Number(result.items.length > 0);
    }
    while (!reserve && size > remainingBytes && groups.length) {
      const largest = groups.reduce((a, b) => a.size >= b.size ? a : b);
      const last = largest.entries.pop();
      if (last === undefined) break;
      const removed = bytes(last) + Number(largest.entries.length > 0);
      largest.size -= removed;
      size -= removed;
    }
    let delivered = row;
    if (size > remainingBytes) {
      delivered = fallback.row;
      size = bytes(delivered) + Number(result.items.length > 0);
    }
    result.items.push(delivered);
    result.omittedTasks--;
    remainingBytes -= size;
    const report = item?.submissions.at(-1)?.workReport;
    if (item && delivered === row && isRecord(row.latestSubmission) && report && (report.checks.length || report.files.length)) {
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
  // The report's cited file set also binds historical findings, independent of whether
  // the owner declared a reusable check. Never certify a partial set of citations.
  for (const { row } of annotations) {
    const item = byId.get(String(row.workItemId));
    const prior = item?.executionContract?.git;
    const git = task.executionContract?.git;
    // An investigation can cite files without making a commit. Compare those file
    // hashes too, but keep its checks historical unless they met the stricter gate above.
    if (row.reportedCheckScope !== "sameBaseConfirmInputs" && row.reportedCheckScope !== "baseChanged" &&
        !(row.relation === "projectHistory" && prior && git && prior.repositoryId === git.repositoryId &&
          prior.repositoryGeneration === git.repositoryGeneration)) continue;
    const report = item?.submissions.at(-1)?.workReport;
    if (!report || report.source !== "taskOwner" || report.taskId !== row.workItemId ||
        !Array.isArray(row.reportedFiles) || !row.reportedFiles.length ||
        new Set(report.files.map(file => file.path)).size !== report.files.length) continue;
    const sourceInputs = row.reportedFiles.map(() => "unconfirmed");
    const annotation = { sourceInputs, ...(report.files.length > sourceInputs.length ? { partialSources: true } : {}) };
    const size = bytes(annotation) - 1;
    if (size > remainingBytes) continue;
    Object.assign(row, annotation);
    remainingBytes -= size;
  }
  return result;
}

function isRecord(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type SourceRead = { digest: string; sizeBytes: number };

/** Pair one local source scan with one handoff in the same preparation. Keep
 * verified facts private to this checkout, never in the prompt or inventory.
 * A skipped, failed or superseded scan falls back to independent observations. */
export function taskFileObservations(root: string, input: Handoff) {
  let fresh: { reads: ReadonlyMap<string, SourceRead>; current: () => boolean } | undefined;
  const sourceKnowledge: typeof observeSourceKnowledge = async (task, checkout, paths, output, limits, inventory, current) => {
    fresh = undefined;
    const verified = new Map<string, SourceRead>();
    const knowledge = await observeSourceKnowledge(task, checkout, paths, output, limits, inventory, current,
      (path, digest, sizeBytes) => verified.set(path, { digest, sizeBytes }));
    if (checkout === root && current?.() !== false) fresh = { reads: verified, current: current ?? (() => true) };
    return knowledge;
  };
  const handoff = () => {
    const reads = fresh?.current() ? fresh.reads : undefined;
    fresh = undefined;
    return refreshInputs(input, root, reads);
  };
  return { sourceKnowledge, handoff };
}

/** Reobserve only expressly declared inputs, once per path, in this turn's prepared checkout.
 * Never walk the workspace or carry a previous turn's positive observation through a read failure. */
export async function observeHandoffInputs(handoff: Handoff, root: string): Promise<Handoff> {
  return refreshInputs(handoff, root);
}

async function refreshInputs(handoff: Handoff, root: string, reads?: ReadonlyMap<string, SourceRead>): Promise<Handoff> {
  if (!handoff.items.some(item => Array.isArray(item.sourceInputs) || Array.isArray(item.reportedChecks) &&
      item.reportedChecks.some(check => isRecord(check) && isRecord(check.fileInputs)))) return handoff;
  const result = structuredClone(handoff);
  const budget = { remainingBytes: MAX_MANAGED_WORKSPACE_BYTES, signal: AbortSignal.timeout(1_000) };
  const seen = new Map<string, string | undefined>();
  const observe = async (file: JsonValue | undefined) => {
    if (!isRecord(file) || typeof file.path !== "string" || typeof file.digest !== "string" ||
        !/^sha256:[0-9a-f]{64}$/u.test(file.digest)) return "unconfirmed";
    const path = file.path;
    if (!seen.has(path)) {
      if (seen.size >= 64 || budget.signal.aborted || path.split(/[\\/]/u).some(part =>
        part.startsWith(".") || /^(?:node_modules|__pycache__|venv)$/iu.test(part))) return "unconfirmed";
      const source = reads?.get(path);
      if (source) {
        // Reuse the verified digest, never the scan's independent byte allowance.
        const fits = source.sizeBytes <= budget.remainingBytes;
        if (fits) budget.remainingBytes -= source.sizeBytes;
        seen.set(path, fits ? source.digest : undefined);
      } else {
        // Missing, linked, unstable or oversized inputs cannot establish a match.
        const snapshot = await captureSelectedWorkspaceEvidence(root, [path], undefined, budget).catch(() => undefined);
        seen.set(path, snapshot?.files[0]?.digest);
      }
    }
    const digest = seen.get(path);
    return !digest ? "unconfirmed" : digest === file.digest ? "matched" : "changed";
  };
  // Prioritize the owner's explicit deterministic check inputs before historical hints.
  for (const row of result.items) {
    if (!Array.isArray(row.reportedChecks) || !Array.isArray(row.reportedFiles)) continue;
    for (const check of row.reportedChecks) {
      if (!isRecord(check) || !isRecord(check.fileInputs)) continue;
      const inputs = check.fileInputs as Record<string, JsonValue>;
      for (const key of Object.keys(inputs)) {
        inputs[key] = await observe(row.reportedFiles[Number(key)]);
      }
    }
  }
  for (const row of result.items) {
    if (!Array.isArray(row.sourceInputs) || !Array.isArray(row.reportedFiles)) continue;
    for (let index = 0; index < row.sourceInputs.length; index++) {
      row.sourceInputs[index] = await observe(row.reportedFiles[index]);
    }
  }
  return result;
}

/** Prompt view only. The receipt-bound handoff and the related-work reader retain the full evidence. */
export function briefLinkedTaskHandoff(handoff: Handoff): Handoff {
  const items = handoff.items.map(item => {
    if (!isRecord(item.latestSubmission)) return item;
    const { reportedChecks, reportedFiles, sourceInputs, evidenceRefs: _evidence, checkRefs: _checks, resolution, ...summary } = item;
    const { attemptId: _attempt, inputDigest: _input, workspaceDigest: _workspace, ...latestSubmission } = item.latestSubmission;
    const checks: readonly JsonObject[] = Array.isArray(reportedChecks) ? reportedChecks.filter(isRecord) : [];
    const passed = checks.flatMap(check => check.outcome === "passed" && !check.fileInputs && typeof check.name === "string" ? [check.name] : []);
    const outstanding = checks.filter(check => check.outcome !== "passed").map(({ referenceId: _reference, ...check }) => check);
    const files = Array.isArray(reportedFiles) ? reportedFiles.flatMap(file => isRecord(file) && typeof file.path === "string" ? [file.path] : []) : [];
    const changes = Array.isArray(sourceInputs) ? {
      changed: files.filter((_, index) => sourceInputs[index] === "changed"),
      unconfirmed: files.filter((_, index) => sourceInputs[index] === "unconfirmed"),
    } : undefined;
    const sourceStatus = changes?.changed.length ? "changed" :
      Array.isArray(sourceInputs) && files.length && sourceInputs.length === files.length &&
      !item.partialSources && sourceInputs.every(status => status === "matched") ? "matched" : "unconfirmed";
    const stale = item.relation === "projectHistory" && changes !== undefined && sourceStatus !== "matched";
    const { summary: _staleSummary, ...submissionCoordinates } = latestSubmission;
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
      ...summary, latestSubmission: stale ? submissionCoordinates : latestSubmission,
      ...(changes || item.relation === "projectHistory" ? { sourceStatus } : {}),
      ...(changes?.changed.length ? { changedPaths: changes.changed } : {}),
      ...(changes?.unconfirmed.length ? { unconfirmedPaths: changes.unconfirmed } : {}),
      ...(resolution === undefined ? {} : { resolution: isRecord(resolution) && resolution.summary === latestSubmission.summary
        ? { code: resolution.code ?? null } : resolution }),
      ...(checks.length && !item.reportedCheckScope ? { reportedCheckScope: "historical" } : {}),
      ...(passed.length && !stale ? { ownerReportedPassed: passed } : {}),
      ...(ownerFileChecks.length ? { ownerFileChecks } : {}),
      ...(outstanding.length ? { ownerReportedOutstanding: outstanding } : {}),
      // Stale history already lists every changed/unconfirmed path. Avoid echoing those paths twice.
      ...(files.length && (!stale || files.length !== (changes?.changed.length ?? 0) + (changes?.unconfirmed.length ?? 0))
        ? { reportedPaths: files } : files.length ? { details: {
          tool: "get_current_task_context", section: "handoff", recordId: item.workItemId } } : {}),
    };
  });
  return { ...handoff, items };
}
