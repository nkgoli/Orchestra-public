import assert from "node:assert/strict";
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

test("late activity, resumed execution and compact duplicates never inflate launch latency", async t => {
  const folder = await mkdtemp(join(tmpdir(), "continuity-resume-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, "task-timing"));
  const event = { projectId: "p", workItemId: "A", attemptId: "a", observedAt: "2026-12-12T00:00:00Z",
    code: "TASK_FIRST_RUNTIME_ACTIVITY", diagnosticId: "first", durationMs: 80 };
  await writeFile(join(folder, "sidecar.jsonl"), JSON.stringify({ ...event, diagnosticId: "late", durationMs: 2200000 }));
  await writeFile(join(folder, "task-timing", "sidecar.jsonl"), [
    event, event, { ...event, diagnosticId: "assignment", code: "MANAGER_JIRA_ASSIGNMENT_DELIVERED", durationMs: 100 },
    { ...event, diagnosticId: "resume", code: "TASK_RESUMED_RUNTIME_ACTIVITY", durationMs: 12 },
    { ...event, diagnosticId: "bridge", code: "TASK_WORKSPACE_PREPARATION_STAGE", durationMs: 9, outcome: "succeeded",
      stage: "workspacePreparation:provisionBridge" },
  ].map(row => JSON.stringify(row)).join("\n"));
  const result = await runtimeMetrics(projectRecords(folder, "p", 0));
  assert.equal(result.assignmentThroughFirstActivityMs.p95, 180);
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
