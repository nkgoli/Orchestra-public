/** PM-134: attributable Task-owner checks, not an independent verification claim. */
export interface TaskSelfCheckReport {
  readonly criteria: readonly { readonly criterionIndex: number; readonly passed: boolean; readonly checkRef: string; readonly evidenceRefs: readonly string[] }[];
  readonly evidence: readonly { readonly requirementIndex: number; readonly refs: readonly string[] }[];
}

/** Parses bounded, nonempty check and evidence lists and rejects duplicate criterion or requirement indexes. */
export function parseTaskSelfCheckReport(value: unknown): TaskSelfCheckReport {
  const report = object(value, ["criteria", "evidence"]);
  const criteria = list(report.criteria).map((value) => {
    const item = object(value, ["criterionIndex", "passed", "checkRef", "evidenceRefs"]);
    if (typeof item.passed !== "boolean") fail();
    return { criterionIndex: index(item.criterionIndex), passed: item.passed, checkRef: ref(item.checkRef), evidenceRefs: refs(item.evidenceRefs) };
  });
  const evidence = list(report.evidence).map((value) => {
    const item = object(value, ["requirementIndex", "refs"]);
    return { requirementIndex: index(item.requirementIndex), refs: refs(item.refs) };
  });
  if (new Set(criteria.map((item) => item.criterionIndex)).size !== criteria.length ||
    new Set(evidence.map((item) => item.requirementIndex)).size !== evidence.length) fail();
  return { criteria, evidence };
}

/** Requires complete passing criterion coverage and references present in the submission; it does not rerun the owner's checks. */
export function requireHumanTaskSelfChecks(contract: { readonly acceptanceCriteria: readonly string[]; readonly evidenceRequirements: readonly string[] },
  submission: { readonly selfCheckReport?: TaskSelfCheckReport; readonly checkRefs: readonly string[]; readonly evidenceRefs: readonly string[] }): void {
  const report = parseTaskSelfCheckReport(submission.selfCheckReport);
  const availableEvidence = new Set(submission.evidenceRefs);
  // Evidence requirements can cite a submitted check without duplicating its
  // typed reference in evidenceRefs. Criterion evidence still binds to evidence.
  const availableSupport = new Set([...submission.evidenceRefs, ...submission.checkRefs]);
  if (report.criteria.length !== contract.acceptanceCriteria.length || report.evidence.length !== contract.evidenceRequirements.length ||
    report.criteria.some((item) => !item.passed || item.criterionIndex >= contract.acceptanceCriteria.length ||
      !submission.checkRefs.includes(item.checkRef) || item.evidenceRefs.some((ref) => !availableEvidence.has(ref))) ||
    report.evidence.some((item) => item.requirementIndex >= contract.evidenceRequirements.length || item.refs.some((ref) => !availableSupport.has(ref)))) fail();
}

/** Allows only the fields belonging to this report level; individual readers validate required values. */
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) fail();
  return value as Record<string, unknown>;
}

/** Requires one to 32 entries, including within each evidence-reference list. */
function list(value: unknown): readonly unknown[] { if (!Array.isArray(value) || value.length < 1 || value.length > 32) fail(); return value; }

/** Uses zero-based indexes into the authored contract, bounded to its supported maximum of 32 entries. */
function index(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > 31) fail(); return Number(value); }

/** Bounds an opaque nonblank evidence reference without resolving the referenced record. */
function ref(value: unknown): string { if (typeof value !== "string" || !value.trim() || value.length > 2_048 || value.includes("\0")) fail(); return value; }

/** Validates each reference while preserving the submitted order. */
function refs(value: unknown): readonly string[] { return list(value).map(ref); }

/** Returns one stable reason for absent, malformed or unsuccessful required self-checks. */
function fail(): never { throw new Error("HUMAN_TASK_REQUIRED_SELF_CHECKS_MISSING_OR_FAILED"); }

/** Recording a report is separate from accepting the claimed outcome. */
export function taskReportNeedsWork(contract: {
  readonly acceptanceCriteria: readonly string[]; readonly evidenceRequirements: readonly string[];
  readonly humanDirection?: unknown;
} | undefined, report: {
  readonly selfCheckReport?: TaskSelfCheckReport; readonly workReport?: import("./task-work-report.js").TaskWorkReport;
  readonly checkRefs: readonly string[]; readonly evidenceRefs?: readonly string[];
}): boolean {
  if (report.workReport?.checks.some(check => check.required && check.outcome !== "passed") ||
      report.selfCheckReport?.criteria.some(check => !check.passed)) return true;
  if (contract?.humanDirection !== undefined) {
    try { requireHumanTaskSelfChecks(contract, { ...report, evidenceRefs: report.evidenceRefs ?? [] }); }
    catch { return true; }
  }
  return false;
}
