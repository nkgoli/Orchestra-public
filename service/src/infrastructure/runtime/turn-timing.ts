/** Optional measurements from the supervised host. Only closed, numeric
 * counters from one terminal frame may reach local operational diagnostics. */
const durations = ["outputMs", "reasoningMs", "toolWaitMs", "permissionWaitMs", "quietMs"];
const required = [...durations, "durationMs", "outputEvents", "reasoningEvents", "tools", "permissions"];
const fields = new Set([...required, "firstOutputMs", "firstToolMs"]);

export type TurnTimingCallback = (timing: {
  durationMs: number;
  counters: Readonly<Record<string, number>>;
  outcome: "succeeded" | "failed" | "cancelled";
}) => void | Promise<void>;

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
        (numbers["firstToolMs"] ?? 0) > durationMs || (numbers["firstOutputMs"] ?? 0) > durationMs) return;
    delete numbers["durationMs"];
    const status = payload["kind"] === "turn.result" ? (payload["result"] as { status?: unknown } | undefined)?.status : undefined;
    const outcome = status === "completed" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed";
    void Promise.resolve(callback({ durationMs, counters: { ...numbers, turnSequence: sequence }, outcome }))
      .catch(() => undefined);
  } catch { /* A malformed or dropped measurement cannot affect delivery. */ }
}
