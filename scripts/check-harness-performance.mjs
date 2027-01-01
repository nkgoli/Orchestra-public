#!/usr/bin/env node
/** Measure local production ACP overhead. No provider, browser, child command or live project is used.
 * Operation counts guard against a fast result caused by silently dropping work. */
import { deepStrictEqual, ok } from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { CommandSessions } from "../integrations/acp/runtime-host/command-sessions.js";
import { RepeatedToolGuard } from "../integrations/acp/runtime-host/repeated-tool-guard.js";
import { RUNTIME_LIMIT_DEFAULTS } from "../integrations/acp/runtime-host/runtime-limits.js";
import { toolTimingHint } from "../integrations/acp/runtime-host/tool-activity.js";
import { TurnTiming } from "../integrations/acp/runtime-host/turn-timing.js";
import { FakeCommandProcesses } from "../testkit/src/fake-command-process.mjs";

const sampleCount = 7;
const warmups = 2;

/** Each batch overlaps one build with a repeated read, a fresh read, browser and 3D work.
 * Generate the inputs before timing. The sizes exercise both short turns and bounded history eviction. */
function turnWorkload(batches, outputBytes) {
  const output = "v".repeat(outputBytes);
  const batchesOfEvents = Array.from({ length: batches }, (_, i) => {
    const call = (name, kind, rawInput, rawOutput = "ok") => {
      const event = { type: "tool_call", toolCallId: i + "-" + name, kind };
      return [{ ...event, status: "pending", rawInput }, { ...event, status: "completed", rawOutput }];
    };
    const read = { file: "src/feature-" + i + ".ts" };
    const [start, finish] = call("build", "execute", { command: "npm run build", run_in_background: true });
    return [start, ...call("read", "read", read, output), ...call("again", "read", read, output),
      ...call("search", "search", { query: "symbol-" + i }, output),
      ...call("browser", "other", { tool: "browser_snapshot" }),
      ...call("model", "other", { tool: "blender_export" }), finish];
  });
  return () => {
    const guard = new RepeatedToolGuard();
    const timing = new TurnTiming(() => performance.now());
    for (const events of batchesOfEvents) {
      const toolCallId = "permission:" + events[0].toolCallId;
      for (const status of ["pending", "completed"]) {
        guard.permission(toolCallId, status === "pending");
        timing.observe({ type: "tool_call", toolCallId, status }, true);
      }
      for (const event of events) {
        if (guard.observe(event)) throw new Error("Unexpected loop stop during mixed work");
        const { type, toolCallId, status } = event;
        // Follow the host's private metadata frame and public activity mirror.
        timing.observe({ type, toolCallId, status, timingHint: toolTimingHint(event), ...guard.readCounts }, true);
        timing.observe({ type, toolCallId, status });
      }
    }
    const { tools, permissions, observedReads, repeatedReads, toolActivity } = timing.finish();
    const { peakTools, unfinished, backgroundCalls, groups } = toolActivity;
    return { tools, permissions, observedReads, repeatedReads, peakTools, unfinished, backgroundCalls,
      groups: Object.fromEntries(groups.map(group => [group.name, group.calls])) };
  };
}

/** The real command owner writes its durable admission, coalesces duplicate requests and
 * resolves readiness polls. Only the OS child is substituted. Include receipt sync and cleanup. */
async function commandWorkload() {
  const root = await mkdtemp(join(tmpdir(), "orchestra-overhead-"));
  const processes = new FakeCommandProcesses();
  const commands = new CommandSessions({ root: join(root, "receipts"), cwd: root, limits: RUNTIME_LIMIT_DEFAULTS,
    environment: { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite" }, launch: processes.launch });
  try {
    const request = { requestKey: "same-build", command: "offline-fixture", yieldMs: 0 };
    const calls = await Promise.all(Array.from({ length: 32 }, () => commands.execute(request)));
    const pending = calls.map(({ commandId }) => commands.poll({ commandId, offset: 0, waitMs: 500 }));
    const child = processes.launches[0];
    child.output("ready");
    const results = await Promise.all(pending);
    child.complete();
    const finished = await commands.poll({ commandId: calls[0].commandId, offset: 5 });
    return { launches: processes.launches.length, receipts: (await readdir(join(root, "receipts"))).length,
      identities: new Set(calls.map(call => call.commandId)).size,
      ready: results.filter(row => row.state === "running" && row.log?.text === "ready" && row.log.nextOffset === 5).length,
      completed: finished.state === "completed" && finished.log?.text === "" };
  } finally {
    try { await commands.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

/** Fixed budgets are deliberately broader than a single development-machine result.
 * Do not learn ceilings from the candidate run, which would accept its own regressions. */
function cases() {
  const turn = (name, batches, bytes, ceilingMs) => ({
    name, ceilingMs, run: turnWorkload(batches, bytes),
    expected: { tools: batches * 6, permissions: batches, observedReads: batches * 3, repeatedReads: batches,
      peakTools: 2, unfinished: 0, backgroundCalls: batches,
      groups: { build: batches, files: batches * 3, browser: batches, blender: batches } },
  });
  return [turn("short-turn", 16, 256, 8), turn("large-turn", 192, 4096, 65),
    { name: "command-fanout", ceilingMs: 60, run: commandWorkload,
      expected: { launches: 1, identities: 1, receipts: 1, ready: 32, completed: true } }];
}

/** Fail closed on missing work or measurements. Compare unrounded medians to avoid
 * accepting an overrun that happens to display at the limit. */
export function checkSamples({ name, expected, ceilingMs }, samples) {
  ok(samples.length === sampleCount, name + " requires " + sampleCount + " measurements");
  const elapsed = samples.map(({ counts, ms }) => {
    deepStrictEqual(counts, expected);
    ok(Number.isFinite(ms) && ms > 0, name + " invalid measurement");
    return ms;
  }).sort((a, b) => a - b);
  const medianMs = elapsed[Math.floor(sampleCount / 2)];
  ok(medianMs <= ceilingMs, name + " median " + medianMs + " ms exceeds " + ceilingMs + " ms");
  return { name, medianMs, ceilingMs, counts: samples[0].counts };
}

/** Warm and measure each production path serially, outside the live test runner. */
export async function checkHarnessPerformance() {
  const reports = [];
  for (const scenario of cases()) {
    const samples = [];
    for (let i = -warmups; i < sampleCount; i++) {
      const start = performance.now();
      const counts = await scenario.run();
      const ms = performance.now() - start;
      if (i >= 0) samples.push({ counts, ms });
    }
    const report = checkSamples(scenario, samples);
    reports.push({ ...report, medianMs: Number(report.medianMs.toFixed(3)) });
  }
  return { scope: "offline ACP overhead", sampleCount, warmups, reports };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.write(JSON.stringify(await checkHarnessPerformance(), null, 2) + "\n");
}
