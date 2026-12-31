/** Count observed repair opportunities in one private, uncoached benchmark. Never infer corrections from chat or tool counts. */
import { createHash } from "node:crypto";

const guidance = "TASK_REPAIR_GUIDANCE_ISSUED";
const accepted = "TASK_OWNER_SUBMISSION_ACCEPTED";
const attention = "TASK_OWNER_INPUT_REQUESTED";
const completed = new Set(["COMPLETED", "FIXED", "VERIFIED"]);

/** Retain only repair events across overlapping log snapshots. A coverage gap can hide
 * a rejection or an intervention, so never compute a success rate across such a gap. */
export function createRepairTracker(projectId) {
  const events = new Map();
  let previous, lost = false;
  return {
    observe(records) {
      if (lost) return;
      if (previous && !records.some(row => row.diagnosticId === previous)) lost = true;
      previous = records.at(-1)?.diagnosticId;
      for (const row of records) {
        if (row.projectId !== projectId || !row.diagnosticId || row.stage !== "taskSubmission" ||
            ![guidance, accepted, attention].includes(row.code)) continue;
        events.set(row.diagnosticId, row);
      }
      if (lost) events.clear();
    },
    measure(evidence) {
      if (lost || evidence.projectId !== projectId)
        return { ...measureHarnessRepairs([], evidence), coverageLost: true };
      return measureHarnessRepairs([...events.values()], evidence);
    },
  };
}

/** Count guided attempts across the requested runs. Weight by opportunities and exclude
 * unobserved runs. Invalid or inconsistent counts throw before any rate is reported. */
export function summarizeRepairRuns(runs) {
  const summary = { observedRuns: 0, unobservedRuns: 0, attempts: 0, corrected: 0, failed: 0, intervened: 0, unknown: 0 };
  const fields = ["corrected", "failed", "intervened", "unknown"];
  for (const r of runs) {
    if (!r || r.status === "unobserved") {
      summary.unobservedRuns++;
      continue;
    }
    if (!["partial", "measured", "no-opportunities"].includes(r.status) ||
        !["attempts", ...fields].every(key => Number.isSafeInteger(r[key]) && r[key] >= 0) ||
        r.attempts !== fields.reduce((sum, key) => sum + r[key], 0) ||
        (r.status === "no-opportunities") !== (r.attempts === 0) ||
        (r.status === "partial") !== (r.unknown > 0) ||
        !Number.isSafeInteger(summary.attempts + r.attempts)) throw new Error("INVALID_GRADE");
    summary.observedRuns++;
    summary.attempts += r.attempts;
    for (const key of fields) summary[key] += r[key];
  }
  return { ...summary, rate: summary.attempts > summary.unknown ? summary.corrected / summary.attempts : null };
}

/** Report coverage for the entire requested cohort even if one brief never reaches the service.
 * Only the public scenario name and receipt status belong in the batch file. */
export function summarizeRepairBatch(queue, runs) {
  const grades = queue.map(test => runs.get(test.id)?.evidence?.repairs);
  const coverage = queue.map(({ id }, i) => {
    const run = runs.get(id);
    const grade = grades[i];
    return { project: id, brief: !run ? "not-started" : run.posted === 1 ? "acknowledged" : "unconfirmed",
      status: grade?.status ?? "unobserved", ...(grade?.coverageLost === true ? { coverageLost: true } : {}) };
  });
  return { requested: queue.length, started: coverage.filter(row => row.brief === "acknowledged").length,
    ...summarizeRepairRuns(grades), coverage };
}

// The bridge hashes only bound service references, in report order. A later
// acceptance for another submission or attempt cannot validate this report.
function reportId(report) {
  const refs = [report.taskId, report.attemptId, report.files.map(file => file.referenceId),
    report.checks.map(check => check.referenceId)];
  return "report:" + createHash("sha256").update(JSON.stringify(refs)).digest("hex");
}

function classify(attempt, receipt, openings) {
  const { first, last, terminal, asked, directed, switched } = attempt;
  if (openings > 1 || directed || switched || asked.some(time => time >= first && time <= (terminal?.time ?? Infinity)))
    return "intervened";
  if (openings !== 1 || !receipt?.resolution) return "unknown";
  const report = receipt.report;
  if (!completed.has(receipt.resolution) || (report?.attemptId && report.attemptId !== attempt.id)) return "failed";
  if (report?.taskId !== receipt.id || report?.attemptId !== attempt.id || !terminal || terminal.time <= last ||
      !Array.isArray(report.files) || !Array.isArray(report.checks) ||
      !Array.isArray(receipt.checkRefs) || !Array.isArray(receipt.evidenceRefs)) return "unknown";
  const checks = report.checks.filter(check => check?.required === true);
  if (checks.some(check => check.outcome !== "passed")) return "failed";
  if (!checks.length || !report.files.every(file => file?.referenceId && receipt.evidenceRefs.includes(file.referenceId)) ||
      !report.checks.every(check => check?.referenceId && receipt.checkRefs.includes(check.referenceId)) ||
      terminal.operation !== reportId(report)) return "unknown";
  return "corrected";
}

/**
 * Measure same-owner corrections from sidecar receipts. Each guided Task attempt
 * counts once, even after multiple rejections or HTTP replays. The rate is the
 * fraction of all opportunities proven corrected, including unresolved attempts
 * in the denominator. No rate is available without at least one known outcome.
 * This is an acceptance measure. Delivery and behavior checks are graded separately.
 */
export function measureHarnessRepairs(records, evidence) {
  const result = { status: "unobserved", guidance: 0, attempts: 0, corrected: 0, failed: 0, intervened: 0, unknown: 0, rate: null };
  if (!Array.isArray(records) || !Array.isArray(evidence?.receipts) || evidence.mode !== "oneShot" ||
      !/^bench-[a-z][a-z0-9-]*-[a-f0-9]{8}$/u.test(evidence.projectId)) return result;
  const receipts = new Map();
  for (const row of evidence.receipts) {
    if (row?.id) receipts.set(row.id, receipts.has(row.id) ? undefined : row);
  }
  const attempts = new Map();
  for (const event of records) {
    if (event?.projectId !== evidence.projectId || event.component !== "sidecar" || event.schemaVersion !== "orchestra.diagnostic.v1" ||
        event.subsystem !== "runtime" || event.stage !== "taskSubmission" ||
        ![guidance, accepted, attention].includes(event.code) || !event.diagnosticId || !event.workItemId || !event.attemptId ||
        !/^owner:[a-f0-9]{64}$/u.test(event.runId) || !/^(?:receipt|report):[a-f0-9]{64}$/u.test(event.operationId) ||
        ![0, 1].includes(event.counters?.directed) || event.outcome !== (event.code === accepted ? "succeeded" : "degraded")) continue;
    const time = Date.parse(event.observedAt);
    if (!Number.isFinite(time)) continue;
    const key = JSON.stringify([event.workItemId, event.attemptId]);
    const attempt = attempts.get(key) ?? {
      task: event.workItemId, id: event.attemptId, owner: event.runId, first: Infinity, last: -Infinity,
      rejections: new Map(), asked: [], terminal: undefined, directed: false, switched: false,
    };
    attempts.set(key, attempt);
    attempt.directed ||= event.counters.directed === 1;
    attempt.switched ||= event.runId !== attempt.owner;
    if (event.code === attention) attempt.asked.push(time);
    if (event.code === accepted && (!attempt.terminal || time < attempt.terminal.time))
      attempt.terminal = { time, operation: event.operationId };
    if (event.code === guidance)
      attempt.rejections.set(event.operationId, Math.min(time, attempt.rejections.get(event.operationId) ?? Infinity));
  }
  for (const attempt of attempts.values()) {
    if (!attempt.rejections.size) {
      if (attempt.terminal) result.status = "no-opportunities";
      continue;
    }
    for (const time of attempt.rejections.values()) {
      attempt.first = Math.min(attempt.first, time);
      attempt.last = Math.max(attempt.last, time);
    }
    result.guidance += attempt.rejections.size;
    result.attempts++;
    result[classify(attempt, receipts.get(attempt.task), evidence.openingMessages)]++;
  }
  if (result.attempts) {
    result.status = result.unknown ? "partial" : "measured";
    if (result.unknown < result.attempts) result.rate = result.corrected / result.attempts;
  }
  return result;
}
