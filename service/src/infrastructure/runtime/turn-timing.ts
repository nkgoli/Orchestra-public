/** Optional measurements from the supervised host. Only closed, numeric
 * counters from one terminal frame may reach local operational diagnostics. */
import { randomUUID } from "node:crypto";
import type { OperationalDiagnosticEvent } from "../../ports/index.js";

const durations = ["outputMs", "reasoningMs", "toolWaitMs", "permissionWaitMs", "quietMs"];
const required = [...durations, "durationMs", "outputEvents", "reasoningEvents", "tools", "permissions"];
const fields = new Set([...required, "firstOutputMs", "firstToolMs", "providerWaitMs", "firstActivityMs", "observedReads", "repeatedReads"]);
const readDetails = [
  ["observedFileReads", "repeatedFileReads"],
  ["observedStatusPolls", "repeatedStatusPolls"],
  ["observedImageViews", "repeatedImagePaths"],
] as const;
const readDetailFields = new Set<string>(readDetails.flat());
type ReadCounts = { observedReads: number; repeatedReads: number } & Partial<Record<typeof readDetails[number][number], number>>;

const activityFields = ["toolOpenMs", "foregroundMs", "backgroundMs", "unresolvedMs", "parallelMs",
  "unfinished", "oldestOpenMs", "peakTools", "backgroundCalls", "trackedCalls"] as const;
const groupFields = ["calls", "activeMs", "longestMs", "failed", "unfinished", "backgroundCalls"] as const;
const groupNames = new Set(["browser", "blender", "build", "verification", "shell", "files", "orchestra", "mcp", "other"]);
type ToolGroup = Record<typeof groupFields[number], number> & { name: string };
type ToolActivity = Record<typeof activityFields[number], number> & { groups: ToolGroup[] };

/** Copy only the exact numeric fields. Each record also has one separately validated field (name or groups). */
function numericFields<K extends string>(record: Record<string, unknown>, keys: readonly K[]): Record<K, number> | undefined {
  if (Object.keys(record).length !== keys.length + 1) return;
  const numbers = {} as Record<K, number>;
  for (const key of keys) {
    const n = record[key];
    if (!Object.hasOwn(record, key) || typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return;
    numbers[key] = n;
  }
  return numbers;
}

/** Tool intervals partition the legacy wait. Individual call durations may overlap or include approvals. */
function readToolActivity(value: unknown, turn: Record<string, number>): ToolActivity | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "groups")) return;
  const record = value as Record<string, unknown>;
  const activity = numericFields(record, activityFields), rows = record["groups"];
  if (!activity || !Array.isArray(rows) || rows.length > groupNames.size) return;
  const { toolOpenMs, foregroundMs, backgroundMs, unresolvedMs, parallelMs, trackedCalls,
    peakTools, unfinished, oldestOpenMs, backgroundCalls } = activity;
  if (toolOpenMs !== turn["toolWaitMs"] || trackedCalls !== turn["tools"] ||
      foregroundMs + backgroundMs + unresolvedMs !== toolOpenMs || parallelMs > toolOpenMs ||
      peakTools > trackedCalls || unfinished > peakTools || oldestOpenMs > turn["durationMs"]! ||
      (!unfinished && oldestOpenMs) || (!trackedCalls && toolOpenMs) || (!!trackedCalls !== !!peakTools) ||
      (parallelMs && peakTools < 2) || (backgroundMs && !backgroundCalls)) return;
  const groups: ToolGroup[] = [];
  let calls = 0, open = 0, background = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) || !Object.hasOwn(row, "name")) return;
    const name = row.name;
    if (typeof name !== "string" || !groupNames.has(name) || groups.some(group => group.name === name)) return;
    const group = numericFields(row, groupFields);
    if (!group || !group.calls || group.failed + group.unfinished > group.calls || group.backgroundCalls > group.calls ||
        group.longestMs > turn["durationMs"]! || group.activeMs < group.longestMs ||
        group.activeMs > group.calls * group.longestMs) return;
    calls += group.calls;
    open += group.unfinished;
    background += group.backgroundCalls;
    groups.push({ name, ...group });
  }
  if (calls !== trackedCalls || open !== unfinished || background !== backgroundCalls) return;
  return { ...activity, groups };
}

export type TurnTimingCallback = (timing: {
  toolActivity?: ToolActivity;
  durationMs: number;
  readCounts?: ReadCounts;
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
      if (key === "toolActivity" || readDetailFields.has(key)) continue;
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
    // Inconsistent optional detail never invalidates the original turn or read counters.
    const toolActivity = readToolActivity((value as Record<string, unknown>)["toolActivity"], numbers);
    const { observedReads, repeatedReads } = numbers;
    const readCounts: ReadCounts | undefined = observedReads !== undefined && repeatedReads !== undefined && observedReads >= repeatedReads
      ? { observedReads, repeatedReads } : undefined;
    // File and image measurements can include shell and adapter operations outside
    // the historical read categories. Only status polls are a subset of those reads.
    if (readCounts) {
      const detail = value as Record<string, unknown>;
      for (const [total, repeats] of readDetails) {
        const n = detail[total], r = detail[repeats];
        if (!Object.hasOwn(detail, total) || !Object.hasOwn(detail, repeats) ||
            typeof n !== "number" || typeof r !== "number" || !Number.isSafeInteger(n) || !Number.isSafeInteger(r) ||
            n < r || r < 0 || (total === "observedStatusPolls" && (n > readCounts.observedReads || r > readCounts.repeatedReads))) continue;
        readCounts[total] = n;
        readCounts[repeats] = r;
      }
    }
    delete numbers["observedReads"];
    delete numbers["repeatedReads"];
    delete numbers["durationMs"];
    const status = payload["kind"] === "turn.result" ? (payload["result"] as { status?: unknown } | undefined)?.status : undefined;
    const outcome = status === "completed" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed";
    const reason = payload["kind"] === "turn.failure" ? payload["code"] : undefined;
    const reasonCode = reason === "MODEL_IDLE_TIMEOUT" || reason === "SHELL_TOOL_TIMEOUT" || reason === "COMPACTION_TIMEOUT"
      ? reason : undefined;
    // A diagnostic admits twelve counters. Retain measured latency in preference
    // to the replay cursor when the full set of optional counters is present.
    if (numbers["providerWaitMs"] === undefined && first === undefined) numbers["turnSequence"] = sequence;
    void Promise.resolve(callback({ durationMs, counters: numbers, outcome, ...(toolActivity && { toolActivity }),
      ...(readCounts && { readCounts }), ...(reasonCode ? { reasonCode } : {}) }))
      .catch(() => undefined);
  } catch { /* A malformed or dropped measurement cannot affect delivery. */ }
}

/** Pair the admitted turn and its bounded diagnostic rows with one opaque, locally generated identity. */
export function turnTimingDiagnostics({ toolActivity, readCounts, ...timing }: Parameters<TurnTimingCallback>[0]): OperationalDiagnosticEvent[] {
  const base = { severity: "info", subsystem: "runtime", runtimeTurnId: randomUUID(), outcome: timing.outcome } as const;
  const events: OperationalDiagnosticEvent[] = [{ ...base, code: "ACP_TURN_TIMING", stage: "turnTiming", ...timing }];
  if (readCounts) events.push({ ...base, code: "ACP_READ_COUNTS", stage: "readCounts", counters: readCounts });
  if (toolActivity) {
    const { groups, ...counters } = toolActivity;
    const turn = { ...base, durationMs: timing.durationMs };
    events.push({ ...turn, code: "ACP_TOOL_TIMING", stage: "toolTiming", counters });
    for (const { name, ...counts } of groups)
      events.push({ ...turn, code: "ACP_TOOL_GROUP", stage: name, counters: counts });
  }
  return events;
}
