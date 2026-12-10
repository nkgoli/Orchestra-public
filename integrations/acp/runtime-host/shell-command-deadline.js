/** FR-RUNTIME-008: supervise native shell completion outside the adapter that owns process cleanup. */
import { runtimeLimits } from "./runtime-limits.js";

export const SHELL_TOOL_TIMEOUT = "SHELL_TOOL_TIMEOUT";
export const SHELL_COMPLETION_GRACE_MS = 10_000;
export const SHELL_CANCELLATION_GRACE_MS = 3_000;
const MAX_TIMER_DELAY = 2_147_483_647;

/** Project only a numeric deadline from OpenCode's native execute event; command text stays private. */
export function nativeShellTimeout(event, openCode) {
  if (!openCode || event?.type !== "tool_call" || event.kind !== "execute" ||
      typeof event.rawInput?.command !== "string" || event.rawInput?.server !== undefined) return undefined;
  const timeout = event.rawInput.timeout;
  // ADR-327: OpenCode's default, which the service sets for this runtime (two minutes unless the person changed it).
  return timeout === undefined ? runtimeLimits().shellCommandMs :
    Number.isSafeInteger(timeout) && timeout > 0 ? timeout : undefined;
}

/** Per-call deadlines survive missing completion events and ignore chatter, heartbeats and duplicate updates. */
export class ShellCommandDeadlines {
  #calls = new Map();
  #settled = new Map();
  #permissionWaits = new Map();
  #finishedTurns = new Set();
  constructor({ expired, now = Date.now, schedule = setTimeout, unschedule = clearTimeout }) {
    this.expired = expired;
    this.now = now;
    this.schedule = schedule;
    this.unschedule = unschedule;
  }

  /** Start on execution, not permission waiting; completion may omit every field except the call ID. */
  observe(frame) {
    const turn = JSON.stringify([frame.sessionKey, frame.requestId]);
    if (frame.kind === "turn.result" || frame.kind === "turn.failure") { this.finishTurn(frame); return; }
    if (this.#finishedTurns.has(turn)) return;
    const event = frame.event;
    if (frame.kind !== "turn.event" || event?.type !== "tool_call" || typeof event.toolCallId !== "string") return;
    const key = JSON.stringify([turn, event.toolCallId]);
    if (["completed", "failed", "error"].includes(event.status)) {
      if (this.#calls.has(key) || event.executionTimeoutMs !== undefined || this.#permissionWaits.has(key)) this.#settled.set(key, turn);
      this.#permissionWaits.delete(key);
      this.#clear(key);
      return;
    }
    // An explicit new pending lifecycle may reuse an adapter ID after completion.
    if (event.status === "pending" && Number.isSafeInteger(event.executionTimeoutMs) && event.executionTimeoutMs > 0 &&
        !this.#calls.has(key)) this.#settled.delete(key);
    if (event.status !== "in_progress" || this.#settled.has(key) || this.#calls.has(key) ||
        !Number.isSafeInteger(event.executionTimeoutMs) || event.executionTimeoutMs <= 0) return;
    const call = { sessionKey: frame.sessionKey, requestId: frame.requestId, toolCallId: event.toolCallId,
      timeoutMs: event.executionTimeoutMs };
    this.#calls.set(key, call);
    if (!this.#permissionWaits.has(key)) this.#arm(key, turn, call);
  }

  /** OpenCode sends in_progress before asking. Give only that command its execution budget after approval settles. */
  observePermission({ sessionKey, requestId, activity }) {
    const { commandCallId, toolCallId, status } = activity ?? {};
    if (typeof commandCallId !== "string" || typeof toolCallId !== "string" || !toolCallId.startsWith("permission:")) return;
    const turn = JSON.stringify([sessionKey, requestId]);
    const key = JSON.stringify([turn, commandCallId]);
    if (this.#finishedTurns.has(turn) || this.#settled.has(key)) return;
    const call = this.#calls.get(key);
    let waiting = this.#permissionWaits.get(key);
    if (status === "pending") {
      if (waiting === undefined) {
        waiting = { turn, prompts: new Set() };
        this.#permissionWaits.set(key, waiting);
        if (call !== undefined) this.#disarm(call);
      }
      waiting.prompts.add(toolCallId);
    } else if (status === "completed" && waiting?.prompts.delete(toolCallId) && waiting.prompts.size === 0) {
      this.#permissionWaits.delete(key);
      if (call !== undefined) this.#arm(key, turn, call);
    }
  }

  #arm(key, turn, call) {
    const delay = call.timeoutMs + SHELL_COMPLETION_GRACE_MS;
    const due = this.now() + delay;
    const check = () => {
      if (call.check !== check) return;
      const remaining = due - this.now();
      if (remaining > 0) { call.timer = this.schedule(check, Math.min(remaining, MAX_TIMER_DELAY)); return; }
      this.#calls.delete(key);
      this.#settled.set(key, turn);
      this.expired({ sessionKey: call.sessionKey, requestId: call.requestId, toolCallId: call.toolCallId, timeoutMs: call.timeoutMs });
    };
    call.check = check;
    call.timer = this.schedule(check, Math.min(delay, MAX_TIMER_DELAY));
  }

  /** An authoritative terminal receipt disarms all commands belonging to that exact turn. */
  finishTurn({ sessionKey, requestId }) {
    const turn = JSON.stringify([sessionKey, requestId]);
    this.#finishedTurns.add(turn);
    for (const [key, owner] of this.#settled) if (owner === turn) this.#settled.delete(key);
    for (const [key, waiting] of this.#permissionWaits) if (waiting.turn === turn) this.#permissionWaits.delete(key);
    for (const [key, call] of this.#calls) {
      if (call.sessionKey === sessionKey && call.requestId === requestId) this.#clear(key);
    }
  }

  /** Release deadlines when the owned runtime stops; stale callbacks remain harmless. */
  dispose() {
    for (const key of this.#calls.keys()) this.#clear(key);
    this.#settled.clear();
    this.#permissionWaits.clear();
    this.#finishedTurns.clear();
  }
  #disarm(call) {
    this.unschedule(call.timer);
    call.check = undefined;
    call.timer = undefined;
  }
  #clear(key) {
    const call = this.#calls.get(key);
    if (call !== undefined) this.#disarm(call);
    this.#calls.delete(key);
  }
}
