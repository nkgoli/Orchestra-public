/** Project non-overlapping measured intervals and bounded Task bottleneck evidence on demand. */
import type { DiagnosticQueryOutcome, DiagnosticTraceQueryPort } from "../ports/index.js";

type Interval = { start: number; end: number };
// The transport checks the assembled result against the versioned response type.
type Helper = {
  profileId: string;
  mode: "analyze" | "implement" | "investigate";
  outcome: "started" | "succeeded" | "failed" | "cancelled";
  durationMs?: number;
};
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value);
const duration = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER / 1000;

/** Elapsed time covered by the observations. Concurrent work and nested preparation steps count once. */
function covered(intervals: Interval[]): number {
  let through = -Infinity, total = 0;
  for (const { start, end } of intervals.sort((a, b) => a.start - b.start)) {
    total += Math.max(0, end - Math.max(through, start));
    through = Math.max(through, end);
  }
  return total;
}

const activityFields = ["toolOpenMs", "foregroundMs", "backgroundMs", "unresolvedMs", "parallelMs",
  "unfinished", "oldestOpenMs", "peakTools", "backgroundCalls", "trackedCalls"] as const;
const groupFields = ["calls", "activeMs", "longestMs", "failed", "unfinished", "backgroundCalls"] as const;
const groupNames = ["browser", "blender", "build", "verification", "shell", "files", "orchestra", "mcp", "other"] as const;
type GroupName = typeof groupNames[number];
type Group = Record<typeof groupFields[number], number>;
type Activity = Record<typeof activityFields[number], number>;
type Profile = {
  turn?: { ms: number; wait: number; calls: unknown };
  activity?: { ms: number; value: Activity };
  groups: Map<GroupName, { ms: number; value: Group }>;
};

/** Select only bounded numeric fields. Diagnostic extensions never reach a response by spreading raw counters. */
function counters<K extends string>(source: unknown, keys: readonly K[]): Record<K, number> | undefined {
  if (!source || typeof source !== "object" || Array.isArray(source)) return;
  const result = {} as Record<K, number>;
  for (const key of keys) {
    const value = (source as Record<string, unknown>)[key];
    if (!duration(value)) return;
    result[key] = value;
  }
  return result;
}

/** Store out-of-order numeric observations under the exact turn, never by coincident time or attempt. */
function addDetail(profile: Profile, code: string, stage: unknown, ms: number, values: unknown): boolean {
  if (code === "ACP_TOOL_TIMING") {
    const row = counters(values, activityFields);
    if (stage !== "toolTiming" || profile.activity || !row ||
      row.foregroundMs + row.backgroundMs + row.unresolvedMs !== row.toolOpenMs ||
      row.parallelMs > row.toolOpenMs || (row.parallelMs && row.peakTools < 2) ||
      row.peakTools > row.trackedCalls || !!row.peakTools !== !!row.trackedCalls ||
      row.unfinished > row.peakTools || row.oldestOpenMs > ms || (!row.unfinished && row.oldestOpenMs) ||
      (!row.trackedCalls && row.toolOpenMs) || (row.backgroundMs && !row.backgroundCalls) ||
      row.backgroundCalls > row.trackedCalls) return false;
    profile.activity = { ms, value: row };
  } else {
    const name = groupNames.find(key => key === stage);
    const row = counters(values, groupFields);
    if (!name || profile.groups.has(name) || !row || !row.calls || row.failed + row.unfinished > row.calls ||
      row.backgroundCalls > row.calls || row.longestMs > ms || row.longestMs > row.activeMs ||
      row.activeMs > row.calls * row.longestMs) return false;
    profile.groups.set(name, { ms, value: row });
  }
  return true;
}

/** A missing detail row never erases a valid legacy turn. Preserve partial group
 * coverage, but suppress groups that contradict their own turn's totals. */
function summarizeProfiles(profiles: ReadonlyMap<string, Profile>, turnCount: number) {
  const totals = { profiledTurns: 0, toolOpenMs: 0, foregroundMs: 0, backgroundMs: 0, unresolvedMs: 0,
    parallelMs: 0, unfinished: 0, oldestOpenMs: 0, peakTools: 0, backgroundCalls: 0, trackedCalls: 0 };
  const groups = new Map<GroupName, Group>();
  let partial = false;
  for (const { turn, activity, groups: rows } of profiles.values()) {
    if (!activity && !rows.size) continue;
    if (!activity || !turn || activity.ms !== turn.ms || activity.value.toolOpenMs !== turn.wait ||
        (turn.calls !== undefined && turn.calls !== activity.value.trackedCalls)) {
      partial = true;
      continue;
    }
    const value = activity.value;
    totals.profiledTurns++;
    for (const key of activityFields) {
      if (key === "peakTools" || key === "oldestOpenMs") totals[key] = Math.max(totals[key], value[key]);
      else totals[key] += value[key];
    }
    const matched = [...rows].filter(([, row]) => row.ms === turn.ms);
    const sum = (key: keyof Group) => matched.reduce((n, [, row]) => n + row.value[key], 0);
    const calls = sum("calls"), unfinished = sum("unfinished"), background = sum("backgroundCalls");
    if (matched.length !== rows.size || calls !== value.trackedCalls ||
        unfinished !== value.unfinished || background !== value.backgroundCalls) partial = true;
    const missing = value.trackedCalls - calls;
    if (missing < 0 || unfinished > value.unfinished || background > value.backgroundCalls ||
        value.unfinished - unfinished > missing || value.backgroundCalls - background > missing) continue;
    for (const [name, row] of matched) {
      const group = groups.get(name) ?? { calls: 0, activeMs: 0, longestMs: 0, failed: 0, unfinished: 0, backgroundCalls: 0 };
      for (const key of groupFields) {
        if (key === "longestMs") group[key] = Math.max(group[key], row.value[key]);
        else group[key] += row.value[key];
      }
      groups.set(name, group);
    }
  }
  const toolActivity = totals.profiledTurns ? { ...totals,
    groups: [...groups].map(([name, row]) => ({ name, ...row })).sort((a, b) => b.activeMs - a.activeMs || a.name.localeCompare(b.name)),
  } : undefined;
  return { toolActivity, partial: partial || (!!toolActivity && totals.profiledTurns !== turnCount) };
}

/** Join out-of-order terminal records in both the Task view and offline benchmarks.
 * A runtime turn ID is independent of a Task, attempt, run or provider session. */
export class ToolProfiles {
  private readonly profiles = new Map<string, Profile>();

  private get(id: unknown): Profile | undefined {
    if (!identifier(id)) return;
    const profile = this.profiles.get(id) ?? { groups: new Map() };
    this.profiles.set(id, profile);
    return profile;
  }

  detail(id: unknown, code: string, stage: unknown, ms: unknown, values: unknown): boolean {
    const profile = this.get(id);
    return !!profile && duration(ms) && (code === "ACP_TOOL_TIMING" || code === "ACP_TOOL_GROUP") &&
      addDetail(profile, code, stage, ms, values);
  }

  /** Accept legacy turns with no identity. Reject duplicate observations of the same modern turn. */
  turn(id: unknown, ms: number, wait: number, calls: unknown): boolean {
    const profile = this.get(id);
    if (!profile) return true;
    if (profile.turn) return false;
    profile.turn = { ms, wait, calls };
    return true;
  }

  summary(count: number) {
    return summarizeProfiles(this.profiles, count);
  }
}

/** Only the requested Task's closed timing vocabulary crosses the HTTP boundary. */
export function taskExecutionProjection(projectId: string, taskId: string, page: DiagnosticQueryOutcome) {
  if (page.status !== "ok") return { projectId, taskId, helpers: [], partial: true };
  const setup: Interval[] = [], execution: Interval[] = [];
  const turns = { count: 0, modelMs: 0, outputMs: 0, reasoningMs: 0, toolWaitMs: 0, permissionWaitMs: 0, quietMs: 0 };
  let providerWaitMs = 0, measuredProviderTurns = 0, firstActivityMs = 0, firstActivityTurns = 0;
  const timeouts = { model: 0, tool: 0, compaction: 0 };
  const helpers = new Map<string, Helper>();
  const profiles = new ToolProfiles();
  const seen = new Set<string>();
  let partial = page.truncatedScan || !!page.nextCursor || !!page.omittedUnsafeRecords;
  for (const { fields, code, observedAt, diagnosticId } of page.records) {
    if (fields["projectId"] !== projectId || fields["workItemId"] !== taskId) continue;
    if (diagnosticId && seen.has(diagnosticId)) continue;
    if (diagnosticId) seen.add(diagnosticId);
    const end = Date.parse(observedAt), ms = fields["durationMs"], outcome = fields["outcome"];
    if (code === "TASK_HELPER_TURN") {
      const key = fields["runId"], profileId = fields["operationId"], mode = fields["stage"];
      if (!identifier(profileId) || !identifier(key) || (mode !== "analyze" && mode !== "implement" && mode !== "investigate")) continue;
      if (helpers.has(key) && helpers.get(key)?.outcome !== "started") continue;
      if (outcome === "started") {
        helpers.set(key, { profileId, mode, outcome });
      } else if (outcome === "succeeded" || outcome === "failed" || outcome === "cancelled") {
        helpers.set(key, { profileId, mode, outcome, ...(duration(ms) ? { durationMs: ms } : {}) });
        if (duration(ms) && Number.isFinite(end)) execution.push({ start: end - ms, end });
        else partial = true;
      }
      continue;
    }
    const turnId = fields["runtimeTurnId"];
    const detail = code === "ACP_TOOL_TIMING" || code === "ACP_TOOL_GROUP";
    if (!Number.isFinite(end) || !duration(ms)) {
      if (detail || code === "ACP_TURN_TIMING") partial = true;
      continue;
    }
    if (detail) {
      if (!profiles.detail(turnId, code, fields["stage"], ms, fields["counters"])) partial = true;
      continue;
    }
    if (code === "TASK_WORKSPACE_PREPARATION_STAGE" && (outcome === "succeeded" || outcome === "failed")) {
      setup.push({ start: end - ms, end });
    } else if (code === "ACP_TURN_TIMING") {
      const counters = fields["counters"] as Record<string, unknown> | undefined;
      const values = ["outputMs", "reasoningMs", "toolWaitMs", "permissionWaitMs", "quietMs"].map(key => counters?.[key]);
      if (!values.every(duration) || values.reduce((total, x) => total + x, 0) !== ms) {
        partial = true;
        continue;
      }
      if (!profiles.turn(turnId, ms, values[2]!, counters?.["tools"])) { partial = true; continue; }
      execution.push({ start: end - ms, end });
      turns.count++;
      turns.modelMs += values[0]! + values[1]!;
      turns.outputMs += values[0]!;
      turns.reasoningMs += values[1]!;
      const provider = counters?.["providerWaitMs"];
      const first = counters?.["firstActivityMs"];
      // Retain zero observations and their coverage. An older CLI without
      // these observations contributes only to the unsplit quiet interval.
      if (provider !== undefined && first !== undefined) partial = true;
      else if (provider !== undefined) {
        if (duration(provider) && provider <= values[4]!) {
          measuredProviderTurns++;
          providerWaitMs += provider;
        } else partial = true;
      } else if (first !== undefined) {
        if (duration(first) && first <= values[4]!) {
          firstActivityTurns++;
          firstActivityMs += first;
        } else partial = true;
      }
      if (outcome === "failed") {
        if (fields["reasonCode"] === "MODEL_IDLE_TIMEOUT") timeouts.model++;
        if (fields["reasonCode"] === "SHELL_TOOL_TIMEOUT") timeouts.tool++;
        if (fields["reasonCode"] === "COMPACTION_TIMEOUT") timeouts.compaction++;
      }
      turns.toolWaitMs += values[2]!;
      turns.permissionWaitMs += values[3]!;
      turns.quietMs += values[4]!;
    }
  }
  // Helpers run under a separate Task identity. Their terminal run receipts
  // contribute once here, while nested workspace preparation is wall time only.
  const agentMs = execution.reduce((sum, interval) => sum + (interval.end - interval.start), 0);
  const { toolActivity, partial: partialProfile } = profiles.summary(turns.count);
  return { projectId, taskId, partial: partial || partialProfile, helpers: [...helpers.values()],
    ...(execution.length ? { agentMs, overlapMs: agentMs - covered(execution) } : {}),
    ...(execution.length || setup.length ? { observedMs: covered([...setup, ...execution]) } : {}),
    ...(setup.length ? { preparationMs: covered(setup) } : {}),
    ...(turns.count ? { turns: { ...turns, ...(toolActivity && { toolActivity }),
      ...(measuredProviderTurns ? { providerWaitMs, measuredProviderTurns } : {}),
      ...(firstActivityTurns ? { firstActivityMs, firstActivityTurns } : {}),
      ...(timeouts.model || timeouts.tool || timeouts.compaction ? { timeouts } : {}) } } : {}) };
}

/** Retained records are read on explicit request only. Never scan a checkout or infer execution from an assignment. */
export async function readTaskExecution(reader: DiagnosticTraceQueryPort, projectId: string, taskId: string,
  history?: DiagnosticTraceQueryPort) {
  const query = { projectId, workItemId: taskId, component: "sidecar", limit: 500,
    recentTaskCodes: ["TASK_HELPER_TURN", "TASK_WORKSPACE_PREPARATION_STAGE", "ACP_TURN_TIMING", "ACP_TOOL_TIMING", "ACP_TOOL_GROUP"] } as const;
  if (!history) return taskExecutionProjection(projectId, taskId, await reader.query(query));
  // A timing summary carries the same diagnostic ID as its original. Merge newest-first
  // under the existing page limit; a missing store cannot hide the other source.
  const read = async (source: DiagnosticTraceQueryPort) => {
    try { return await source.query(query); } catch { return undefined; }
  };
  const pages = await Promise.all([read(reader), read(history)]);
  const seen = new Set<string>();
  let partial = false;
  const records = pages.flatMap(page => {
    if (page?.status !== "ok") { partial = true; return []; }
    if (page.truncatedScan || page.nextCursor || page.omittedUnsafeRecords) partial = true;
    return page.records.filter(record => {
      if (record.fields["projectId"] !== projectId || record.fields["workItemId"] !== taskId) return false;
      if (!record.diagnosticId) return true;
      if (seen.has(record.diagnosticId)) return false;
      seen.add(record.diagnosticId);
      return true;
    });
  }).sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  return taskExecutionProjection(projectId, taskId, { status: "ok", records: records.slice(-query.limit),
    scanned: records.length, truncatedScan: partial || records.length > query.limit });
}
