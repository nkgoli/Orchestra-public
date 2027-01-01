/** FR-RUNTIME-008/009: pure, provider-free checks for bridge completion and repeated tool safety fences. */
import assert from "node:assert/strict";
import test from "node:test";
import { acceptedTerminalReceipt, terminalRequestIdentity } from "../../integrations/acp/runtime-host/terminal-receipt.js";
import { RepeatedToolGuard, MAX_REPEATED_READS } from "../../integrations/acp/runtime-host/repeated-tool-guard.js";
import { TurnTiming } from "../../integrations/acp/runtime-host/turn-timing.js";
import { ProviderConsumptionGuard, MAX_EXECUTION_PROVIDER_REQUESTS } from "../../integrations/acp/runtime-host/provider-consumption-guard.js";
import { normalizedFailureCode, turnFailureRetryable } from "../../integrations/acp/runtime-host/turn-result.js";

const request = kind => Buffer.from(JSON.stringify({ kind, summary: "private report" }));
const receipt = (kind, outcome) => Buffer.from(JSON.stringify({ kind, eventRef: "event-1",
  attemptId: "attempt-1", ...(outcome === undefined ? {} : { outcome }) }));

test("accepted terminal bridge receipt stops a turn without an ACP tool event", () => {
  assert.deepEqual(acceptedTerminalReceipt("/agent/v1/updates", "POST", request("submission"), 202,
    receipt("submission")), { kind: "submission", attemptId: "attempt-1" });
  assert.deepEqual(acceptedTerminalReceipt("/agent/v1/updates", "POST", request("blocked"), 202,
    receipt("blocked")), { kind: "blocked", attemptId: "attempt-1" });
  assert.equal(acceptedTerminalReceipt("/agent/v1/updates", "POST", request("submission"), 202,
    receipt("submission", "needsWork")), undefined);
  assert.equal(acceptedTerminalReceipt("/agent/v1/updates", "POST", request("question"), 202,
    receipt("question")), undefined);
  assert.equal(acceptedTerminalReceipt("/agent/v1/updates", "POST", request("submission"), 409,
    receipt("submission")), undefined);
  assert.equal(acceptedTerminalReceipt("/agent/v1/updates", "POST", request("submission"), 202,
    receipt("blocked")), undefined);
  const binding = { tenantId: "tenant", projectId: "project", taskId: "task", attemptId: "attempt-1" };
  const body = Buffer.from(JSON.stringify({ kind: "submission", summary: "private report", idempotencyKey: "terminal-key" }));
  const identity = terminalRequestIdentity("/agent/v1/updates", "POST", body, binding);
  assert.deepEqual(terminalRequestIdentity("/agent/v1/updates", "POST", body, binding), identity);
  assert.match(identity.requestIdentityHash, /^[a-f0-9]{64}$/u); assert.match(identity.requestDigest, /^[a-f0-9]{64}$/u);
  for (const field of ["tenantId", "projectId", "taskId", "attemptId"]) {
    assert.notEqual(terminalRequestIdentity("/agent/v1/updates", "POST", body, { ...binding, [field]: "other" }).requestIdentityHash,
      identity.requestIdentityHash, `${field} binds the keyed operation`);
  }
  const changedBody = Buffer.from(JSON.stringify({ kind: "submission", summary: "different report", idempotencyKey: "terminal-key" }));
  assert.equal(terminalRequestIdentity("/agent/v1/updates", "POST", changedBody, binding).requestIdentityHash, identity.requestIdentityHash);
  assert.notEqual(terminalRequestIdentity("/agent/v1/updates", "POST", changedBody, binding).requestDigest, identity.requestDigest);
  for (const [path, method, body] of [["/agent/v1/other", "POST", request("submission")], ["/agent/v1/updates", "GET", request("submission")],
    ["/agent/v1/updates", "POST", request("submission")], ["/agent/v1/updates", "POST", Buffer.from("invalid")],
    ["/agent/v1/updates", "POST", Buffer.from(JSON.stringify({ kind: "question", idempotencyKey: "question" }))]]) {
    assert.equal(terminalRequestIdentity(path, method, body, binding), undefined, "unclassified/unkeyed requests cannot create replay proof");
  }
});

test("six identical completed reads across model messages stop the loop once", () => {
  const guard = new RepeatedToolGuard();
  for (let index = 0; index < MAX_REPEATED_READS; index += 1) {
    const call = { type: "tool_call", toolCallId: `call-${index}`, kind: "read",
      title: "read", rawInput: { file: "private-path" } };
    assert.equal(guard.observe({ ...call, status: "in_progress" }), false);
    assert.equal(guard.observe({ ...call, status: "completed" }), index === MAX_REPEATED_READS - 1);
    assert.equal(guard.observe({ ...call, status: "completed" }), false, "duplicate lifecycle status is ignored");
  }
});

test("polling a changing result stays live, then an unchanged result stops at the configured limit", () => {
  const guard = new RepeatedToolGuard(3);
  const call = (i, progress) => {
    const base = { type: "tool_call", toolCallId: String(i), toolName: "mcp__orchestra__get_work", kind: "other" };
    const rawInput = i % 2 ? { id: "same", section: "summary" } : { section: "summary", id: "same" };
    guard.observe({ ...base, status: "pending", rawInput });
    const rawOutput = i % 2 ? { progress, ready: false } : { ready: false, progress };
    guard.observe({ type: "tool_call", toolCallId: String(i), status: "in_progress", rawOutput });
    return guard.observe({ type: "tool_call", toolCallId: String(i), status: "completed" });
  };
  for (let i = 0; i <= 10; i++) assert.equal(call(i, i), false);
  assert.equal(call(11, 10), false);
  assert.equal(call(12, 10), true);
});

test("stop alternating status polls at the configured number of identical rounds", () => {
  for (const width of [2, 3]) {
    const guard = new RepeatedToolGuard(3);
    for (let index = 0; index < width * 3 + 2; index++) {
      const id = String(index);
      guard.observe({ type: "tool_call", toolCallId: id, toolName: "mcp__orchestra__get_work",
        kind: "other", rawInput: { task: index % width }, status: "pending" });
      assert.equal(guard.observe({ type: "tool_call", toolCallId: id, status: "completed",
        rawOutput: { status: "waiting" } }), index === width * 3 - 1);
    }
  }
  const error = { code: "REPETITIVE_TOOL_LOOP" };
  assert.equal(normalizedFailureCode(error), error.code);
  assert.equal(turnFailureRetryable(error, error.code), false, "no transport replay");
});

test("changing or unreported results and unrelated reads never prove a multi-read loop", () => {
  for (const mode of ["change", "toggle", "hidden", "ordinary"]) {
    const guard = new RepeatedToolGuard(2);
    for (let i = 0; i < 16; i++) {
      assert.equal(guard.observe({ type: "tool_call", toolCallId: String(i), status: "completed", kind: "read",
        toolName: mode === "ordinary" ? "read_file" : "get_work", rawInput: { task: mode === "toggle" ? 1 : i % 2 },
        rawOutput: mode === "hidden" ? undefined : { progress: mode === "change" ? i : i % 2 } }), false, mode);
    }
  }
});

test("identical polls cannot interrupt concurrent tools or pending approvals", () => {
  const guard = new RepeatedToolGuard(2);
  const poll = id => guard.observe({ type: "tool_call", toolCallId: String(id), status: "completed",
    toolName: "get_work", rawInput: { task: "one" }, rawOutput: { ready: false } });
  guard.observe({ type: "tool_call", toolCallId: "build", kind: "execute", status: "pending" });
  for (let i = 0; i < 4; i++) assert.equal(poll(i), false);
  guard.observe({ type: "tool_call", toolCallId: "build", status: "completed" });
  guard.permission("p1", true);
  guard.permission("p2", true);
  guard.permission("p1", false);
  for (let i = 4; i < 8; i++) assert.equal(poll(i), false);
  guard.permission("p2", false);
  guard.observe({ type: "tool_call", toolCallId: "other", kind: "execute", status: "pending" });
  guard.observe({ type: "tool_call", toolCallId: "other", status: "cancelled" });
  assert.equal(poll(8), false);
  assert.equal(poll(9), true);
});

test("a changed file at the same path, a failed read and a missing result break the run", () => {
  const guard = new RepeatedToolGuard(2);
  const read = (id, text, status = "completed") => guard.observe({ type: "tool_call", toolCallId: id,
    kind: "read", title: "read", rawInput: { path: "same" }, status, ...(text === undefined ? {} :
      { content: [{ type: "content", content: { type: "text", text } }] }) });
  assert.equal(read("1", "before"), false);
  assert.equal(read("2", "after"), false);
  assert.equal(read("3", "after", "failed"), false);
  assert.equal(read("4", "after"), false);
  assert.equal(read("5"), false);
  assert.equal(read("6", "after"), false);
  assert.equal(read("7", "after"), true);
});

test("a read whose output cannot be compared never terminates the turn", () => {
  const guard = new RepeatedToolGuard(2);
  const rawOutput = {};
  rawOutput.self = rawOutput;
  for (const id of ["1", "2"]) {
    assert.equal(guard.observe({ type: "tool_call", toolCallId: id, kind: "read", title: "read",
      rawInput: { id: "same" }, rawOutput, status: "completed" }), false);
  }
});

test("different inputs and writes reset the repeated-read streak", () => {
  const guard = new RepeatedToolGuard();
  for (let index = 0; index < 12; index += 1) {
    assert.equal(guard.observe({ type: "tool_call", toolCallId: `read-${index}`, kind: "read",
      title: "read", rawInput: { file: `file-${index % 2}` }, status: "completed" }), false);
  }
  for (let index = 0; index < 5; index += 1) {
    guard.observe({ type: "tool_call", toolCallId: `same-${index}`, kind: "search",
      title: "search", rawInput: { query: "same" }, status: "completed" });
  }
  guard.observe({ type: "tool_call", toolCallId: "edit", kind: "edit", status: "completed" });
  assert.equal(guard.observe({ type: "tool_call", toolCallId: "after-edit", kind: "search",
    title: "search", rawInput: { query: "same" }, status: "completed" }), false);
});

test("an adapter's other-kind built-in read is still a repeated read", () => {
  const guard = new RepeatedToolGuard();
  for (let index = 0; index < MAX_REPEATED_READS; index += 1) {
    const call = { type: "tool_call", toolCallId: `other-${index}`, kind: "other",
      toolName: "read", rawInput: { file: "same" }, status: "completed" };
    assert.equal(guard.observe(call), index === MAX_REPEATED_READS - 1);
  }
});

test("late tool arguments replace an empty pending event before repetition is counted", () => {
  const guard = new RepeatedToolGuard();
  for (let index = 0; index < 12; index += 1) {
    const base = { type: "tool_call", toolCallId: `late-${index}`, kind: "read", title: "read" };
    guard.observe({ ...base, status: "pending" });
    guard.observe({ ...base, status: "in_progress", rawInput: { file: `file-${index % 2}` } });
    assert.equal(guard.observe({ ...base, status: "completed" }), false);
  }
});

test("empty ACP argument placeholders do not falsely identify repeated reads", () => {
  const guard = new RepeatedToolGuard();
  for (let index = 0; index < 12; index += 1) {
    assert.equal(guard.observe({ type: "tool_call", toolCallId: `unknown-${index}`,
      kind: "read", title: "read", rawInput: {}, status: "completed" }), false);
  }
});

test("a no-tool model loop is capped before an extra provider request", () => {
  let monotonicTime = 0;
  const guard = new ProviderConsumptionGuard({ now: () => { const current = monotonicTime; monotonicTime += 1_001; return current; } });
  for (let index = 0; index < MAX_EXECUTION_PROVIDER_REQUESTS; index += 1) {
    assert.equal(guard.admit("execution-1").admitted, true);
  }
  assert.deepEqual(guard.admit("execution-1"), { admitted: false, newlyExhausted: true,
    reason: "budgetExceeded", requests: MAX_EXECUTION_PROVIDER_REQUESTS, inputTokens: 0 });
  assert.equal(guard.admit("execution-1").newlyExhausted, false);
  assert.equal(guard.admit("execution-2").admitted, true);
});

test("ADR-262: identical repeated Orchestra MCP reads stop like built-in reads; MCP writes do not count", () => {
  for (const toolName of ["mcp__orchestra__get_work", "orchestra_get_current_task_context", "collaboration_inbox", "orchestra.corpus_search", "mcp__orchestra__design_guide"]) {
    const guard = new RepeatedToolGuard();
    let tripped = false;
    for (let index = 0; index < MAX_REPEATED_READS; index += 1) {
      const call = { type: "tool_call", toolCallId: `${toolName}-${index}`, kind: "other", toolName, rawInput: { workItemId: "t1" } };
      guard.observe({ ...call, status: "in_progress" });
      tripped = guard.observe({ ...call, status: "completed" });
    }
    assert.equal(tripped, true, toolName);
  }
  const writes = new RepeatedToolGuard();
  for (let index = 0; index < MAX_REPEATED_READS + 2; index += 1) {
    const call = { type: "tool_call", toolCallId: `w-${index}`, kind: "other", toolName: "mcp__orchestra__publish_progress", rawInput: { text: "same" } };
    writes.observe({ ...call, status: "in_progress" });
    assert.equal(writes.observe({ ...call, status: "completed" }), false);
  }
  const lookalike = new RepeatedToolGuard();
  for (let index = 0; index < MAX_REPEATED_READS; index += 1) {
    const call = { type: "tool_call", toolCallId: `l-${index}`, kind: "other", toolName: "forget_work", rawInput: { id: 1 } };
    lookalike.observe({ ...call, status: "in_progress" });
    assert.equal(lookalike.observe({ ...call, status: "completed" }), false, "a name that merely ends in a read tool's letters does not count");
  }
});

test("read metrics count only matching completed input/output pairs and keep all digests private", () => {
  const guard = new RepeatedToolGuard();
  const run = (id, file, output) => {
    const event = { type: "tool_call", toolCallId: id, kind: "read", toolName: "read", rawInput: { file } };
    guard.observe({ ...event, status: "pending" });
    guard.observe({ ...event, status: "completed", rawOutput: output });
  };
  run("1", "a", "before");
  run("2", "b", "other");
  run("3", "a", "before");
  run("4", "a", "changed");
  run("5", "a", undefined);
  assert.deepEqual(guard.readCounts, { observedReads: 4, repeatedReads: 1,
    observedFileReads: 4, repeatedFileReads: 1, observedStatusPolls: 0, repeatedStatusPolls: 0,
    observedImageViews: 0, repeatedImagePaths: 0 });
});

test("Codex file locations and literal shell reads have separate metrics and never change the loop decision", () => {
  const guard = new RepeatedToolGuard(2);
  const timing = new TurnTiming(() => 0);
  let calls = 0;
  const read = (start, output, status = "completed") => {
    const id = String(++calls);
    for (const frame of [{ status: "in_progress", ...start }, { status, title: "tool call", rawOutput: output }]) {
      assert.equal(guard.observe({ type: "tool_call", toolCallId: id, ...frame }), false);
      timing.observe({ type: "tool_call", toolCallId: id, status: frame.status, ...guard.readCounts }, true);
    }
  };
  const native = { kind: "read", title: "Read file 'private.ts'", locations: [{ path: "private.ts" }] };
  const response = formatted_output => ({ formatted_output, exit_code: 0 });
  read(native, response("old"));
  read(native, response("new"));
  read(native, response("old"));
  read(native, response("old"));
  read(native, response("old"), "failed");
  read(native, response("old"));
  read(native, undefined);
  read({ ...native, locations: [{ path: "other" }] }, response("old"));
  const shell = command => ({ kind: "execute", rawInput: { command, cwd: "private" },
    content: [{ type: "terminal", terminalId: String(calls) }] });
  const commands = ['powershell.exe -NoProfile -Command "Get-Content -Raw -LiteralPath private.ts"',
    "Get-Content src/private.ts | Select-Object -Skip 1 -First 4", ["/bin/bash", "-lc", "cat private.ts"]];
  for (const cmd of commands) {
    read(shell(cmd), response("text"));
    read(shell(cmd), response("text"));
  }
  for (const cmd of ["npm test", "Write-Output 'cat private.ts'", "Get-Content file | Set-Content x", "cat one; cat two",
    "cat path >> other", "cat $(whoami)", "Get-Content env:SECRET", "rg private.ts", "Get-Content *.ts"]) read(shell(cmd), response("text"));
  read(shell("cat private.ts"), { formatted_output: "failed", exit_code: 1 });
  read(shell("cat private.ts"), { exit_code: 0 });
  const expected = { observedReads: 0, repeatedReads: 0, observedFileReads: 11, repeatedFileReads: 4,
    observedStatusPolls: 0, repeatedStatusPolls: 0, observedImageViews: 0, repeatedImagePaths: 0 };
  assert.deepEqual(guard.readCounts, expected);
  const measurements = timing.finish();
  for (const key of Object.keys(expected)) assert.equal(measurements[key], expected[key]);
  assert.doesNotMatch(JSON.stringify(measurements), /private|SECRET|\bold\b|[0-9a-f]{64}/u);
});

test("path-only image notices and status polls retain legacy totals without proving identical file content", () => {
  const guard = new RepeatedToolGuard();
  const call = (toolCallId, details) => guard.observe({ type: "tool_call", toolCallId, status: "completed", ...details });
  const path = "private.png";
  const image = { kind: "read", title: "View Image " + path, rawInput: { path }, locations: [{ path }],
    content: [{ type: "content", content: { type: "resource_link", name: path, uri: path } }] };
  call("view1", image);
  call("view2", image);
  call("view2", image);
  const poll = { kind: "other", toolName: "mcp__orchestra__get_work", rawInput: { task: "private" } };
  call("work1", { ...poll, rawOutput: { version: 1 } });
  call("work2", { ...poll, rawOutput: { version: 1 } });
  call("work3", { ...poll, rawOutput: { version: 2 } });
  call("work4", poll);
  call("search", { kind: "search", rawInput: { file: path }, rawOutput: "match" });
  call("other", { kind: "read", title: "List files", rawInput: { path }, rawOutput: "entry" });
  assert.deepEqual(guard.readCounts, { observedReads: 7, repeatedReads: 2,
    observedFileReads: 0, repeatedFileReads: 0, observedStatusPolls: 3, repeatedStatusPolls: 1,
    observedImageViews: 2, repeatedImagePaths: 1 });
});
