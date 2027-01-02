#!/usr/bin/env node
/** Compare saved One shot grades offline. Repeat --baseline and --candidate for separate files,
 * or supply JSON arrays. Never execute a fixture, consult a provider or print paths and raw reports. */
import { lstat, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { distribution } from "./continuity-metrics.mjs";
import { summarizeRepairRuns } from "./harness-repairs.mjs";
import { gradeInteractions } from "./harness-features.mjs";

// This gate uses repeatability thresholds. Require independent runs, a
// meaningful rate drop or a sustained slowdown above measurement noise. The harness polls
// project milestones every six seconds, whereas permission and tool times use host clocks.
const policy = Object.freeze({
  minimumRuns: 3, dropPercentagePoints: 10, slowdownPercent: 20, waitFloorMs: 1_000, milestoneFloorMs: 12_000,
});
const slug = value => typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/u.test(value);
const duration = value => value === undefined || (Number.isSafeInteger(value) && value >= 0);
const delivered = row => row.outcome === "delivery-verified";

function validate(row, seen) {
  if (!slug(row?.project) || !slug(row.provider) || typeof row.projectApproval !== "boolean" ||
      typeof row.scenarioDigest !== "string" || !/^[a-f0-9]{64}$/u.test(row.scenarioDigest) ||
      typeof row.runId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(row.runId) ||
      !["delivery-verified", "incomplete"].includes(row.outcome) || row.messages !== 1 ||
      ![row.elapsedMs, row.permissionMs, row.firstTaskMs, row.timing?.toolWaitMs].every(duration) ||
      (row.efficiency?.start?.toSlotMs != null && !duration(row.efficiency.start.toSlotMs)) ||
      (row.efficiency?.start?.toImplementationMs != null && !duration(row.efficiency.start.toImplementationMs)) ||
      ![row.efficiency?.usage?.totalTokens, row.efficiency?.reads?.observed, row.efficiency?.reads?.repeated].every(duration) ||
      (row.efficiency?.reads && !(row.efficiency.reads.repeated <= row.efficiency.reads.observed)) ||
      (row.featureResults !== undefined && !Array.isArray(row.featureResults))) throw new Error("INVALID_GRADE");
  for (const kind of ["files", "statusPolls", "imageViews"]) {
    const read = row.efficiency?.reads?.[kind];
    if (read != null && (!Number.isSafeInteger(read.observed) || !Number.isSafeInteger(read.repeated) ||
        read.repeated < 0 || read.observed < read.repeated)) throw new Error("INVALID_GRADE");
  }
  if (seen.has(row.runId)) throw new Error("DUPLICATE_RUN");
  seen.add(row.runId);
  const features = new Map();
  for (const feature of row.featureResults ?? []) {
    if (!slug(feature?.id) || features.has(feature.id) ||
        !["passed", "failed", "unsupported", "inconclusive"].includes(feature.status)) throw new Error("INVALID_FEATURE");
    features.set(feature.id, feature.status);
  }
  return features;
}

function count(rows, result) {
  const totals = { passed: 0, failed: 0, unsupported: 0, missing: 0, inconclusive: 0 };
  for (const { row, features } of rows) totals[result(row, features) ?? "missing"]++;
  const complete = rows.length > 0 && totals.passed + totals.failed === rows.length;
  return { ...totals, runs: rows.length, passRate: complete ? totals.passed / rows.length : null };
}

function compareRate(group, result) {
  const baseline = count(group.baseline, result), candidate = count(group.candidate, result);
  let status = "inconclusive";
  if (Math.min(baseline.runs, candidate.runs) >= policy.minimumRuns) {
    // Unknowns never become passes or failures. Flag a drop only if it survives every
    // possible resolution of the missing observations, including the best case for the new build.
    const guaranteedDrop = baseline.passed * candidate.runs - (candidate.runs - candidate.failed) * baseline.runs;
    if (100 * guaranteedDrop >= policy.dropPercentagePoints * baseline.runs * candidate.runs) status = "regression";
    else if (baseline.passRate !== null && candidate.passRate !== null) status = "stable";
  }
  return { status, baseline, candidate };
}

function compareTime(group, read, floorMs) {
  // An aborted project must not look like a faster delivery. Keep incomplete runs in
  // the delivery rate, and compare like-for-like timings only on verified deliveries.
  const summary = rows => {
    const samples = rows.filter(({ row }) => delivered(row)).map(({ row }) => read(row));
    return { ...distribution(samples), eligible: samples.length };
  };
  const baseline = summary(group.baseline), candidate = summary(group.candidate);
  if ([baseline, candidate].some(t => t.count < policy.minimumRuns || t.count !== t.eligible)) {
    return { status: "inconclusive", baseline, candidate };
  }
  const deltaMs = candidate.median - baseline.median;
  const slower = deltaMs >= floorMs && deltaMs * 100 >= policy.slowdownPercent * baseline.median;
  return { status: slower ? "regression" : "stable", baseline, candidate, deltaMs };
}

function verdict(results) {
  if (results.some(row => row.status === "regression")) return "regression";
  return !results.length || results.some(row => row.status === "inconclusive") ? "inconclusive" : "stable";
}

// Do not count an unverified or incomplete project as a saving. Use medians for
// complete runs only and preserve missing instrumentation, including old grades.
function compareEfficiency(group, read) {
  const sample = rows => {
    const completed = rows.filter(({ row }) => delivered(row));
    const measured = completed.map(({ row }) => read(row)).filter(n => Number.isSafeInteger(n) && n >= 0);
    return { ...distribution(measured), eligible: completed.length };
  };
  const baseline = sample(group.baseline), candidate = sample(group.candidate);
  const comparable = [baseline, candidate].every(s => s.count === s.eligible && s.count >= policy.minimumRuns);
  return { baseline, candidate, savingsPercent: comparable && baseline.median > 0
    ? 100 * (baseline.median - candidate.median) / baseline.median : null };
}

// Older runs only recorded saves before the first Task. Use that milestone
// for implementation only when both starts coincided.
function compareDesign(group) {
  const milestone = (row, field) => {
    const start = row.efficiency?.start;
    const manager = row.efficiency?.manager;
    const slot = start?.toSlotMs, build = start?.toImplementationMs;
    const last = start?.lastDesignBeforeImplementationMs === undefined && slot === build
      ? start?.lastDesignMs : start?.lastDesignBeforeImplementationMs;
    if (!Number.isSafeInteger(slot) || slot < 0 || !Number.isSafeInteger(build) || build < slot ||
        !Number.isSafeInteger(last) || last < 0 || last > build) return;
    if (field === "lastSaveMs") return last;
    if (field === "afterDesignMs") return build - last;
    // Count only the portion of the design interval after both initial receipts.
    // This is elapsed time, including any parallel activity and model latency.
    const plan = manager?.planMs, map = manager?.mapMs;
    if ([plan, map].every(n => Number.isSafeInteger(n) && n >= 0 && n <= build))
      return Math.max(0, last - Math.max(plan, map));
  };
  return Object.fromEntries(["lastSaveMs", "afterPlanAndMapMs", "afterDesignMs"].map(field =>
    [field, compareEfficiency(group, row => milestone(row, field))]));
}

// Compare the exact transport separately from the agent's open-call clock.
// Each independent delivery contributes one sample, including its own tail
// latency. Never pool per-run percentiles into a claim about individual calls.
function compareBrowser(group, name) {
  const observations = new Map();
  for (const { row } of [...group.baseline, ...group.candidate]) {
    if (!Array.isArray(row.requestTimings)) continue;
    const matches = row.requestTimings.filter(t => t?.name === name);
    if (!matches.length) continue;
    const { durationMs, cumulativeMs, longestMs, failed } = matches[0];
    const { count: calls, median: medianMs, p95: p95Ms } = durationMs ?? {};
    if (matches.length !== 1 || ![calls, medianMs, p95Ms, cumulativeMs, longestMs, failed]
      .every(n => Number.isSafeInteger(n) && n >= 0) || !calls || failed > calls ||
      medianMs > p95Ms || p95Ms > longestMs || longestMs > cumulativeMs || cumulativeMs > longestMs * calls)
      throw new Error("INVALID_GRADE");
    observations.set(row, { calls, cumulativeMs, medianMs, p95Ms, longestMs, failed });
  }
  return Object.fromEntries(["calls", "cumulativeMs", "medianMs", "p95Ms", "longestMs", "failed"].map(field =>
    [field, compareEfficiency(group, row => observations.get(row)?.[field])]));
}

// Only time fully reconciled turns. Older grades and partially profiled runs are never zero waits.
export function toolTime(row, key) {
  const detail = row.toolActivity;
  if (detail?.partial !== false || !Number.isSafeInteger(row.turns) || detail.profiledTurns !== row.turns ||
      detail.toolOpenMs !== row.timing?.toolWaitMs ||
      ![detail.foregroundMs, detail.backgroundMs, detail.unresolvedMs].every(n => n !== undefined && duration(n)) ||
      detail.foregroundMs + detail.backgroundMs + detail.unresolvedMs !== detail.toolOpenMs) return;
  return detail[key];
}

/** Score the improvement tracker independently of the regression gate. A fast subset must
 * never satisfy a target for the full series. Keep raw timings available on partial runs. */
function improvementTargets(metrics, features, efficiency) {
  const { baseline, candidate } = metrics.completion;
  const matched = baseline.runs === candidate.runs && baseline.runs >= policy.minimumRuns &&
    features.length > 0 && [metrics.completion, ...features].every(pair =>
      pair.baseline.passRate === 1 && pair.candidate.passRate === 1);
  const result = (pair, qualifies) => {
    if (!matched || pair.baseline.count !== baseline.runs || pair.candidate.count !== candidate.runs) return "inconclusive";
    return qualifies(pair.baseline.median, pair.candidate.median);
  };
  const reduction = (pair, minimum) => result(pair, (before, after) =>
    before === 0 ? "inconclusive" : after * 100 <= before * (100 - minimum) ? "met" : "open");
  return {
    firstSlotUnder15s: result(efficiency.firstSlotMs, (_, after) => after < 15_000 ? "met" : "open"),
    delivery25Percent: reduction(metrics.elapsedMs, 25),
    repeatedFileReads50Percent: reduction(efficiency.repeatedFileReads, 50),
    tokens30Percent: reduction(efficiency.totalTokens, 30),
  };
}

function compareGroup(group) {
  const metrics = {
    completion: compareRate(group, row => delivered(row) ? "passed" : "failed"),
    permissionMs: compareTime(group, row => row.permissionMs, policy.waitFloorMs),
    toolWaitMs: compareTime(group, row => row.timing?.toolWaitMs, policy.waitFloorMs),
    firstTaskMs: compareTime(group, row => row.firstTaskMs, policy.milestoneFloorMs),
    elapsedMs: compareTime(group, row => row.elapsedMs, policy.milestoneFloorMs),
  };
  // Preserve legacy comparisons where neither build recorded a breakdown. Once present,
  // any missing samples keep that dimension inconclusive, even when all other checks pass.
  const reports = [...group.baseline, ...group.candidate];
  if (reports.some(({ row }) => row.toolActivity !== undefined)) {
    for (const key of ["foregroundMs", "backgroundMs", "unresolvedMs"]) {
      metrics[key] = compareTime(group, row => toolTime(row, key), policy.waitFloorMs);
    }
  }
  if (reports.some(({ row }) => row.efficiency?.start?.toImplementationMs !== undefined)) {
    metrics.implementationMs = compareTime(group, row => row.efficiency?.start?.toImplementationMs ?? undefined, policy.milestoneFloorMs);
  }
  // Include expected features absent from both sides so incomplete coverage cannot turn green.
  const ids = new Set(gradeInteractions(group.identity.project, []).featureResults.map(feature => feature.id));
  for (const row of [...group.baseline, ...group.candidate]) for (const id of row.features.keys()) ids.add(id);
  const features = [...ids].sort().map(id => ({ id, ...compareRate(group, (_, results) => results.get(id)) }));
  const interactions = verdict(features);
  const repairs = { baseline: summarizeRepairRuns(group.baseline.map(entry => entry.row.repairs)),
    candidate: summarizeRepairRuns(group.candidate.map(entry => entry.row.repairs)) };
  // Skip a category when its tools were absent. A zero count of file operations
  // gives no evidence about how often files were reread.
  const repeats = kind => compareEfficiency(group, row => {
    const reads = row.efficiency?.reads?.[kind];
    return reads?.observed > 0 ? reads.repeated : undefined;
  });
  const efficiency = {
    firstSlotMs: compareEfficiency(group, row => row.efficiency?.start?.toSlotMs),
    design: compareDesign(group),
    playwright: compareBrowser(group, "playwright"),
    devtools: compareBrowser(group, "devtools"),
    repeatedFileReads: repeats("files"),
    repeatedStatusPolls: repeats("statusPolls"),
    repeatedImagePaths: repeats("imageViews"),
    totalTokens: compareEfficiency(group, row => row.efficiency?.usage?.totalTokens),
    // Keep cache traffic visible. Provider-reported totals alone cannot distinguish a
    // larger retained context from more generated output or more requests.
    usage: Object.fromEntries(["requestCount", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"]
      .map(field => [field, compareEfficiency(group, row => row.efficiency?.usage?.[field])])),
    repeatedReads: compareEfficiency(group, row => row.efficiency?.reads?.observed > 0 ? row.efficiency.reads.repeated : undefined),
    executionMs: compareEfficiency(group, row => row.elapsedMs - row.permissionMs),
    foregroundMs: compareEfficiency(group, row => toolTime(row, "foregroundMs")),
  };
  const checks = [...Object.values(metrics), { status: interactions }];
  // A cohort with no repair opportunities has no rate to regress. Never let
  // missing observations inflate a measured recovery rate.
  if (repairs.baseline.attempts && repairs.candidate.attempts) {
    const complete = [repairs.baseline, repairs.candidate].every(summary => !summary.unobservedRuns && !summary.unknown &&
      summary.attempts >= policy.minimumRuns && summary.observedRuns >= policy.minimumRuns);
    repairs.status = !complete ? "inconclusive"
      : 100 * (repairs.baseline.corrected * repairs.candidate.attempts - repairs.candidate.corrected * repairs.baseline.attempts)
        >= policy.dropPercentagePoints * repairs.baseline.attempts * repairs.candidate.attempts ? "regression" : "stable";
    checks.push(repairs);
  }
  return { ...group.identity, status: verdict(checks), metrics, interactions, features, repairs, efficiency,
    targets: improvementTargets(metrics, features, efficiency) };
}

/** Compare independent grade arrays by exact benchmark configuration. Missing cohorts, timings
 * or feature coverage remain inconclusive. Reject invalid grades and reused run IDs on either side. */
export function compareHarnessRuns(baseline, candidate) {
  const groups = new Map(), seen = new Set();
  for (const [side, reports] of Object.entries({ baseline, candidate })) {
    if (!Array.isArray(reports)) throw new Error("INVALID_GRADE_LIST");
    for (const row of reports) {
      const features = validate(row, seen);
      const { project, provider, scenarioDigest, projectApproval } = row;
      const identity = { project, provider, scenarioDigest, projectApproval };
      const key = JSON.stringify(identity);
      if (!groups.has(key)) groups.set(key, { identity, baseline: [], candidate: [] });
      groups.get(key)[side].push({ row, features });
    }
  }
  const comparisons = [...groups.keys()].sort().map(key => compareGroup(groups.get(key)));
  return { status: verdict(comparisons), policy, comparisons };
}

async function readGrades(paths) {
  if (!paths?.length) throw new Error("MISSING_REPORTS");
  const rows = [];
  for (const path of paths) {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error("INVALID_REPORT_FILE");
    const value = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/u, ""));
    if (Array.isArray(value) && !value.length) throw new Error("EMPTY_REPORT");
    for (const row of Array.isArray(value) ? value : [value]) rows.push(row);
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const files = { type: "string", multiple: true };
    const { values } = parseArgs({ options: { baseline: files, candidate: files, "from-env": { type: "boolean" } } });
    if (values["from-env"]) {
      if (values.baseline || values.candidate || !process.env.ORCHESTRA_HARNESS_BASELINE || !process.env.ORCHESTRA_HARNESS_CANDIDATE)
        throw new Error("MISSING_REPORTS");
      values.baseline = [process.env.ORCHESTRA_HARNESS_BASELINE];
      values.candidate = [process.env.ORCHESTRA_HARNESS_CANDIDATE];
    }
    const result = compareHarnessRuns(await readGrades(values.baseline), await readGrades(values.candidate));
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    process.exitCode = { stable: 0, regression: 1, inconclusive: 2 }[result.status];
  } catch (error) {
    // Node's filesystem and JSON diagnostics may contain private paths or file contents.
    const known = ["INVALID_GRADE", "INVALID_FEATURE", "DUPLICATE_RUN", "INVALID_REPORT_FILE", "EMPTY_REPORT"];
    const reason = known.includes(error.message) ? error.message : "EXPECTED_BASELINE_AND_CANDIDATE_JSON";
    process.stderr.write(JSON.stringify({ status: "invalid", reason }) + "\n");
    process.exitCode = 2;
  }
}
