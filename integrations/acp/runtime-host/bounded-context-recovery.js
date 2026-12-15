/** ACP /compact is an OpenCode command, not a portable protocol method. Own its
 * bounded use inside one outer turn, retaining the selected handle and effects. */
import { normalizeTurnResult } from "./turn-result.js";

export const CONTEXT_CONTINUATION = "Continue the current request from the compacted conversation. Completed tool calls and their effects have already happened. Use their retained results and check existing state before any further effects; do not repeat the original commands or edits just because the context was compacted.";

/** Forward live events and return one terminal result. Internal compaction and
 * continuation requests never resubmit the original text or attachments. */
export async function* runWithContextRecovery({ runtime, input, enabled, limits,
  contextUsage, now = Date.now, onTurnStarted }) {
  const started = now();
  let ordinal = 0;
  let remaining = limits.overflowCompactionAttempts;
  let used = contextUsage;
  const budget = Number.isSafeInteger(input.timeoutMs) ? input.timeoutMs : undefined;
  const request = (text, phase, attachments) => {
    if (input.signal?.aborted) {
      const promptStarted = Promise.reject(Object.assign(new Error("CANCELLED"), { code: "CANCELLED" }));
      promptStarted.catch(() => undefined);
      return { promptStarted, events: (async function* () {})(), result: Promise.resolve({ status: "cancelled" }) };
    }
    const timeoutMs = budget === undefined ? undefined : budget - (now() - started);
    if (timeoutMs !== undefined && timeoutMs <= 0) throw Object.assign(new Error("TURN_TIMEOUT"), { code: "TURN_TIMEOUT" });
    // ACPX 0.13.1's signal listener does not observe rejected cancellation
    // promises. Own that listener and cancel the captured turn, including
    // cancellation while its native client is still being prepared.
    const nativeTurn = runtime.startTurn({ ...input, signal: undefined, text, ...(ordinal === 0 ? {} : { requestId: `${input.requestId}:context:${++ordinal}` }),
      attachments, ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(phase === "compact" ? { mode: "prompt" } : {}) });
    let cancellation;
    const cancel = () => cancellation ??= Promise.resolve().then(() => nativeTurn.cancel?.());
    const abort = () => { void cancel().catch(() => undefined); };
    input.signal?.addEventListener("abort", abort, { once: true });
    const turn = { ...nativeTurn, cancel,
      removeAbortListener: () => input.signal?.removeEventListener("abort", abort) };
    onTurnStarted?.(turn);
    return turn;
  };
  async function* consume(turn, phase) {
    // Cancellation before submission rejects this promise, but the terminal
    // result still owns the outcome. Preserve it instead of inventing a failure.
    let submitted = true;
    try { await turn.promptStarted; } catch { submitted = false; }
    if (submitted) yield { type: "status", tag: "prompt_started", phase };
    try {
      for await (const event of turn.events) {
        if (event.type === "status" && event.tag === "usage_update" &&
            Number.isFinite(event.used) && Number.isFinite(event.size) && event.used >= 0 && event.size > 0) {
          used = { used: event.used, size: event.size };
        }
        yield event;
      }
      return normalizeTurnResult(await turn.result);
    } finally { turn.removeAbortListener?.(); }
  }
  async function* compact(reason) {
    // The runtime service watches this phase outside the adapter's event iterator.
    yield { type: "status", tag: "compaction_started", reason };
    ordinal = Math.max(1, ordinal);
    const result = yield* consume(request("/compact", "compact"), "compact");
    if (result.status !== "completed") return result;
    yield { type: "status", tag: "compaction_completed" };
    return result;
  }
  // ACP reports context occupancy at the end of a prompt. Compact before the
  // next prompt when it has reached the model's effective input allowance.
  if (enabled && used && used.used >= used.size - Math.min(limits.modelOutputTokens, Math.floor(used.size / 4))) {
    const compacted = yield* compact("pressure");
    if (compacted.status !== "completed") return compacted;
  }
  let result = yield* consume(request(input.text, "prompt", input.attachments), "prompt");
  // Byte pressure can precede token pressure. Give it at most one native summary
  // inside the existing time and overflow budgets, without replaying any input.
  let sizeRecoveryUsed = false;
  while (enabled && result.status === "failed" && remaining > 0) {
    const tooLarge = result.error.code === "PROVIDER_REQUEST_TOO_LARGE";
    if (tooLarge ? sizeRecoveryUsed : result.error.code !== "CONTEXT_WINDOW_EXCEEDED") break;
    if (tooLarge) sizeRecoveryUsed = true;
    remaining -= 1;
    const compacted = yield* compact(tooLarge ? "requestSize" : "overflow");
    if (compacted.status !== "completed") return compacted;
    result = yield* consume(request(CONTEXT_CONTINUATION, "prompt"), "continuation");
  }
  return result;
}
