/** ADR-203: bind friendly reporting inputs without treating owner observations as verified checks. */
import {
  bindTaskWorkReport, parseTaskWorkReportInput, taskReportDigest,
  type TaskWorkingSetReference, type TaskWorkReport, type TaskWorkReportInput,
} from "../domain/index.js";
import type { AgentTaskUpdate } from "../ports/index.js";

/** Merges report references into the update with deduplication and explicit limits; reported checks keep their owner-observation standing. */
export function withTaskWorkReport(update: AgentTaskUpdate, report: TaskWorkReport): AgentTaskUpdate {
  const checkRefs = [...new Set([...update.checkRefs, ...report.checks.map(check => check.referenceId)])];
  const evidenceRefs = [...new Set([...(update.evidenceRefs ?? []), ...report.files.map(file => file.referenceId)])];
  if (checkRefs.length > 64 || evidenceRefs.length > 64) throw new Error("TASK_REPORT_REFERENCES_LIMIT_EXCEEDED");
  return { ...update, workReport: report, checkRefs, evidenceRefs };
}

/** Normalizes friendly checkpoint fields against observed files and references, preserving unresolved optional evidence as uncertainty rather than claiming completion. */
export function prepareTaskCheckpoint(value: unknown, scope: {
  readonly taskId: string; readonly attemptId: string; readonly workspaceDigest: string;
  readonly digest: (preimage: string) => string;
  readonly files: readonly { readonly relativePath: string; readonly digest: string }[];
  readonly references: readonly TaskWorkingSetReference[];
}): { payload: unknown; inputDigest: string; workReport?: TaskWorkReport; warnings: readonly string[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("TASK_WORKING_SET_PAYLOAD_INVALID");
  const original = value as Record<string, unknown>;
  const { summary, files, checks, ...payload } = structuredClone(original);
  for (const field of ["workUnits", "observations", "verifications", "unresolvedItems", "changedResources"]) {
    if (payload[field] !== undefined && !Array.isArray(payload[field])) throw new Error("TASK_WORKING_SET_PAYLOAD_INVALID");
  }
  const workspace = { referenceKind: "workspaceSnapshot", referenceId: `workspace:${scope.taskId}` };
  const warnings: string[] = [];
  const unresolved: unknown[] = [];
  const checksWithMissingFiles = new Set<string>();
  let report: TaskWorkReport | undefined;
  if (files !== undefined || checks !== undefined) {
    const input = parseTaskWorkReportInput({ files, checks });
    const paths = [...new Set([...input.files, ...input.checks.flatMap(check => check.files)])];
    if (paths.length > 64) throw new Error("TASK_REPORT_FILES_LIMIT_EXCEEDED");
    const availableFiles = new Set(scope.files.map(file => file.relativePath));
    const missing = paths.filter(path => !availableFiles.has(path));
    for (const path of missing) {
      warnings.push(`files[${paths.indexOf(path)}]`);
      unresolved.push({ unresolvedItemId: `unresolved-file:${taskReportDigest(path, scope.digest).slice(7)}`, kind: "uncertainty",
        summary: `Supporting file was not found in this Task's workspace snapshot: ${path}`,
        subjects: [workspace], evidence: [] });
    }
    // A checkpoint saves unfinished work. Bind only observed files, preserving
    // missing coordinates as uncertainty; completion still uses strict binding.
    report = bindTaskWorkReport({
      files: input.files.filter(path => availableFiles.has(path)),
      checks: input.checks.map(({ kind, ...check }) => {
        const files = check.files.filter(path => availableFiles.has(path));
        // A partial checkpoint must never turn an incomplete input set into a match.
        if (!kind || kind === "fileInputs" && files.length !== check.files.length) return { ...check, files };
        return { ...check, kind, files };
      }),
    }, scope);
    report = { ...report, inputDigest: taskReportDigest(input, scope.digest) };
    input.checks.forEach((check, index) => {
      if (check.files.some(path => !availableFiles.has(path))) checksWithMissingFiles.add(report!.checks[index]!.referenceId);
    });
  }
  if (summary !== undefined) {
    if (typeof summary !== "string" || !summary.trim() || summary.length > 4_096 || summary.includes("\0")) throw new Error("TASK_WORKING_SET_PAYLOAD_INVALID");
    if (payload.workUnits === undefined || (Array.isArray(payload.workUnits) && payload.workUnits.length === 0)) {
      payload.workUnits = [{ workUnitId: `owner-work:${taskReportDigest(summary, scope.digest).slice(7)}`, workKind: "ownerReport",
        label: summary, status: "active", subject: workspace, evidence: [] }];
    } else {
      payload.observations = [...(Array.isArray(payload.observations) ? payload.observations : []), {
        observationId: `owner-note:${taskReportDigest(summary, scope.digest).slice(7)}`, standing: "observation", summary, subjects: [workspace], evidence: [],
      }];
    }
  }
  const available = new Set(scope.references.map(ref => `${ref.referenceKind}\0${ref.referenceId}`));
  // Only optional supporting coordinates can degrade into an unresolved note.
  // Required subjects and cross-Task/workspace references still go through strict authorization.
  /** Converts only well-shaped, unavailable optional evidence coordinates into unresolved notes; other shapes remain for strict downstream validation. */
  const optional = (value: unknown, field: string): unknown | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const ref = value as Record<string, unknown>;
    if (Object.keys(ref).some(key => !["referenceKind", "referenceId"].includes(key)) ||
      typeof ref.referenceKind !== "string" || typeof ref.referenceId !== "string" ||
      !["check", "evidence", "artifact"].includes(ref.referenceKind) ||
      available.has(`${ref.referenceKind}\0${ref.referenceId}`)) return value;
    if (!ref.referenceId.trim() || ref.referenceId.length > 1_024 || /[\0\r\n]/u.test(ref.referenceId)) return value;
    warnings.push(field);
    unresolved.push({ unresolvedItemId: `unresolved-ref:${taskReportDigest([field, ref], scope.digest).slice(7)}`, kind: "uncertainty",
      summary: `Unresolved optional reference at ${field}: ${ref.referenceKind} ${ref.referenceId}`,
      subjects: [workspace], evidence: [] });
    return null;
  };
  for (const section of ["workUnits", "observations", "unresolvedItems"] as const) {
    if (!Array.isArray(payload[section])) continue;
    payload[section] = payload[section].map((unit: unknown, index: number) => {
      if (!unit || typeof unit !== "object" || Array.isArray(unit)) return unit;
      const item = unit as Record<string, unknown>;
      if (!Array.isArray(item.evidence)) return unit;
      return { ...item, evidence: item.evidence.flatMap((ref, i) => {
        const normalized = optional(ref, `${section}[${index}].evidence[${i}]`);
        return normalized === null && ref !== null ? [] : [normalized];
      }) };
    });
  }
  if (Array.isArray(payload.verifications)) payload.verifications = payload.verifications.map((value: unknown, index: number) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const verification = value as Record<string, unknown>;
    return { ...verification, receipt: optional(verification.receipt, `verifications[${index}].receipt`) };
  });
  if (unresolved.length) payload.unresolvedItems = [...(Array.isArray(payload.unresolvedItems) ? payload.unresolvedItems : []), ...unresolved];
  if (report) {
    payload.verifications = [...(Array.isArray(payload.verifications) ? payload.verifications : []), ...report.checks.map(check => ({
      verificationId: check.referenceId, checkKind: check.name, outcome: check.outcome, receipt: null,
      limitations: ["Task-owner observation; not independently verified by Orchestra.",
        ...(checksWithMissingFiles.has(check.referenceId) ? ["Some supporting files could not be bound; see unresolved items."] : [])],
    }))];
    // Supporting files may be unchanged; a bound observation is not a change claim.
  }
  return { payload, inputDigest: taskReportDigest(original, scope.digest), ...(report ? { workReport: report } : {}), warnings };
}

/** Parses report input only when the caller supplied reporting fields, preserving absence as distinct from an empty report. */
export function taskReportInput(body: Record<string, unknown>): TaskWorkReportInput | undefined {
  return body.files === undefined && body.checks === undefined && body.reportOnly === undefined && body.repositoryChanges === undefined ? undefined
    : parseTaskWorkReportInput({ files: body.files, checks: body.checks,
      ...(body.reportOnly === undefined ? {} : { reportOnly: body.reportOnly }),
      ...(body.repositoryChanges === undefined ? {} : { repositoryChanges: body.repositoryChanges }) });
}
