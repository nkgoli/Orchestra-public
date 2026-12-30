/** Portable ACP model-wait supervision for adapters whose provider traffic is
 * internal. Tool/compaction waits have separate deadlines; only model deltas extend it. */
import { ActivityDeadline } from "./activity-deadline.js";
import { isOpenCodeProvider } from "./open-code-providers.js";

/** ADR-373: every agent whose model traffic stays inside its own program gets this watchdog; OpenCode routes are watched at the provider proxy. */
export function portableModelIdleApplies(agent) {
  return typeof agent === "string" && agent.length > 0 && !isOpenCodeProvider(agent);
}

export class AcpModelIdle {
  #turns = new Map();
  /** `toolOpenMs` and `toolExpired` (ADR-373) bound how long one tool call may stay open; without them a tool waits as before. */
  constructor({ timeoutMs, startupMs = timeoutMs, expired, toolOpenMs, toolExpired, modelClock = {}, ...clock }) {
    Object.assign(this, { timeoutMs, startupMs, expired, toolOpenMs, toolExpired, modelClock, clock });
  }
  observe(frame) {
    const key = JSON.stringify([frame.sessionKey, frame.requestId]);
    if (frame.kind === "turn.result" || frame.kind === "turn.failure") {
      this.cancel(frame); return;
    }
    const event = frame.event;
    let turn = this.#turns.get(key);
    // A native adapter can stall before it acknowledges the prompt. Start only
    // on admission to the active slot, never while queued behind another turn.
    const promptStarted = event?.type === "status" && event.tag === "prompt_started";
    if (!turn && (promptStarted || (event?.type === "status" && event.tag === "turn_started"))) {
      const identity = { sessionKey: frame.sessionKey, requestId: frame.requestId };
      const deadline = new ActivityDeadline({ ...this.clock, ...this.modelClock, timeoutMs: promptStarted ? this.timeoutMs : this.startupMs,
        code: "MODEL_IDLE_TIMEOUT", expired: () => this.expired(identity) });
      turn = { identity, deadline, tools: new Set(), toolDeadlines: new Map(), settled: new Set(), promptStarted, compacting: event.phase === "compact" };
      this.#turns.set(key, turn);
      if (turn.compacting) deadline.pause();
    } else if (turn && promptStarted && !turn.promptStarted) {
      // Give the model its full quiet reasoning interval once, even after a
      // slow startup. Repeated status frames are not evidence of progress.
      turn.promptStarted = true;
      turn.deadline.timeoutMs = this.timeoutMs;
      if (event.phase === "compact") {
        turn.compacting = true;
        turn.deadline.pause();
      } else if (!turn.compacting && turn.tools.size === 0) turn.deadline.progress();
    }
    if (!turn) return;
    if (event?.type === "status" && event.tag === "compaction_started") {
      turn.compacting = true;
      turn.deadline.pause();
    } else if (event?.type === "status" && ["compaction_completed", "compaction_cancelled", "compaction_failed"].includes(event.tag) && turn.compacting) {
      turn.compacting = false;
      if (turn.tools.size === 0) turn.deadline.progress();
    }
    if (event?.type === "tool_call" && typeof event.toolCallId === "string") {
      if (["completed", "failed", "error", "cancelled"].includes(event.status)) {
        turn.settled.add(event.toolCallId);
        turn.toolDeadlines.get(event.toolCallId)?.dispose();
        turn.toolDeadlines.delete(event.toolCallId);
        const wasWaiting = turn.tools.delete(event.toolCallId);
        if (wasWaiting && turn.tools.size === 0 && !turn.compacting) turn.deadline.progress();
      } else if (["pending", "in_progress"].includes(event.status) && !turn.settled.has(event.toolCallId)) {
        turn.tools.add(event.toolCallId); turn.deadline.pause();
        // ADR-373: a tool call that stays open past its ceiling stops the turn, instead of holding it until the longest-turn limit.
        // Native compaction uses a tool-shaped ACP update, but its own absolute
        // deadline controls it. Ordinary overlapping tools retain their ceiling.
        if (event.rawInput?.orchestraRuntimePhase !== "compaction" &&
            this.toolOpenMs !== undefined && this.toolExpired !== undefined && !turn.toolDeadlines.has(event.toolCallId)) {
          const call = { ...turn.identity, toolCallId: event.toolCallId,
            ...(typeof event.title === "string" ? { toolTitle: event.title } : {}), ...(typeof event.kind === "string" ? { toolKind: event.kind } : {}) };
          turn.toolDeadlines.set(event.toolCallId, new ActivityDeadline({ ...this.clock, timeoutMs: this.toolOpenMs,
            code: "SHELL_TOOL_TIMEOUT", expired: () => this.toolExpired(call) }));
        }
      }
    }
    if (!turn.compacting && turn.tools.size === 0 && event?.type === "text_delta" && typeof event.text === "string" && event.text.length > 0) {
      turn.deadline.progress();
    }
  }
  cancel(identity) {
    const key = JSON.stringify([identity.sessionKey, identity.requestId]);
    const turn = this.#turns.get(key);
    turn?.deadline.dispose();
    for (const deadline of turn?.toolDeadlines.values() ?? []) deadline.dispose();
    this.#turns.delete(key);
  }
  dispose() {
    for (const turn of this.#turns.values()) {
      turn.deadline.dispose();
      for (const deadline of turn.toolDeadlines.values()) deadline.dispose();
    }
    this.#turns.clear();
  }
}
