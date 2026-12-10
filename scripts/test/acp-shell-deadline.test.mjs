/** FR-RUNTIME-008/009: command deadlines survive stalled iterators, sparse updates and missing cleanup. */
import assert from "node:assert/strict";
import test from "node:test";
import { ShellCommandDeadlines, SHELL_COMPLETION_GRACE_MS } from "../../integrations/acp/runtime-host/shell-command-deadline.js";
import { projectRuntimeActivityEvent } from "../../integrations/acp/runtime-host/activity-event.js";

/** Advance scheduled callbacks deterministically, including callbacks that schedule bounded cleanup. */
export function deadlineClock() {
  let now = 0, serial = 0;
  const pending = new Map();
  return {
    now: () => now,
    schedule(fn, delay) { const id = ++serial; pending.set(id, { at: now + delay, fn }); return id; },
    unschedule(id) { pending.delete(id); },
    get pendingCount() { return pending.size; },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...pending].filter(([, value]) => value.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; pending.delete(next[0]); next[1].fn();
      }
      now = end;
    },
  };
}

// V1 CJS spawn interception and its fake-process cases are retired.
// Real V2 Windows pipe behavior is qualified by verify-opencode-shell-completion.mjs.

test("FR-RUNTIME-008: shell deadline survives a sparse stream and never replays a command", () => {
  const clock = deadlineClock(), expired = [], titles = new Map(), timeouts = new Map();
  const guard = new ShellCommandDeadlines({ ...clock, expired: call => expired.push(call) });
  const frame = (event, requestId = "turn") => ({ kind: "turn.event", sessionKey: "session", requestId,
    event: projectRuntimeActivityEvent(event, titles, true, timeouts) });
  const pending = frame({ type: "tool_call", toolCallId: "shell", status: "pending", kind: "execute",
    title: "private command", rawInput: { command: "private command", timeout: 700_000 } });
  assert.equal(pending.event.executionTimeoutMs, 700_000);
  assert.equal(pending.event.rawInput, undefined);
  guard.observe(pending);
  clock.advance(900_000);
  assert.equal(expired.length, 0, "permission waiting is not execution time");
  const running = frame({ type: "tool_call", toolCallId: "shell", status: "in_progress" });
  guard.observe(running);
  clock.advance(600_000);
  guard.observe(running);
  guard.observe(frame({ type: "assistant", text: "progress" }));
  clock.advance(100_000 + SHELL_COMPLETION_GRACE_MS - 1);
  assert.equal(expired.length, 0);
  clock.advance(1);
  assert.deepEqual(expired, [{ sessionKey: "session", requestId: "turn", toolCallId: "shell", timeoutMs: 700_000 }]);
  guard.observe(running);
  clock.advance(1_000_000);
  assert.equal(expired.length, 1, "late running updates cannot extend or retrigger the deadline");
  guard.dispose();
  assert.equal(clock.pendingCount, 0);
});

test("ADR-466: approval suspends only the matching OpenCode command's execution deadline", () => {
  const clock = deadlineClock(), expired = [];
  const guard = new ShellCommandDeadlines({ ...clock, expired: value => expired.push(value) });
  const identity = { sessionKey: "session", requestId: "turn" };
  const started = toolCallId => ({ ...identity, kind: "turn.event",
    event: { type: "tool_call", toolCallId, status: "in_progress", executionTimeoutMs: 100 } });
  const permission = (status, prompt = "first") => ({ ...identity, activity: {
    type: "tool_call", toolCallId: `permission:${prompt}`, commandCallId: "command", status } });
  guard.observe(started("command"));
  guard.observe(started("other-command"));
  guard.observePermission(permission("pending"));
  guard.observePermission(permission("pending", "second"));
  clock.advance(600_000);
  assert.deepEqual(expired.map(call => call.toolCallId), ["other-command"]);
  guard.observePermission(permission("completed"));
  guard.observe(started("command"));
  clock.advance(600_000);
  assert.equal(expired.length, 1, "a sibling approval for the same command still waits");
  guard.observePermission(permission("completed", "second"));
  clock.advance(100 + SHELL_COMPLETION_GRACE_MS - 1);
  assert.equal(expired.length, 1);
  clock.advance(1);
  assert.deepEqual(expired.map(call => call.toolCallId), ["other-command", "command"]);
  guard.dispose();
  assert.equal(clock.pendingCount, 0);
});

test("FR-RUNTIME-008: completion, exact-turn identity and shutdown disarm deadlines", () => {
  for (const ending of ["completed", "failed", "turn.result", "turn.failure", "receipt", "dispose"]) {
    const clock = deadlineClock(), expired = [];
    const guard = new ShellCommandDeadlines({ ...clock, expired: value => expired.push(value) });
    const running = { kind: "turn.event", sessionKey: "s", requestId: "one",
      event: { type: "tool_call", toolCallId: "tool", status: "in_progress", executionTimeoutMs: 10 } };
    guard.observe(running);
    // The same tool ID in a different turn must have a separate deadline.
    guard.observe({ ...running, requestId: "two" });
    if (ending === "dispose") guard.dispose();
    else if (ending === "receipt") guard.finishTurn(running);
    else if (ending.startsWith("turn.")) guard.observe({ ...running, kind: ending });
    else guard.observe({ ...running, event: { type: "tool_call", toolCallId: "tool", status: ending } });
    if (ending !== "dispose") guard.observe(running);
    clock.advance(10 + SHELL_COMPLETION_GRACE_MS);
    assert.deepEqual(expired.map(call => call.requestId), ending === "dispose" ? [] : ["two"], ending);
    guard.dispose();
    assert.equal(clock.pendingCount, 0);
  }
});

test("FR-RUNTIME-008: only native OpenCode shells carry deadlines; long commands keep their allowance", () => {
  const event = { type: "tool_call", toolCallId: "id", kind: "execute", status: "in_progress", rawInput: { command: "private" } };
  assert.equal(projectRuntimeActivityEvent(event, new Map(), true).executionTimeoutMs, 120_000);
  assert.equal(projectRuntimeActivityEvent(event).executionTimeoutMs, undefined, "other adapters unchanged");
  for (const input of [{ timeout: 1 }, { command: "private", server: "mcp", timeout: 1 },
    ...[0, -1, "100", NaN, Infinity, 1.5].map(timeout => ({ command: "private", timeout }))]) {
    assert.equal(projectRuntimeActivityEvent({ ...event, rawInput: input }, new Map(), true).executionTimeoutMs, undefined);
  }
  const clock = deadlineClock(), expired = [];
  const guard = new ShellCommandDeadlines({ ...clock, expired: value => expired.push(value) });
  const timeout = 2_147_483_648;
  guard.observe({ kind: "turn.event", sessionKey: "s", requestId: "long", event: { ...event, executionTimeoutMs: timeout } });
  clock.advance(timeout + SHELL_COMPLETION_GRACE_MS - 1);
  assert.equal(expired.length, 0, "large timer values must not overflow into an immediate timeout");
  clock.advance(1);
  assert.equal(expired.length, 1);
});

test("FR-RUNTIME-008: normal cleanup gets time to finish, and a fresh call may reuse its adapter ID", () => {
  const clock = deadlineClock(), expired = [];
  const guard = new ShellCommandDeadlines({ ...clock, expired: value => expired.push(value) });
  const frame = status => ({ kind: "turn.event", sessionKey: "s", requestId: "r", event: {
    type: "tool_call", toolCallId: "reused", status, executionTimeoutMs: 700_000 } });
  guard.observe(frame("in_progress"));
  clock.advance(705_000);
  assert.equal(expired.length, 0, "native timeout + kill escalation + finalization is allowed");
  guard.observe(frame("completed"));
  guard.observe(frame("in_progress"));
  clock.advance(800_000);
  assert.equal(expired.length, 0, "a stale update cannot rearm a completed call");
  guard.observe(frame("pending"));
  guard.observe(frame("in_progress"));
  clock.advance(700_000 + SHELL_COMPLETION_GRACE_MS);
  assert.equal(expired.length, 1, "a genuine reused-ID command remains supervised");
});
