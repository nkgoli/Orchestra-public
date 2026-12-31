/** Run with node scripts/turn-timing.mjs <log-directory> <project-id> [since-ISO].
 * Durations add up across turns, so parallel agent time can exceed project wall time.
 * Quiet means unobserved, never assumed provider reasoning or wasted time.
 * firstOutputMs starts at the provider turn. assignmentThroughFirstVisibleOutputMs includes Task dispatch and preparation. */
import { pathToFileURL } from "node:url";
import { ToolProfiles } from "../service/src/application/task-execution-projection.ts";
import { browserTimings, distribution, firstVisibleOutputTimings, projectRecords } from "./continuity-metrics.mjs";

const buckets = ["outputMs", "reasoningMs", "toolWaitMs", "permissionWaitMs", "quietMs"];
const valid = n => Number.isSafeInteger(n) && n >= 0;

/** Use the union of the recorded turn windows. Time between turns and before
 * dispatch is part of delivery, but is not execution time. Endpoints are
 * diagnostics receipt times so counts are observational. */
function concurrency(windows) {
  const edges = [];
  let agentMs = 0;
  for (const { end, ms } of windows) {
    agentMs += ms;
    if (ms) edges.push([end - ms, 1], [end, -1]);
  }
  let wallMs = 0, last = 0, active = 0, peakAgents = 0;
  for (const [at, delta] of edges.sort(([a, x], [b, y]) => a - b || x - y)) {
    if (active) wallMs += at - last;
    active += delta;
    peakAgents = Math.max(peakAgents, active);
    last = at;
  }
  return { observedTurns: windows.length, agentMs, wallMs, overlapMs: agentMs - wallMs, peakAgents };
}

/** Actual MCP request durations are independent of the agent's open-call clock.
 * Key creation calls by local correlation ID to recover the specific operation.
 * Never report raw names, arguments, IDs or paths from provider events. */
function requestTimings() {
  const operations = new Map(), requests = [], seen = new Set();
  const creation = new Map([["bundled:3d-creation", "scene"], ["bundled:audio-creation", "audio"], ["bundled:art-creation", "art"]]);
  return {
    observe({ code, diagnosticId, stage, correlationId, instanceId, durationMs, outcome, reasonCode }) {
      const prefix = creation.get(instanceId);
      const key = prefix && typeof correlationId === "string" && correlationId.length > 0 && correlationId.length <= 128
        ? prefix + ":" + correlationId : undefined;
      if (key && (code === "MCP_LIVE_REQUEST_COMPLETED" || code === "MCP_LIVE_REQUEST_FAILED")) {
        if (typeof stage === "string" && stage.startsWith("liveMcp." + prefix + "_") &&
            /^liveMcp\.(?:scene|audio|art)_(?:get|create|update|status|preview|export)$/u.test(stage)) {
          const name = stage.slice(8);
          operations.set(key, operations.has(key) && operations.get(key) !== name ? prefix : name);
        }
        return;
      }
      if (stage !== "tools_call" || !["MCP_REQUEST_FINISHED", "MCP_REQUEST_FAILED"].includes(code) ||
          !valid(durationMs) || (diagnosticId && seen.has(diagnosticId))) return;
      if (diagnosticId) seen.add(diagnosticId);
      const browser = instanceId === "bundled:playwright" ? "playwright" : instanceId === "bundled:chrome-devtools" ? "devtools" : undefined;
      requests.push({ key, name: prefix ?? browser ?? "other", durationMs,
        failed: code === "MCP_REQUEST_FAILED" || outcome === "failed" || reasonCode === "MCP_TOOL_FAILED" });
    },
    summary() {
      if (!requests.length) return {};
      const groups = Map.groupBy(requests, r => operations.get(r.key) ?? r.name);
      const requestTimings = [...groups].map(([name, calls]) => {
        const samples = calls.map(x => x.durationMs);
        return { name, durationMs: distribution(samples), failed: calls.filter(c => c.failed).length,
          cumulativeMs: samples.reduce((sum, ms) => sum + ms, 0), longestMs: samples.reduce((n, ms) => Math.max(n, ms), 0) };
      });
      return { requestTimings: requestTimings.sort((a, b) => b.cumulativeMs - a.cumulativeMs || a.name.localeCompare(b.name)) };
    },
  };
}

/** Closed, aggregate-only output even for untrusted or partially rotated logs. */
export async function turnTimingReport(records) {
  const seen = new Set(), durations = [], firstOutput = [], firstTool = [];
  const totals = Object.fromEntries(buckets.map(key => [key, 0]));
  const profiles = new ToolProfiles(), windows = [];
  let incomplete = false;
  let elapsed = 0, reportingReasoning = 0, awaitingPermission = 0;
  let measuredProviderTurns = 0, providerWaitMs = 0, firstActivityMs = 0, firstActivityTurns = 0;
  const timeouts = { model: 0, tool: 0, compaction: 0 };
  const visibleOutput = firstVisibleOutputTimings(), browser = browserTimings(), requests = requestTimings();
  for await (const record of records) {
    visibleOutput.observe(record);
    browser.observe(record);
    requests.observe(record);
    const { diagnosticId, code, durationMs, counters } = record;
    if (diagnosticId && seen.has(diagnosticId)) continue;
    if (code === "ACP_TOOL_TIMING" || code === "ACP_TOOL_GROUP") {
      if (diagnosticId) seen.add(diagnosticId);
      if (!profiles.detail(record.runtimeTurnId, code, record.stage, durationMs, counters)) incomplete = true;
      continue;
    }
    if (code !== "ACP_TURN_TIMING" || !valid(durationMs) ||
        !buckets.every(key => valid(counters?.[key])) ||
        buckets.reduce((sum, key) => sum + counters[key], 0) !== durationMs) continue;
    if (diagnosticId) seen.add(diagnosticId);
    if (!profiles.turn(record.runtimeTurnId, durationMs, counters.toolWaitMs, counters.tools)) continue;
    const end = typeof record.observedAt === "string" ? Date.parse(record.observedAt) : NaN;
    if (Number.isFinite(end)) windows.push({ end, ms: durationMs });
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
  const startup = { ...visibleOutput.summary(), ...browser.summary(), ...requests.summary() };
  if (durations.length === 0) return { turns: 0, status: "no recorded turn timings", ...startup };
  const { toolActivity, partial } = profiles.summary(durations.length);
  return { turns: durations.length, ...startup, turnsReportingReasoning: reportingReasoning, turnsAwaitingPermission: awaitingPermission,
    durationMs: distribution(durations), firstOutputMs: distribution(firstOutput), firstToolMs: distribution(firstTool),
    totalAgentMs: elapsed, totals,
    ...(windows.length && { concurrency: concurrency(windows) }),
    ...(toolActivity && { toolActivity: { ...toolActivity, partial: partial || incomplete } }),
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
