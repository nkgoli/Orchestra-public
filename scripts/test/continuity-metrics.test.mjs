/** Check measurement joins, clean request boundaries, and aggregate-only log output. */
import assert from "node:assert/strict";
import { turnTimingReport } from "../turn-timing.mjs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { distribution, projectRecords, runtimeMetrics, settledCoverage, settledSamples } from "../continuity-metrics.mjs";

test("nearest ranks retain zeroes and distinguish missing measurements", () => {
  assert.deepEqual(distribution([NaN, "4", undefined, -1]), { count: 0 });
  assert.deepEqual(distribution([0, 5, 4.56789]), { count: 3, median: 4.568, p95: 5 });
});

test("replay complete requests only and distinguish report excerpts from exact current submissions", () => {
  const item = (id, requestId, day) => ({ id, request: { requestId }, level: "task", state: "CLOSED", version: 4,
    latestResolution: { code: "COMPLETED" }, submissions: [{ id: "s-" + id, submittedAt: "2026-11-" + day, summary: "passed" }] });
  const a = item("a", "first", 11), b = item("b", "first", 13), c = item("c", "second", 12);
  assert.deepEqual(settledSamples([c, a, b, item("d", "active", 15), { ...item("e", "active", 14), state: "IN_PROGRESS" },
    { ...item("f", "failed", 16), latestResolution: { code: "FAILED" } }]), [[a, b], [c]]);
  assert.deepEqual(settledCoverage([a, b], { recentResults: [{ id: "a", version: 4, report: "pas" }] }),
    { excerpts: 1, missing: [a, b] });
  assert.deepEqual(settledCoverage([a, b], { taskEvents: { items: [
    { id: "a", version: 3, submission: a.submissions[0] }, { id: "b", version: 4, submission: b.submissions[0] }] } }),
    { excerpts: 1, missing: [a] });
});

test("browser checks group queue and tool durations without arbitrary labels or repeated copies", async () => {
  const sample = { code: "MCP_REQUEST_FINISHED", instanceId: "bundled:playwright", diagnosticId: "one", stage: "tools_call",
    counters: { browserSnapshot: 1, queueMs: 31, executionMs: 250 } };
  const report = await runtimeMetrics([sample, sample, { ...sample, diagnosticId: "two", instanceId: "other" },
    { ...sample, diagnosticId: "three", counters: { privateName: 1, queueMs: 0, executionMs: 9000 } },
    { ...sample, diagnosticId: "four", code: "MCP_REQUEST_FAILED", counters: { browserSnapshot: 1, queueMs: 1, executionMs: 100 } }]);
  assert.deepEqual(report.browserTimings, { browserSnapshot: {
    queueMs: { count: 2, median: 1, p95: 31, cumulative: 32 },
    executionMs: { count: 2, median: 100, p95: 250, cumulative: 350, over5s: 0 },
  } });
});

test("DevTools timings include failures and leave Playwright distributions independent", async () => {
  const sample = { code: "MCP_REQUEST_FINISHED", instanceId: "bundled:chrome-devtools", diagnosticId: "a", stage: "tools_call",
    counters: { devtoolsSnapshot: 1, queueMs: 31, executionMs: 250 } };
  const records = [sample, sample,
    { ...sample, diagnosticId: "b", code: "MCP_REQUEST_FAILED", counters: { devtoolsAudit: 1, queueMs: 0, executionMs: 5000 } },
    { ...sample, diagnosticId: "c", instanceId: "bundled:playwright", counters: { browserSnapshot: 1, queueMs: 2, executionMs: 8 } },
    { ...sample, diagnosticId: "d", instanceId: "bundled:playwright" },
    { ...sample, diagnosticId: "e", counters: { ...sample.counters, browserSnapshot: 1 } },
    { ...sample, diagnosticId: "f", counters: { devtoolsPrivate: 1, queueMs: 0, executionMs: 1 } },
    { ...sample, diagnosticId: "g", counters: { browserSnapshot: 1, queueMs: 0, executionMs: 1 } }];
  for (const report of [await runtimeMetrics(records), await turnTimingReport(records)]) {
    assert.deepEqual(report.browserTimings, {
      devtoolsSnapshot: { queueMs: { ...distribution([31]), cumulative: 31 }, executionMs: { ...distribution([250]), cumulative: 250, over5s: 0 } },
      devtoolsAudit: { queueMs: { ...distribution([0]), cumulative: 0 }, executionMs: { ...distribution([5000]), cumulative: 5000, over5s: 0 } },
      browserSnapshot: { queueMs: { ...distribution([2]), cumulative: 2 }, executionMs: { ...distribution([8]), cumulative: 8, over5s: 0 } },
    });
  }
});

test("slow script totals distinguish execution from queueing and ignore duplicate diagnostics", async () => {
  const sample = { code: "MCP_REQUEST_FINISHED", instanceId: "bundled:playwright", stage: "tools_call", diagnosticId: "first",
    counters: { browserScript: 1, queueMs: 9_000, executionMs: 5_000 } };
  const failed = { ...sample, code: "MCP_REQUEST_FAILED", diagnosticId: "last",
    counters: { browserScript: 1, queueMs: 12, executionMs: 15_250 } };
  const result = await turnTimingReport([sample, failed, failed]);
  assert.deepEqual(result.browserTimings.browserScript, {
    queueMs: { count: 2, median: 12, p95: 9_000, cumulative: 9_012 },
    executionMs: { count: 2, median: 5_000, p95: 15_250, cumulative: 20_250, over5s: 1 },
  });
});

test("start time requires the exact Task and attempt, regardless of log order", async () => {
  const start = { code: "MANAGER_JIRA_ASSIGNMENT_DELIVERED", workItemId: "A", attemptId: "x", durationMs: 200 };
  const first = { ...start, code: "TASK_FIRST_RUNTIME_ACTIVITY", durationMs: 80 };
  const result = await runtimeMetrics([
    first, { ...first, workItemId: "B" }, { ...first, attemptId: "y" },
    start, { ...start, attemptId: "y", durationMs: -5 }, { ...start, attemptId: "z" },
    { ...start, workItemId: undefined }, { ...first, workItemId: undefined },
  ]);
  assert.deepEqual(result.assignmentThroughFirstActivityMs, { count: 1, median: 280, p95: 280 });
  assert.equal(result.assignmentsWithoutPair, 2);
  assert.equal(result.activitiesWithoutPair, 3);
});

test("first visible output includes assignment and setup, not the first tool or an ACP terminal offset", async () => {
  const start = { projectId: "p", workItemId: "private-task", attemptId: "first", assignmentGeneration: "2",
    code: "MANAGER_JIRA_ASSIGNMENT_DELIVERED", durationMs: 200, diagnosticId: "start" };
  const visible = { ...start, code: "TASK_FIRST_VISIBLE_OUTPUT", durationMs: 500, diagnosticId: "visible" };
  const records = [visible, { ...start, code: "TASK_FIRST_RUNTIME_ACTIVITY", durationMs: 80, diagnosticId: "tool" },
    { ...start, code: "ACP_TURN_TIMING", diagnosticId: "terminal", durationMs: 150,
      counters: { outputMs: 20, reasoningMs: 0, toolWaitMs: 0, permissionWaitMs: 100, quietMs: 30, firstOutputMs: 30 } },
    start, visible, start];
  const runtime = await runtimeMetrics(records), turns = await turnTimingReport(records);
  assert.equal(runtime.assignmentThroughFirstActivityMs.median, 280);
  assert.equal(turns.firstOutputMs.median, 30);
  assert.equal(turns.totals.permissionWaitMs, 100);
  for (const result of [runtime, turns]) {
    assert.deepEqual(result.deliveredToFirstVisibleOutputMs, { count: 1, median: 500, p95: 500 });
    assert.deepEqual(result.assignmentThroughFirstVisibleOutputMs, { count: 1, median: 700, p95: 700 });
    assert.equal(result.assignmentsWithoutVisibleOutput, 0);
    assert.equal(result.visibleOutputsWithoutAssignment, 0);
    assert.ok(!JSON.stringify(result).includes("private-task"));
  }
  const legacy = await runtimeMetrics(records.filter(row => row.code !== "TASK_FIRST_VISIBLE_OUTPUT"));
  assert.deepEqual(legacy.assignmentThroughFirstVisibleOutputMs, { count: 0 });
  assert.equal(legacy.assignmentsWithoutVisibleOutput, 1);
  const live = await turnTimingReport([start, { ...visible, durationMs: 0 }]);
  assert.equal(live.turns, 0);
  assert.equal(live.assignmentThroughFirstVisibleOutputMs.median, 200);
});

test("visible response measurements reject mismatched, incomplete, invalid and ambiguous dispatch pairs", async () => {
  const start = { projectId: "p", workItemId: "A", attemptId: "a", assignmentGeneration: "2",
    code: "MANAGER_JIRA_ASSIGNMENT_DELIVERED", durationMs: 1 };
  const visible = { ...start, code: "TASK_FIRST_VISIBLE_OUTPUT", durationMs: 25 };
  for (const change of [{ projectId: "other" }, { workItemId: "other" }, { attemptId: "other" },
    { assignmentGeneration: "3" }, { assignmentGeneration: undefined }]) {
    const result = await runtimeMetrics([start, { ...visible, ...change }]);
    assert.equal(result.assignmentThroughFirstVisibleOutputMs.count, 0);
    assert.equal(result.assignmentsWithoutVisibleOutput, 1);
    assert.equal(result.visibleOutputsWithoutAssignment, 1);
  }
  for (const change of [{ projectId: undefined }, { workItemId: "" }, { attemptId: " " }, { assignmentGeneration: null },
    { durationMs: -1 }, { durationMs: NaN }, { durationMs: 0.4 }]) {
    const result = await runtimeMetrics([{ ...start, ...change }, { ...visible, ...change }]);
    assert.equal(result.assignmentThroughFirstVisibleOutputMs.count, 0);
  }
  for (const extra of [start, visible]) {
    const result = await runtimeMetrics([start, visible, { ...extra, diagnosticId: "duplicate" }]);
    assert.equal(result.ambiguousVisibleOutputAttempts, 1);
    assert.equal(result.assignmentThroughFirstVisibleOutputMs.count, 0);
  }
});

test("late activity, resumed execution and compact duplicates never inflate launch latency", async t => {
  const folder = await mkdtemp(join(tmpdir(), "continuity-resume-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, "task-timing"));
  const event = { projectId: "p", workItemId: "A", attemptId: "a", observedAt: "2026-12-12T00:00:00Z",
    code: "TASK_FIRST_RUNTIME_ACTIVITY", diagnosticId: "first", durationMs: 80 };
  const visible = { ...event, code: "TASK_FIRST_VISIBLE_OUTPUT", diagnosticId: "visible", durationMs: 410 };
  await writeFile(join(folder, "sidecar.jsonl"), [visible, { ...event, diagnosticId: "late", durationMs: 2200000 }]
    .map(row => JSON.stringify(row)).join("\n"));
  await writeFile(join(folder, "task-timing", "sidecar.jsonl"), [
    visible, event, event, { ...event, diagnosticId: "assignment", code: "MANAGER_JIRA_ASSIGNMENT_DELIVERED", durationMs: 100 },
    { ...event, diagnosticId: "resume", code: "TASK_RESUMED_RUNTIME_ACTIVITY", durationMs: 12 },
    { ...event, diagnosticId: "bridge", code: "TASK_WORKSPACE_PREPARATION_STAGE", durationMs: 9, outcome: "succeeded",
      stage: "workspacePreparation:provisionBridge" },
  ].map(row => JSON.stringify(row)).join("\n"));
  const result = await runtimeMetrics(projectRecords(folder, "p", 0));
  assert.equal(result.assignmentThroughFirstActivityMs.p95, 180);
  assert.deepEqual(result.assignmentThroughFirstVisibleOutputMs, { count: 1, median: 510, p95: 510 });
  assert.equal(result.repeatedActivitySignals, 1);
  assert.deepEqual(result.deliveredToFirstActivityMs, { count: 1, median: 80, p95: 80 });
  assert.equal(result.resumeToActivityMs.median, 12);
  assert.equal(result.workspaceStageMs["workspacePreparation:provisionBridge"].p95, 9);
});

test("read only matching project diagnostics and emit aggregate counts without private fields", async t => {
  const folder = await mkdtemp(join(tmpdir(), "continuity-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const read = { projectId: "p", observedAt: "2026-01-03T00:00:00Z", stage: "list_work",
    code: "MANAGER_MCP_CALL_COMPLETED", correlationId: "private", durationMs: 32, diagnosticId: "d" };
  await writeFile(join(folder, "sidecar.jsonl.1"), JSON.stringify(read));
  await writeFile(join(folder, "sidecar.jsonl"), [
    read, { ...read, diagnosticId: "d2", stage: "get_work" },
    { ...read, diagnosticId: "d5", stage: "get_work", code: "MANAGER_MCP_STATUS_UNCHANGED" },
    { ...read, diagnosticId: "d5", stage: "get_work", code: "MANAGER_MCP_STATUS_UNCHANGED" },
    { ...read, diagnosticId: "d3", projectId: "other" },
    { ...read, diagnosticId: "d4", observedAt: "2026-01-01T00:00:00Z" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n{");
  const report = await runtimeMetrics(projectRecords(folder, "p", Date.parse("2026-01-02T00:00:00Z")));
  assert.deepEqual(report.successfulStatusReadMs, { count: 2, median: 32, p95: 32 });
  assert.equal(report.statusReadsPerReadingTurn.median, 2);
  assert.equal(report.unchangedTaskReads, 1);
  assert.ok(!JSON.stringify(report).includes("private"));
});

test("the checkout summary keeps allowed preparation counters only", async () => {
  const row = { code: "TASK_WORKSPACE_PREPARATION_STAGE", outcome: "succeeded", durationMs: 10 };
  const report = await runtimeMetrics([
    { ...row, stage: "workspacePreparation:gitPrepareDirectories", counters: { directories: 32, levels: 2, path: 10 } },
    { ...row, stage: "workspacePreparation:gitMaterializeFiles", counters: { files: 64, batches: 1, checkoutIndexMs: 4, copyFilesMs: 5, private: 8 } },
  ]);
  assert.deepEqual(Object.fromEntries(Object.entries(report.checkoutCounters).map(([name, value]) => [name, value.median])),
    { directories: 32, levels: 2, files: 64, batches: 1, checkoutIndexMs: 4, copyFilesMs: 5 });
});

test("stage and turn failures stay separate from successful timings", async () => {
  const stage = { code: "TASK_WORKSPACE_PREPARATION_STAGE", stage: "workspacePreparation:gitInstallIndex", durationMs: 2, outcome: "succeeded" };
  const report = await runtimeMetrics([stage, { ...stage, outcome: "failed" },
    { ...stage, stage: "workspacePreparation:unexpected" }, { code: "MANAGER_MCP_CALL_FAILED" },
    { code: "MANAGER_TURN_PROCESS_FAILED" }, { code: "MANAGER_TURN_COMPLETED", counters: { promptBytes: 133 } }]);
  assert.deepEqual(report.workspaceStageMs, { [stage.stage]: { count: 1, median: 2, p95: 2 } });
  assert.equal(report.failedCalls, 1);
  assert.equal(report.failedStages, 1);
  assert.equal(report.failedTurns, 1);
  assert.equal(report.completedTurns, 1);
  assert.equal(report.promptBytes.median, 133);
  assert.equal(report.providerInputTokens.count, 0);
});
