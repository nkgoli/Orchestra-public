/** Tool timing is passive. Tests use an injected clock and never start tools or providers. */
import assert from "node:assert/strict";
import test from "node:test";
import { toolTimingHint } from "../../integrations/acp/runtime-host/tool-activity.js";
import { TurnTiming } from "../../integrations/acp/runtime-host/turn-timing.js";
import { turnTimingReport } from "../turn-timing.mjs";

function clock() {
  let now = 0;
  const timing = new TurnTiming(() => now);
  return {
    tool(at, toolCallId, status, kind = "read", privateFrame = false, rawInput) {
      now = at;
      const event = { type: "tool_call", toolCallId, kind, status, rawInput };
      timing.observe({ ...event, timingHint: toolTimingHint(event) }, privateFrame);
    },
    finish(at) { now = at; return timing.finish(); },
  };
}

test("long running processes are inferred only after independent sequential completions", () => {
  for (const sequential of [true, false]) {
    const c = clock();
    c.tool(0, "local-secret", "pending", "execute");
    c.tool(100, "a", "pending");
    if (!sequential) c.tool(120, "b", "pending");
    c.tool(200, "a", "completed");
    if (sequential) c.tool(250, "b", "in_progress");
    c.tool(300, "b", "completed");
    c.tool(400, "permission:x", "pending", "other", true);
    c.tool(450, "permission:x", "completed", "other", true);
    c.tool(20_000, "local-secret", "completed");
    const { toolActivity: activity, toolWaitMs } = c.finish(21_000);
    assert.equal(toolWaitMs, 19_950);
    assert.equal(activity.backgroundCalls, sequential ? 1 : 0);
    assert.equal(activity.foregroundMs, sequential ? 150 : toolWaitMs);
    assert.equal(activity.backgroundMs, sequential ? 19_800 : 0);
    assert.equal(activity.parallelMs, sequential ? 150 : 200);
    assert.equal(activity.peakTools, sequential ? 2 : 3);
    assert.equal(activity.groups.find(x => x.name === "shell").activeMs, 20_000);
    assert.ok(!JSON.stringify(activity).includes("local-secret"));
  }
});

test("mirrors, late progress, reused IDs, statusless hint updates and missing finishes", () => {
  const c = clock();
  c.tool(0, "a", "pending", "execute");
  c.tool(5, "a", undefined, "execute", true, { command: 'pwsh -Command "npm run build"', run_in_background: true });
  c.tool(10, "a", "in_progress", "execute", true);
  c.tool(20, "a", "completed", "execute", true);
  c.tool(21, "a", "completed");
  c.tool(22, "a", "in_progress");
  c.tool(30, "a", "pending");
  c.tool(40, "a", "failed");
  c.tool(50, "b", "pending");
  const { toolActivity: a, tools } = c.finish(150);
  assert.equal(tools, 3);
  assert.deepEqual(a, { toolOpenMs: 130, foregroundMs: 10, backgroundMs: 20, unresolvedMs: 100, parallelMs: 0,
    trackedCalls: 3, backgroundCalls: 1, unfinished: 1, oldestOpenMs: 100, peakTools: 1,
    groups: [{ name: "build", calls: 1, activeMs: 20, longestMs: 20, failed: 0, unfinished: 0, backgroundCalls: 1 },
      { name: "files", calls: 2, activeMs: 110, longestMs: 100, failed: 1, unfinished: 1, backgroundCalls: 0 }] });
});

test("private tool classification supports both adapter layouts and exports no input", () => {
  const args = { connectionId: "bundled:3d-creation", name: "scene_preview", arguments: { path: "sensitive" } };
  for (const event of [{ title: "mcp__orchestra__mcp_call", rawInput: args },
    { rawInput: { server: "orchestra", tool: "mcp_call", arguments: args } },
    { title: "mcp_bundled_3d_creation_scene_export" }])
    assert.deepEqual(toolTimingHint(event), { group: "blender" });
  assert.equal(toolTimingHint({ title: "mcp_bundled_playwright_browser_click" }).group, "browser");
  assert.equal(toolTimingHint({ title: "mcp__commands__exec_command", rawInput: { cmd: "npm test" } }).group, "verification");
});

test("turn overlap uses interval union and tool details require an exact match, even across rotated logs", async () => {
  const c = clock();
  c.tool(0, "a", "pending");
  c.tool(25, "a", "completed");
  const { toolActivity: { groups: [{ name, ...counts }], ...activity }, durationMs, ...counters } = c.finish(100);
  const base = { runtimeTurnId: "one", durationMs, observedAt: new Date(200).toISOString() };
  const turn = { ...base, code: "ACP_TURN_TIMING", diagnosticId: "1", counters };
  const detail = { ...base, code: "ACP_TOOL_TIMING", stage: "toolTiming", diagnosticId: "2", counters: activity };
  const group = { ...base, code: "ACP_TOOL_GROUP", stage: name, diagnosticId: "3", counters: counts };
  const second = { ...turn, runtimeTurnId: "two", diagnosticId: "4", observedAt: new Date(260).toISOString() };
  const complete = await turnTimingReport([group, group, turn, detail, { ...turn, diagnosticId: "5" }]);
  assert.equal(complete.toolActivity.partial, false);
  assert.equal(complete.toolActivity.groups[0].calls, 1);
  const partial = await turnTimingReport([detail, second, turn, { ...group, stage: "private-path" }]);
  assert.equal(partial.toolActivity.profiledTurns, 1);
  assert.equal(partial.toolActivity.partial, true);
  assert.equal(partial.turns, 2);
  assert.deepEqual(partial.concurrency, { observedTurns: 2, agentMs: 200, wallMs: 160, overlapMs: 40, peakAgents: 2 });
  assert.ok(!JSON.stringify(partial).includes("private-path"));
  assert.equal((await turnTimingReport([second, detail, group])).toolActivity, undefined);
  assert.equal((await turnTimingReport([turn])).toolActivity, undefined);
});

test("actual MCP latency is attributed by admitted operation and kept separate from open calls", async () => {
  const request = { code: "MCP_REQUEST_FINISHED", stage: "tools_call", diagnosticId: "a", correlationId: "hidden",
    durationMs: 24, instanceId: "bundled:3d-creation" };
  const operation = { ...request, code: "MCP_LIVE_REQUEST_COMPLETED", stage: "liveMcp.scene_preview" };
  const result = await turnTimingReport([request, request, operation, { ...request, code: "MCP_REQUEST_FAILED", diagnosticId: "b", durationMs: 4 },
    { ...operation, correlationId: "z", stage: "liveMcp.hidden" }, { ...request, correlationId: "z", diagnosticId: "c", outcome: "failed", reasonCode: "MCP_TOOL_FAILED" }]);
  assert.deepEqual(result.requestTimings, [
    { name: "scene_preview", durationMs: { count: 2, median: 4, p95: 24 }, failed: 1, cumulativeMs: 28, longestMs: 24 },
    { name: "scene", durationMs: { count: 1, median: 24, p95: 24 }, failed: 1, cumulativeMs: 24, longestMs: 24 }]);
  assert.equal(result.turns, 0);
  assert.ok(!JSON.stringify(result).includes("hidden"));
});
