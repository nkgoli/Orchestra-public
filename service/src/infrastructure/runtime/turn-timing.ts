/** Optional measurements from the supervised host. Only closed, numeric
 * counters from one terminal frame may reach local operational diagnostics. */
const durations = ["outputMs", "reasoningMs", "toolWaitMs", "permissionWaitMs", "quietMs"];
const required = [...durations, "durationMs", "outputEvents", "reasoningEvents", "tools", "permissions"];
const fields = new Set([...required, "firstOutputMs", "firstToolMs", "providerWaitMs", "firstActivityMs"]);

export type TurnTimingCallback = (timing: {
  durationMs: number;
  counters: Readonly<Record<string, number>>;
  reasonCode?: string;
  outcome: "succeeded" | "failed" | "cancelled";
}) => void | Promise<void>;

/** Forward a validated terminal measurement once. Only a watchdog failure proves a stall. */
export function observeTurnTiming(value: unknown, payload: Record<string, unknown>, sequence: number,
  callback: TurnTimingCallback): void {
  try {
    if ((payload["kind"] !== "turn.failure" && payload["kind"] !== "turn.result") ||
        !value || typeof value !== "object" || Array.isArray(value)) return;
    const numbers: Record<string, number> = {};
    for (const [key, count] of Object.entries(value)) {
      if (!fields.has(key) || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return;
      numbers[key] = count;
    }
    const durationMs = numbers["durationMs"]!;
    if (required.some(key => numbers[key] === undefined) ||
        durations.reduce((sum, key) => sum + numbers[key]!, 0) !== durationMs ||
        (numbers["firstToolMs"] !== undefined) !== (numbers["tools"]! > 0) ||
        (numbers["firstOutputMs"] !== undefined) !== (numbers["outputEvents"]! > 0) ||
        (numbers["providerWaitMs"] ?? 0) > numbers["quietMs"]! ||
        (numbers["firstToolMs"] ?? 0) > durationMs || (numbers["firstOutputMs"] ?? 0) > durationMs) return;
    const first = numbers["firstActivityMs"];
    if (first !== undefined && (numbers["providerWaitMs"] !== undefined || first > numbers["quietMs"]! ||
        first > (numbers["firstToolMs"] ?? durationMs) || first > (numbers["firstOutputMs"] ?? durationMs) ||
        !["tools", "permissions", "outputEvents", "reasoningEvents"].some(key => numbers[key]! > 0))) return;
    delete numbers["durationMs"];
    const status = payload["kind"] === "turn.result" ? (payload["result"] as { status?: unknown } | undefined)?.status : undefined;
    const outcome = status === "completed" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed";
    const reason = payload["kind"] === "turn.failure" ? payload["code"] : undefined;
    const reasonCode = reason === "MODEL_IDLE_TIMEOUT" || reason === "SHELL_TOOL_TIMEOUT" || reason === "COMPACTION_TIMEOUT"
      ? reason : undefined;
    // A diagnostic admits twelve counters. Retain measured latency in preference
    // to the replay cursor when the full set of optional counters is present.
    if (numbers["providerWaitMs"] === undefined && first === undefined) numbers["turnSequence"] = sequence;
    void Promise.resolve(callback({ durationMs, counters: numbers, outcome, ...(reasonCode ? { reasonCode } : {}) }))
      .catch(() => undefined);
  } catch { /* A malformed or dropped measurement cannot affect delivery. */ }
}
