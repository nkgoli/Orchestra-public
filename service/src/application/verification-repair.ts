/** Produce bounded corrections for the exact submitting owner. Never add a pass or invent a file association. */
import type { TaskSelfCheckReport, TaskWorkReport, TaskWorkReportInput } from "../domain/index.js";

// The ACP terminal receipt accepts 4,096 UTF-16 units. Never drop the whole correction on a long path.
const continueWork = "Continue this same Task. Fix within scope, rerun failed and affected checks, keep valid evidence for unchanged results and resubmit all required observations via notify_completion. If a check cannot be run, report the blocker. Never repeat an uncertain external action.";

/** Preserve the problem description as well as the next action when evidence lists overflow the wire budget. */
export function boundedRepair(text: string): string {
  if (text.length <= 4096) return text;
  const suffix = "\nAdditional issues omitted. " + continueWork;
  return text.slice(0, 4096 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "") + suffix;
}

/** Return a single bounded repair for missing deliverables and check citations before any submission is prepared. */
export function missingReportFiles(input: TaskWorkReportInput, captured: readonly { readonly relativePath: string }[]):
  { reasonCode: string; guidance: string } | undefined {
  const present = new Set(captured.map(f => f.relativePath));
  const missing = new Map<string, string[]>();
  for (const check of input.checks) {
    for (const path of check.files) {
      if (present.has(path)) continue;
      const names = missing.get(path) ?? [];
      names.push(check.name);
      missing.set(path, names);
    }
  }
  const deliverables = input.files.filter(path => !present.has(path));
  if (!missing.size && !deliverables.length) return;
  // Preserve the existing reason for check files also listed as deliverables.
  const reasonCode = deliverables.some(path => !missing.has(path)) ? "TASK_REPORT_FILES_MISSING" : "TASK_CHECK_EVIDENCE_MISSING";
  const guidance = boundedRepair("Reported files are missing from this Task's workspace. Inspect the actual files. Restore missing deliverables and evidence or correct the workspace-relative paths in files and checks[].files. Keep all required deliverables. " +
    continueWork +
    (deliverables.length ? "\nMissing deliverables " + JSON.stringify(deliverables) : "") +
    (missing.size ? "\nMissing paths and affected checks " + JSON.stringify([...missing]) : ""));
  return { reasonCode, guidance };
}

/** Explain the exact failed required observations and self-check indexes, without relaying tool output. */
export function failedCheckRepair(update: { workReport?: TaskWorkReport; selfCheckReport?: TaskSelfCheckReport }): string {
  const failed = update.workReport?.checks.filter(check => check.required && check.outcome !== "passed")
    .map(({ name, outcome }) => ({ name, outcome })) ?? [];
  const criteria = update.selfCheckReport?.criteria.filter(check => !check.passed).map(check => check.criterionIndex) ?? [];
  return boundedRepair(continueWork +
    (criteria.length ? "\nFailed criterion indexes " + JSON.stringify(criteria) : "") +
    (failed.length ? "\nRequired checks to repair " + JSON.stringify(failed) : "") +
    (!failed.length && !criteria.length ? "\nCheck each acceptance criterion and requirement index in selfCheckReport against its submitted checkRefs and evidenceRefs." : ""));
}
