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

/** Only the requested Task's closed timing vocabulary crosses the HTTP boundary. */
export function taskExecutionProjection(projectId: string, taskId: string, page: DiagnosticQueryOutcome) {
  if (page.status !== "ok") return { projectId, taskId, helpers: [], partial: true };
  const setup: Interval[] = [], execution: Interval[] = [];
  const turns = { count: 0, modelMs: 0, outputMs: 0, reasoningMs: 0, toolWaitMs: 0, permissionWaitMs: 0, quietMs: 0 };
  let providerWaitMs = 0, measuredProviderTurns = 0, firstActivityMs = 0, firstActivityTurns = 0;
  const timeouts = { model: 0, tool: 0, compaction: 0 };
  const helpers = new Map<string, Helper>();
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
      }
      continue;
    }
    if (!Number.isFinite(end) || !duration(ms)) continue;
    if (code === "TASK_WORKSPACE_PREPARATION_STAGE" && (outcome === "succeeded" || outcome === "failed")) {
      setup.push({ start: end - ms, end });
    } else if (code === "ACP_TURN_TIMING") {
      const counters = fields["counters"] as Record<string, unknown> | undefined;
      const values = ["outputMs", "reasoningMs", "toolWaitMs", "permissionWaitMs", "quietMs"].map(key => counters?.[key]);
      if (!values.every(duration) || values.reduce((total, x) => total + x, 0) !== ms) {
        partial = true;
        continue;
      }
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
  return { projectId, taskId, partial, helpers: [...helpers.values()],
    ...(execution.length || setup.length ? { observedMs: covered([...setup, ...execution]) } : {}),
    ...(setup.length ? { preparationMs: covered(setup) } : {}),
    ...(turns.count ? { turns: { ...turns,
      ...(measuredProviderTurns ? { providerWaitMs, measuredProviderTurns } : {}),
      ...(firstActivityTurns ? { firstActivityMs, firstActivityTurns } : {}),
      ...(timeouts.model || timeouts.tool || timeouts.compaction ? { timeouts } : {}) } } : {}) };
}

/** Retained records are read on explicit request only. Never scan a checkout or infer execution from an assignment. */
export async function readTaskExecution(reader: DiagnosticTraceQueryPort, projectId: string, taskId: string,
  history?: DiagnosticTraceQueryPort) {
  const query = { projectId, workItemId: taskId, component: "sidecar", limit: 500,
    recentTaskCodes: ["TASK_HELPER_TURN", "TASK_WORKSPACE_PREPARATION_STAGE", "ACP_TURN_TIMING"] } as const;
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
