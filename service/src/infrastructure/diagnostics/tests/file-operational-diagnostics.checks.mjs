/** File-backed diagnostic contracts for screening, record shape, retention and append recovery. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileOperationalDiagnostics, DiagnosticTraceReader } from "../../../../dist/infrastructure/diagnostics/index.js";
import { readTaskExecution } from "../../../../dist/application/task-execution-projection.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify validated records reach bounded segments and a failed append does not block later writes. */
export async function verifyContract() {

  /** Create a diagnostic writer in an owned temporary directory with fixed time and sequential IDs. */
  async function fixture(options = {}) {
    const root = await mkdtemp(join(tmpdir(), "orchestra-diagnostics-"));
    let id = 0;
    return {
      root,
      diagnostics: new FileOperationalDiagnostics({
        dataRoot: root,
        component: "sidecar",
        clock: { now: () => "2026-07-26T19:00:00.000Z" },
        ids: { nextId: () => `diagnostic-${++id}` },
        ...options,
      }),

      /** Remove only the temporary directory created for this diagnostic writer. */
      async close() {
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  await assertContractCase("NFR-SUP-001: writes one stable, content-free diagnostic record", async () => {
    const context = await fixture();
    try {
      const receipt = await context.diagnostics.record({
        severity: "error",
        code: "SIDECAR_START_FAILED",
        stage: "storage",
        instanceId: "instance-1",
        processId: 42,
        retryable: true,
      });
      assert.equal(receipt.diagnosticId, "diagnostic-1");
      const contents = await readFile(
        join(context.root, "logs", "sidecar.jsonl"),
        "utf8",
      );
      // ADR-069 §5: every active segment opens with a registered segment record, so the
      // diagnostic is the line after it rather than the whole file.
      const lines = contents.trim().split("\n");
      assert.equal(
        JSON.parse(lines[0]).eventCode,
        "DIAGNOSTIC_SEGMENT_OPENED",
        "the segment must announce itself first",
      );
      const record = JSON.parse(lines[1]);
      // ADR-069 §2: persisted records use the v1 schema and observedAt timestamp.
      assert.deepEqual(record, {
        schemaVersion: "orchestra.diagnostic.v1",
        severity: "error",
        code: "SIDECAR_START_FAILED",
        stage: "storage",
        instanceId: "instance-1",
        processId: 42,
        retryable: true,
        observedAt: "2026-07-26T19:00:00.000Z",
        diagnosticId: "diagnostic-1",
        component: "sidecar",
      });
      assert.doesNotMatch(contents, /token|authorization|prompt|payload|stack/i);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("ADR-028 §7: rejects messages, URLs, paths, and malformed identifiers structurally", async () => {
    const context = await fixture();
    try {
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "bad code",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "HTTP_REQUEST_FAILED",
          routeId: "https://example.test/?secret=value",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      // Unrecognized roots are refused; the next case covers recognized path classes.
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "SIDECAR_START_FAILED",
          operationId: "D:/private/plans",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "SIDECAR_START_FAILED",
          payload: "secret content",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      await assert.rejects(
        context.diagnostics.record({
          severity: "secret content",
          code: "SIDECAR_START_FAILED",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      assert.deepEqual(await readdir(context.root).catch(() => []), []);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("ADR-069 §6: a classifiable path is normalised, and the record survives", async () => {
    // ADR-069 §6: persist the path class without user or project identifiers.
    const context = await fixture();
    try {
      await context.diagnostics.record({
        severity: "error",
        code: "SIDECAR_START_FAILED",
        operationId: "C:/Users/example/secret-project",
      });
      const contents = await readFile(
        join(context.root, "logs", "sidecar.jsonl"),
        "utf8",
      );
      assert.match(contents, /"operationId":"path:userProfile"/u);
      assert.doesNotMatch(contents, /secret-project/u);
      assert.doesNotMatch(contents, /example/u);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("NFR-SUP-001: rotates before exceeding the bounded retention generations", async () => {
    const context = await fixture({ maxBytes: 512, generations: 2 });
    try {
      for (let index = 0; index < 20; index += 1) {
        await context.diagnostics.record({
          severity: "info",
          code: "HTTP_REQUEST_COMPLETED",
          requestId: `request-${index}`,
          correlationId: `correlation-${index}`,
          routeId: "/api/projects/:projectId",
          method: "GET",
          statusCode: 200,
        });
      }

      const names = (await readdir(join(context.root, "logs"))).sort();
      assert.deepEqual(names, [
        "sidecar.jsonl",
        "sidecar.jsonl.1",
        "sidecar.jsonl.2",
      ]);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("FR-COST-003: Task timing survives unrelated rotation, stays scoped and ages out", async t => {
    let now = Date.parse("2026-07-26T19:00:00.000Z");
    const clock = { now: () => new Date(now).toISOString() };
    const retention = { maxRecordAgeMs: 60000, writerQuotaBytes: 128 * 1024 };
    const { root, diagnostics, close } = await fixture({ clock, retention, maxBytes: 512, generations: 1 });
    t.after(close);
    const logDirectory = join(root, "logs");
    const reader = new DiagnosticTraceReader({ logDirectory });
    const read = history => readTaskExecution(reader, "project", "task", history);
    const base = { severity: "info", outcome: "succeeded", projectId: "project", workItemId: "task",
      attemptId: "private-attempt", correlationId: "private-trace" };
    const setup = { ...base, code: "TASK_WORKSPACE_PREPARATION_STAGE", durationMs: 300 };
    await diagnostics.record(setup);
    now += 1000;
    const turn = { ...base, code: "ACP_TURN_TIMING", durationMs: 1000,
      counters: { outputMs: 300, reasoningMs: 100, quietMs: 400, providerWaitMs: 200, toolWaitMs: 150, permissionWaitMs: 50, extraCount: 1 } };
    turn.runtimeTurnId = "private-turn";
    await diagnostics.record(turn);
    const profile = { toolOpenMs: 150, foregroundMs: 100, backgroundMs: 30, unresolvedMs: 20, parallelMs: 0,
      unfinished: 1, oldestOpenMs: 25, peakTools: 1, backgroundCalls: 1, trackedCalls: 1 };
    const group = { calls: 1, activeMs: 150, longestMs: 150, failed: 0, unfinished: 1, backgroundCalls: 1 };
    await diagnostics.record({ ...turn, code: "ACP_TOOL_TIMING", stage: "toolTiming", counters: { ...profile, extraCount: 33 } });
    await diagnostics.record({ ...turn, code: "ACP_TOOL_GROUP", stage: "files", counters: { ...group, extraCount: 44 } });
    await diagnostics.record({ ...turn, code: "ACP_TOOL_GROUP", stage: "untrustedGroup", counters: group });
    assert.equal((await read(diagnostics.taskTiming)).turns.count, 1, "one diagnostic in both stores counts once");
    await diagnostics.record({ ...base, code: "TASK_HELPER_TURN", stage: "investigate", runId: "h-1",
      operationId: "worker", durationMs: 600 });
    await diagnostics.record({ ...turn, projectId: "other" });
    await diagnostics.record({ ...turn, workItemId: "other" });
    await diagnostics.record({ severity: "info", code: "ACP_TURN_TIMING", durationMs: 1, operationId: "unscoped" });
    for (let n = 0; n < 12; n++) await diagnostics.record({ severity: "info", code: "HTTP_REQUEST_COMPLETED" });
    assert.equal((await read()).turns, undefined, "the raw logs have rotated");
    const expected = { projectId: "project", taskId: "task", observedMs: 1300, preparationMs: 300, agentMs: 1600, overlapMs: 600, partial: false,
      turns: { count: 1, modelMs: 400, outputMs: 300, reasoningMs: 100, providerWaitMs: 200, measuredProviderTurns: 1, toolWaitMs: 150, quietMs: 400, permissionWaitMs: 50,
        toolActivity: { ...profile, profiledTurns: 1, groups: [{ name: "files", ...group }] } },
      helpers: [{ profileId: "worker", mode: "investigate", outcome: "succeeded", durationMs: 600 }] };
    assert.deepEqual(await read(diagnostics.taskTiming), expected);
    const stored = await readFile(join(logDirectory, "task-timing", "sidecar.jsonl"), "utf8");
    assert.doesNotMatch(stored, /private-attempt|private-trace|extraCount|HTTP_REQUEST_COMPLETED|unscoped|untrustedGroup/u);
    const restarted = new FileOperationalDiagnostics({ dataRoot: root, component: "sidecar", clock, retention });
    assert.deepEqual(await read(restarted.taskTiming), expected);
    assert.equal((await restarted.taskTiming.query({ projectId: "project" })).status, "unavailable");
    now += retention.maxRecordAgeMs + 1;
    assert.equal((await read(restarted.taskTiming)).turns, undefined, "an idle archive respects its retention window");
  });

  await assertContractCase("NFR-PERF-001: retain typed dispatch coordinates, workspace labels and numeric timing counters only", async t => {
    const { diagnostics, root, close } = await fixture();
    t.after(close);
    const base = { severity: "info", projectId: "p", workItemId: "t", attemptId: "attempt-one", durationMs: 3 };
    const codes = ["MANAGER_JIRA_ASSIGNMENT_DELIVERED", "TASK_FIRST_RUNTIME_ACTIVITY", "TASK_FIRST_VISIBLE_OUTPUT", "TASK_RESUMED_RUNTIME_ACTIVITY"];
    for (const code of codes) await diagnostics.record({ ...base, code, assignmentGeneration: "2", stage: "arbitrary", counters: { unsupported: 35 } });
    await diagnostics.record({ ...base, code: codes[0], attemptId: undefined });
    const setup = { ...base, code: "TASK_WORKSPACE_PREPARATION_STAGE", outcome: "succeeded" };
    await diagnostics.record({ ...setup, stage: "workspacePreparation:gitMaterializeFiles",
      counters: { files: 3, batches: 1, checkoutIndexMs: 1, copyFilesMs: 1, unsupported: 62 } });
    await diagnostics.record({ ...setup, stage: "workspacePreparation:gitPrepareDirectories",
      counters: { directories: 2, levels: 1, directoriesCreated: 2, unsupported: 5 } });
    await diagnostics.record({ ...setup, stage: "workspacePreparation:refreshBridge" });
    await diagnostics.record({ ...setup, stage: "workspacePreparation:arbitrary" });
    await diagnostics.record({ ...base, code: "ACP_TURN_TIMING", counters: { outputMs: 1, reasoningMs: 2, toolWaitMs: 0,
      quietMs: 0, permissionWaitMs: 0, firstOutputMs: 1, firstToolMs: 2, permissions: 0, reasoningEvents: 2, unsupported: 99 } });
    const page = await diagnostics.taskTiming.query({ projectId: "p", workItemId: "t" });
    assert.equal(page.records.length, 5, "dispatch intervals do not count towards the Task breakdown");
    const text = await readFile(join(root, "logs", "task-timing", "sidecar.jsonl"), "utf8");
    assert.doesNotMatch(text, /arbitrary|unsupported/u);
    const records = text.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.code);
    assert.deepEqual(records.filter(row => row.attemptId).map(row => [row.code, row.attemptId]), codes.map(code => [code, "attempt-one"]));
    assert.equal(records.filter(row => row.code === codes[0]).length, 1, "unpaired observations never acquire an attempt");
    assert.deepEqual(records.filter(row => row.stage).map(row => row.stage), ["workspacePreparation:gitMaterializeFiles",
      "workspacePreparation:gitPrepareDirectories", "workspacePreparation:refreshBridge"]);
    assert.ok(records.filter(row => row.attemptId).every(row => row.assignmentGeneration === "2"));
    assert.deepEqual(records[codes.length].counters, { files: 3, batches: 1, checkoutIndexMs: 1, copyFilesMs: 1 });
    assert.deepEqual(records[codes.length + 1].counters, { directories: 2, levels: 1, directoriesCreated: 2 });
    assert.equal(records.at(-1).counters.firstOutputMs, 1);
    assert.equal(records.at(-1).counters.firstToolMs, 2);
  });

  await assertContractCase("NFR-REL-003: unavailable timing storage cannot interrupt raw writes or lose live measurements", async t => {
    const { diagnostics, root, close } = await fixture();
    t.after(close);
    const logDirectory = join(root, "logs");
    await diagnostics.record({ severity: "info", code: "SIDECAR_START_REQUESTED" });
    await writeFile(join(logDirectory, "task-timing"), "fixture");
    await diagnostics.record({ severity: "info", outcome: "succeeded", projectId: "p", workItemId: "t",
      code: "TASK_WORKSPACE_PREPARATION_STAGE", durationMs: 12 });
    const base = { severity: "info", outcome: "succeeded", projectId: "p", workItemId: "t",
      runtimeTurnId: "turn-from-raw-log", durationMs: 12 };
    await diagnostics.record({ ...base, code: "ACP_TURN_TIMING", stage: "turnTiming",
      counters: { outputMs: 2, reasoningMs: 0, quietMs: 2, permissionWaitMs: 0, toolWaitMs: 8, tools: 1 } });
    await diagnostics.record({ ...base, code: "ACP_TOOL_TIMING", stage: "toolTiming",
      counters: { toolOpenMs: 8, foregroundMs: 8, backgroundMs: 0, unresolvedMs: 0, parallelMs: 0, unfinished: 0,
        oldestOpenMs: 0, peakTools: 1, backgroundCalls: 0, trackedCalls: 1 } });
    await diagnostics.record({ ...base, code: "ACP_TOOL_GROUP", stage: "build",
      counters: { calls: 1, activeMs: 8, longestMs: 8, failed: 0, unfinished: 0, backgroundCalls: 0 } });
    const result = await readTaskExecution(new DiagnosticTraceReader({ logDirectory }), "p", "t", diagnostics.taskTiming);
    assert.equal(result.turns.toolActivity.groups[0].name, "build", "raw records alone must still include the profile");
    assert.equal(result.agentMs, 12);
    assert.equal(result.overlapMs, 0, "workspace preparation isn't agent overlap");
    assert.equal(result.observedMs, 12);
    assert.equal(result.partial, true);
    assert.equal(diagnostics.droppedRecords(), 0);
  });

  await assertContractCase("NFR-REL-003: a failed append does not poison later diagnostic writes", async () => {
    const context = await fixture();
    try {
      await writeFile(join(context.root, "logs"), "blocks directory creation");
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "SIDECAR_START_FAILED",
        }),
      );
      await rm(join(context.root, "logs"));

      const receipt = await context.diagnostics.record({
        severity: "info",
        code: "SIDECAR_START_REQUESTED",
      });

      assert.equal(receipt.diagnosticId, "diagnostic-2");
      assert.match(
        await readFile(join(context.root, "logs", "sidecar.jsonl"), "utf8"),
        /SIDECAR_START_REQUESTED/,
      );
    } finally {
      await context.close();
    }
  });
}
