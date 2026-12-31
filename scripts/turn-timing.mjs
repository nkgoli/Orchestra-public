/** Run with node scripts/turn-timing.mjs <log-directory> <project-id> [since-ISO].
 * Durations add up across turns, so parallel agent time can exceed project wall time.
 * Quiet means unobserved, never assumed provider reasoning or wasted time.
 * firstOutputMs starts at the provider turn. assignmentThroughFirstVisibleOutputMs includes Task dispatch and preparation. */
import { pathToFileURL } from "node:url";
import { browserTimings, distribution, firstVisibleOutputTimings, projectRecords } from "./continuity-metrics.mjs";

const buckets = ["outputMs", "reasoningMs", "toolWaitMs", "permissionWaitMs", "quietMs"];
const valid = n => Number.isSafeInteger(n) && n >= 0;

/** Closed, aggregate-only output even for untrusted or partially rotated logs. */
export async function turnTimingReport(records) {
  const seen = new Set(), durations = [], firstOutput = [], firstTool = [];
  const totals = Object.fromEntries(buckets.map(key => [key, 0]));
  let elapsed = 0, reportingReasoning = 0, awaitingPermission = 0;
  let measuredProviderTurns = 0, providerWaitMs = 0, firstActivityMs = 0, firstActivityTurns = 0;
  const timeouts = { model: 0, tool: 0, compaction: 0 };
  const visibleOutput = firstVisibleOutputTimings(), browser = browserTimings();
  for await (const record of records) {
    visibleOutput.observe(record);
    browser.observe(record);
    const { diagnosticId, code, durationMs, counters } = record;
    if (code !== "ACP_TURN_TIMING" || seen.has(diagnosticId) || !valid(durationMs) ||
        !buckets.every(key => valid(counters?.[key])) ||
        buckets.reduce((sum, key) => sum + counters[key], 0) !== durationMs) continue;
    if (diagnosticId) seen.add(diagnosticId);
    for (const key of buckets) totals[key] += counters[key];
    if (counters.firstActivityMs === undefined && valid(counters.providerWaitMs) && counters.providerWaitMs <= counters.quietMs) {
      providerWaitMs += counters.providerWaitMs;
      measuredProviderTurns++;
    } else if (counters.providerWaitMs === undefined && valid(counters.firstActivityMs) &&
        counters.firstActivityMs <= counters.quietMs) {
      firstActivityMs += counters.firstActivityMs;
      firstActivityTurns++;
    }
    if (record.outcome === "failed") {
      if (record.reasonCode === "MODEL_IDLE_TIMEOUT") timeouts.model++;
      if (record.reasonCode === "SHELL_TOOL_TIMEOUT") timeouts.tool++;
      if (record.reasonCode === "COMPACTION_TIMEOUT") timeouts.compaction++;
    }
    durations.push(durationMs);
    elapsed += durationMs;
    if (valid(counters.firstOutputMs) && counters.firstOutputMs <= durationMs) firstOutput.push(counters.firstOutputMs);
    if (valid(counters.firstToolMs) && counters.firstToolMs <= durationMs) firstTool.push(counters.firstToolMs);
    if (valid(counters.reasoningEvents) && counters.reasoningEvents > 0) reportingReasoning++;
    if (valid(counters.permissions) && counters.permissions > 0) awaitingPermission++;
  }
  const startup = { ...visibleOutput.summary(), ...browser.summary() };
  if (durations.length === 0) return { turns: 0, status: "no recorded turn timings", ...startup };
  return { turns: durations.length, ...startup, turnsReportingReasoning: reportingReasoning, turnsAwaitingPermission: awaitingPermission,
    durationMs: distribution(durations), firstOutputMs: distribution(firstOutput), firstToolMs: distribution(firstTool),
    totalAgentMs: elapsed, totals,
    // Preserve the five original buckets for historical comparisons. Never
    // add provider time to them again or infer a timeout from a silent gap.
    bottlenecks: { measuredProviderTurns, ...(measuredProviderTurns ? { providerWaitMs } : {}),
      ...(firstActivityTurns ? { firstActivityMs, firstActivityTurns } : {}),
      unclassifiedMs: totals.quietMs - providerWaitMs - firstActivityMs, timeouts },
    sharePercent: elapsed === 0 ? null : Object.fromEntries(buckets.map(key => [key, Number((100 * totals[key] / elapsed).toFixed(2))])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , directory, projectId, from] = process.argv;
  const since = from === undefined ? 0 : Date.parse(from);
  if (!directory || !projectId || !Number.isFinite(since)) {
    console.error("Usage: node scripts/turn-timing.mjs <log-directory> <project-id> [since-ISO]");
    process.exitCode = 2;
  } else {
    console.log(JSON.stringify(await turnTimingReport(projectRecords(directory, projectId, since)), null, 2));
  }
}
