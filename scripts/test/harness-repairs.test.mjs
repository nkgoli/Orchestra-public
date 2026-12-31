/** Synthetic receipt cases for the offline grader only. These are never recorded as live project results. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createRepairTracker, measureHarnessRepairs, summarizeRepairBatch, summarizeRepairRuns } from "../harness-repairs.mjs";

const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const projectId = "bench-pond-1234abcd";
const guided = "TASK_REPAIR_GUIDANCE_ISSUED";
const accepted = "TASK_OWNER_SUBMISSION_ACCEPTED";
const ask = "TASK_OWNER_INPUT_REQUESTED";

function example(n) {
  const workItemId = "task:" + n, attemptId = "attempt:" + n;
  const report = { taskId: workItemId, attemptId, files: [{ referenceId: "file:1" }],
    checks: [{ required: true, outcome: "passed", referenceId: "check:1" }] };
  const row = { id: workItemId, resolution: "COMPLETED", checkRefs: ["check:1"], evidenceRefs: ["file:1"], report };
  const event = (code, time) => ({
    schemaVersion: "orchestra.diagnostic.v1", component: "sidecar", diagnosticId: "record:" + n + ":" + time,
    projectId, workItemId, attemptId, code, subsystem: "runtime", stage: "taskSubmission",
    observedAt: new Date(time).toISOString(), runId: "owner:" + hash(n), counters: { directed: 0 },
    operationId: code === accepted ? "report:" + hash([workItemId, attemptId, ["file:1"], ["check:1"]]) :
      "receipt:" + hash([n, time]), outcome: code === accepted ? "succeeded" : "degraded",
  });
  return { row, event, first: event(guided, 1), done: event(accepted, 5) };
}

const grade = (records, receipts = [], overrides = {}) => measureHarnessRepairs(records, {
  projectId, project: "pond", mode: "oneShot", openingMessages: 1, receipts, ...overrides,
});

test("a batch reports completed, unobserved and missing runs separately from actual repair attempts", () => {
  const { first, done, row } = example(1);
  const summary = summarizeRepairRuns([
    grade([first, done], [row]), grade([done], [row]), grade([first], []), grade([], []), undefined,
  ]);
  assert.deepEqual(summary, { observedRuns: 3, unobservedRuns: 2, attempts: 2,
    corrected: 1, failed: 0, intervened: 0, unknown: 1, rate: 0.5 });
  assert.equal(summarizeRepairRuns([grade([done], [row])]).rate, null);
  assert.equal(summarizeRepairRuns([grade([first], []), undefined]).rate, null);
});

test("a lost brief acknowledgement or coverage gap cannot give credit for starting or repairing a project", () => {
  const queue = ["a", "b", "c", "d"].map(id => ({ id, brief: "private brief" }));
  const { first, done, row } = example(1);
  const runs = new Map([
    ["a", { id: "private id", posted: 1, evidence: { repairs: grade([first, done], [row]) } }],
    ["b", { posted: 1, evidence: { repairs: { ...grade([], []), coverageLost: true } } }],
    ["c", { posted: 0 }],
  ]);
  assert.deepEqual(summarizeRepairBatch(queue, runs), {
    requested: 4, started: 2, observedRuns: 1, unobservedRuns: 3,
    attempts: 1, corrected: 1, failed: 0, intervened: 0, unknown: 0, rate: 1,
    coverage: [
      { project: "a", brief: "acknowledged", status: "measured" },
      { project: "b", brief: "acknowledged", status: "unobserved", coverageLost: true },
      { project: "c", brief: "unconfirmed", status: "unobserved" },
      { project: "d", brief: "not-started", status: "unobserved" },
    ],
  });
  assert.equal(summarizeRepairBatch(queue, new Map()).rate, null);
  assert.throws(() => summarizeRepairRuns([{ ...grade([first], []), status: "measured" }]), /INVALID_GRADE/u);
});

test("rolling logs preserve prior repair evidence and never silently bridge a coverage gap", () => {
  const { first, done, row } = example(8);
  const evidence = { projectId, mode: "oneShot", openingMessages: 1, receipts: [row] };
  const tracker = createRepairTracker(projectId);
  const anchor = { diagnosticId: "intervening-record" };
  tracker.observe([first, anchor]);
  tracker.observe([anchor, done]);
  tracker.observe([anchor, done]);
  assert.deepEqual(tracker.measure(evidence), grade([first, done], [row]));
  const gap = createRepairTracker(projectId);
  gap.observe([first]);
  gap.observe([done]);
  assert.equal(gap.measure(evidence).coverageLost, true);
  assert.equal(gap.measure(evidence).status, "unobserved");
  assert.equal(gap.measure(evidence).rate, null);
});

test("a successful Task or a missing terminal notification does not establish an autonomous repair", () => {
  const { first, done, row } = example(1);
  for (const record of [null, { ...first, projectId: "bench-other-1234abcd" }, { ...first, component: "desktop" },
    { ...first, code: "CODING_CLI_TERMINAL_REPAIR_SUCCEEDED" }, { ...first, runId: undefined },
    { ...first, stage: "other" }, { ...first, diagnosticId: undefined }, { ...first, observedAt: "bad" }]) {
    const result = grade([record], [row]);
    assert.equal(result.status, "unobserved");
    assert.equal(result.attempts, 0);
    assert.equal(result.rate, null);
  }
  assert.equal(grade([done], [row]).status, "no-opportunities");
  assert.equal(grade([done], [row]).rate, null);
  assert.equal(grade([first, done], [row], { mode: "guided" }).status, "unobserved");
});

test("multiple rejections on one owner attempt count once and replays never manufacture another opportunity", () => {
  const { first, done, row, event } = example(2);
  const copy = { ...first, observedAt: new Date(10).toISOString(), diagnosticId: "replay", note: "private text" };
  const result = grade([copy, done, first, event(guided, 3), done], [row]);
  assert.deepEqual(result, { status: "measured", guidance: 2, attempts: 1, corrected: 1, failed: 0,
    intervened: 0, unknown: 0, rate: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private|task:|attempt:|file:|owner:|pond|check:/u);
});

test("measure the conservative fraction of all observed attempts and expose incomplete observations", () => {
  const a = example(1), b = example(2), c = example(3), d = example(4);
  b.row.resolution = "WONT_DO";
  const result = grade([a.first, a.done, b.first, c.first, c.event(ask, 3), c.done, d.first], [a.row, b.row, c.row]);
  assert.deepEqual(result, { status: "partial", guidance: 4, attempts: 4, corrected: 1, failed: 1,
    intervened: 1, unknown: 1, rate: 0.25 });
  assert.equal(grade([d.first], []).rate, null);
});

test("another brief, owner switch, or human direction cannot count as an unassisted correction", () => {
  const { first, done, row } = example(5);
  assert.equal(grade([first, done], [row], { openingMessages: 2 }).intervened, 1);
  assert.equal(grade([first, { ...done, counters: { directed: 1 } }], [row]).intervened, 1);
  assert.equal(grade([first, { ...done, runId: "owner:" + hash("other") }], [row]).intervened, 1);
  row.report.attemptId = "attempt:replacement";
  assert.equal(grade([first, done], [row]).failed, 1);
});

test("a corrected report needs a later matching acceptance with bound, passed checks", () => {
  const { first, done, row, event } = example(6);
  for (const events of [[first], [done, event(guided, 6)], [first, event(accepted, 1)],
    [first, { ...done, operationId: "report:" + hash("other") }]]) {
    assert.equal(grade(events, [row]).unknown, 1);
  }
  for (const mutate of [
    r => r.evidenceRefs.pop(), r => r.checkRefs.pop(), r => r.report.checks.splice(0), r => r.report.files.splice(0),
    r => r.report.taskId = "task:wrong", r => r.resolution = undefined,
  ]) {
    const bad = structuredClone(row);
    mutate(bad);
    assert.equal(grade([first, done], [bad]).unknown, 1);
  }
  assert.equal(grade([first, done], [row, row]).unknown, 1);
  row.report.checks[0].outcome = "failed";
  assert.equal(grade([first, done], [row]).failed, 1);
});
