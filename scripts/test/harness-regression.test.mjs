/** Offline One shot regression gate. Use fixed baseline grades and independent synthetic Task
 * receipts, permission events and browser observations. No installation, account or browser. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { evaluateHarnessRun, harnessBudget } from "../harness-evaluation.mjs";
import { compareHarnessRuns } from "../harness-regression.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const ids = ["quiz-feedback", "quiz-score", "quiz-retry"];
const identity = n => ({
  project: "quiz", provider: "offline", scenarioDigest: sha("three-question-quiz-v1"), projectApproval: true,
  runId: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"),
});
const baseline = [1, 2, 3].map(n => ({
  ...identity(n), messages: 1, outcome: "delivery-verified", elapsedMs: 120_000, firstTaskMs: 18_000,
  permissionMs: 500, timing: { toolWaitMs: 10_000 }, featureResults: ids.map(id => ({ id, status: "passed" })),
}));

// The reference grades above never come from the production code under test. Change the
// candidate evidence itself to ensure the grader notices corrupt bytes and incorrect scores.
async function grade(n, { corrupt = false, wrongScore = false, delay = 0, project = "quiz" } = {}) {
  const html = Buffer.from("<main>Quiz " + n + "</main>");
  const file = { path: "output/index.html", referenceId: "file:" + n, digest: "sha256:" + sha(html) };
  const check = { name: "visual-interaction", outcome: "passed", required: true, files: [file.path],
    referenceId: "playtest:v1:" + sha("browser-" + n) };
  const id = "task:" + n;
  const receipt = {
    id, policy: "projectOutput", checkRefs: [check.referenceId], evidenceRefs: [file.referenceId], files: ["index.html"],
    report: { taskId: id, attemptId: "attempt:" + n, checks: [check], files: [file] },
    source: { workItemId: id, submissionId: "submission:" + n, outputRevision: sha("seal-" + n) },
  };
  const elapsedMs = 120_000 + delay;
  const { permissionMs } = harnessBudget([
    { requestId: id, code: "ACP_TOOL_PERMISSION_WAITING", observedAt: new Date(20_000).toISOString() },
    { requestId: id, code: "ACP_TOOL_PERMISSION_ALLOWED", observedAt: new Date(20_500 + delay).toISOString() },
  ], 0, elapsedMs, 3);
  const run = { ...identity(n), project, mode: "oneShot", openingMessages: 1, result: "settled", accepted: true,
    phases: ["done"], tasks: ["CLOSED"], receipts: [receipt], elapsedMs, firstTaskMs: 18_000 + delay,
    permissionMs, timing: { toolWaitMs: 10_000 + delay } };
  const replay = async ({ widths, entry, files }) => {
    assert.equal(entry, "index.html");
    assert.deepEqual(files, [[entry, html]]);
    return widths.map(width => ({ width, status: "state",
      features: ids.map(id => ({ id, status: wrongScore && id === "quiz-score" ? "failed" : "passed" })) }));
  };
  const delivery = await evaluateHarnessRun({ id: project, browserScenario: "quiz" }, run, async () => corrupt ? Buffer.from("changed") : html,
    undefined, replay);
  return { ...identity(n), ...delivery };
}

const candidates = options => Promise.all([4, 5, 6].map(n => grade(n, options)));
const compare = rows => compareHarnessRuns(baseline, rows).comparisons[0];

test("repeatable offline grades catch delivery, gameplay and timing regressions independently", async () => {
  const current = await candidates();
  assert.ok(current.every(row => row.playtestProofs === 1));
  assert.equal(compareHarnessRuns(baseline, current).status, "stable");
  const changed = compare([...current.slice(0, 2), await grade(7, { corrupt: true })]);
  assert.equal(changed.status, "regression");
  assert.equal(changed.metrics.completion.status, "regression");
  assert.equal(changed.metrics.completion.candidate.failed, 1);
  assert.equal(changed.metrics.completion.candidate.passRate, 2 / 3);
  assert.equal(changed.metrics.elapsedMs.status, "inconclusive", "early failure is not a faster delivery");

  const wrong = compare(await candidates({ wrongScore: true }));
  assert.equal(wrong.metrics.completion.status, "stable");
  assert.equal(wrong.interactions, "regression");
  assert.equal(wrong.features.find(f => f.id === "quiz-score").candidate.failed, 3);
  const slow = compare(await candidates({ delay: 30_000 }));
  for (const label of ["permissionMs", "toolWaitMs", "firstTaskMs", "elapsedMs"]) {
    assert.equal(slow.metrics[label].status, "regression", label);
    assert.equal(slow.metrics[label].deltaMs, 30_000);
  }
});

test("a single outlier and noise below absolute or relative floors do not trigger a slowdown", async () => {
  const rows = (await candidates()).map(row => ({ ...row, elapsedMs: 139_000, firstTaskMs: 29_999,
    permissionMs: 1_499, timing: { toolWaitMs: 11_999 } }));
  rows[2] = await grade(7, { delay: 60_000 });
  assert.equal(compare(rows).status, "stable");
  rows[1].timing.toolWaitMs = 12_000;
  assert.equal(compare(rows).metrics.toolWaitMs.status, "regression");
});

test("missing observations, unsupported interactions and insufficient samples are not success or failure", async () => {
  const rows = await candidates();
  delete rows[0].featureResults;
  rows[1].featureResults.find(f => f.id === "quiz-score").status = "unsupported";
  rows[2].featureResults.find(f => f.id === "quiz-score").status = "inconclusive";
  delete rows[1].timing;
  const group = compare(rows);
  assert.equal(group.status, "inconclusive");
  assert.equal(group.metrics.toolWaitMs.status, "inconclusive");
  assert.deepEqual(group.features.find(f => f.id === "quiz-score").candidate,
    { passed: 0, failed: 0, unsupported: 1, missing: 1, inconclusive: 1, runs: 3, passRate: null });
  const incomplete = (await candidates({ wrongScore: true })).slice(0, 2);
  assert.equal(compare(incomplete).status, "inconclusive");
  assert.equal(compareHarnessRuns([], []).status, "inconclusive");
  const dropRetry = row => ({ ...row, featureResults: row.featureResults.slice(0, 2) });
  const partial = compareHarnessRuns(baseline.map(dropRetry), (await candidates()).map(dropRetry));
  assert.equal(partial.status, "inconclusive");
  assert.equal(partial.comparisons[0].features.find(f => f.id === "quiz-retry").candidate.missing, 3);
});

test("rate checks use the full denominator and never assume missing observations failed", async () => {
  const good = await grade(7), bad = await grade(8, { wrongScore: true });
  const cohort = Array.from({ length: 11 }, (_, i) => ({ ...(i === 0 ? bad : good), runId: identity(i + 10).runId }));
  assert.equal(compare(cohort).interactions, "stable", "1 of 11 is below 10 percentage points");
  assert.equal(compare(cohort.slice(0, 10)).interactions, "regression", "1 of 10 is material");
  delete cohort[1].featureResults;
  assert.equal(compare(cohort).interactions, "inconclusive");
  assert.equal(compare(cohort.slice(0, 10)).interactions, "regression", "the drop holds even if the missing score passed");
});

test("never pool different scenarios, approval settings or providers, or double-count a run", async () => {
  const rows = await candidates({ delay: 30_000 });
  for (const edit of [{ project: "dog" }, { scenarioDigest: sha("changed") }, { provider: "another" }, { projectApproval: false }]) {
    const result = compareHarnessRuns(baseline, rows.map(row => ({ ...row, ...edit })));
    assert.equal(result.status, "inconclusive");
    assert.equal(result.comparisons.length, 2);
  }
  const separate = rows.map((row, i) => ({ ...row, runId: identity(i + 7).runId, provider: "another" }));
  assert.equal(compareHarnessRuns(baseline, [...rows, ...separate]).status, "regression");
  assert.throws(() => compareHarnessRuns(baseline, baseline), /DUPLICATE_RUN/u);
  assert.throws(() => compare([...rows, rows[0]]), /DUPLICATE_RUN/u);
  for (const edit of [{ messages: 2 }, { permissionMs: -1 }, { runId: "" }, { scenarioDigest: "" },
    { featureResults: [{ id: "score", status: "unknown" }] }, { featureResults: [...rows[0].featureResults, ...rows[0].featureResults] }]) {
    assert.throws(() => compare([{ ...rows[0], ...edit }]), /INVALID_/u);
  }
});

test("older project IDs retain their original identity when playing a known scenario", async () => {
  const score = await grade(10, { project: "arithmetic" });
  assert.equal(score.project, "arithmetic");
  assert.equal(score.interactions, "passed");
  assert.equal(score.outcome, "delivery-verified");
});

test("repair rates count unique guided attempts and show missing coverage", async () => {
  const rows = await candidates();
  rows[0].repairs = { status: "measured", attempts: 1, corrected: 1, failed: 0, intervened: 0, unknown: 0 };
  rows[1].repairs = { status: "partial", attempts: 3, corrected: 0, failed: 1, intervened: 1, unknown: 1 };
  const report = compare(rows).repairs;
  assert.equal(report.baseline.rate, null);
  assert.deepEqual(report.candidate, { observedRuns: 2, unobservedRuns: 1, attempts: 4, corrected: 1,
    failed: 1, intervened: 1, unknown: 1, rate: .25 });
  rows[0].repairs.attempts = 0;
  assert.throws(() => compare(rows), /INVALID_GRADE/u);
});

test("CLI reads individual reports or arrays and returns only safe diagnostics and grade fields", async t => {
  const directory = await mkdtemp(join(tmpdir(), "orchestra-regression-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const reference = join(directory, "baseline.json");
  const before = join(directory, "other baseline.json");
  const current = join(directory, "candidate.json");
  const marker = "DO-NOT-LOG-private-contents";
  const run = () => spawnSync(process.execPath, [join(import.meta.dirname, "../harness-regression.mjs"),
    "--baseline", reference, "--baseline", before, "--candidate", current], { encoding: "utf8", windowsHide: true });
  await writeFile(reference, JSON.stringify(baseline[0]));
  await writeFile(before, JSON.stringify(baseline.slice(1)));
  const rows = await candidates();
  for (const [reports, code, status] of [[rows, 0, "stable"], [await candidates({ wrongScore: true }), 1, "regression"],
    [rows.slice(0, 1), 2, "inconclusive"]]) {
    await writeFile(current, JSON.stringify(reports.map(row => ({ ...row, notes: marker }))));
    const result = run();
    assert.equal(result.status, code);
    assert.equal(JSON.parse(result.stdout).status, status);
    assert.equal(result.stdout.includes(marker), false);
    assert.equal(result.stderr, "");
  }
  // The standard verification path uses the environment so shell-sensitive file names are safe.
  const environment = { ...process.env, ORCHESTRA_HARNESS_BASELINE: reference, ORCHESTRA_HARNESS_CANDIDATE: current };
  const verify = () => spawnSync(process.execPath, [join(import.meta.dirname, "../harness-regression.mjs"),
    "--from-env"], { encoding: "utf8", windowsHide: true, env: environment });
  await writeFile(reference, JSON.stringify(baseline));
  assert.equal(verify().status, 2);
  await writeFile(current, JSON.stringify(rows));
  assert.equal(verify().status, 0);
  await writeFile(current, JSON.stringify(await candidates({ delay: 40_000 })));
  assert.equal(verify().status, 1);
  delete environment.ORCHESTRA_HARNESS_BASELINE;
  assert.equal(verify().status, 2);
  await writeFile(current, marker);
  const invalid = run();
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, "");
  assert.equal(JSON.parse(invalid.stderr).status, "invalid");
  assert.equal(invalid.stderr.includes(marker) || invalid.stderr.includes(directory), false);
});

test("token and identical read savings require complete verified cohorts, and live repair drops count", async () => {
  const measured = (rows, totalTokens, repeated, corrected) => rows.map(row => ({ ...row,
    efficiency: { usage: { totalTokens }, reads: { repeated, observed: 8 } },
    repairs: { status: "measured", attempts: 1, corrected, failed: 1 - corrected, intervened: 0, unknown: 0 } }));
  const before = measured(baseline, 100, 4, 1);
  const after = measured(await candidates(), 70, 2, 0);
  const compare = () => compareHarnessRuns(before, after).comparisons[0];
  assert.equal(compare().status, "regression");
  assert.equal(compare().repairs.status, "regression");
  assert.equal(compare().efficiency.totalTokens.savingsPercent, 30);
  assert.equal(compare().efficiency.repeatedReads.savingsPercent, 50);
  delete after[0].efficiency;
  assert.equal(compare().efficiency.totalTokens.savingsPercent, null);
  assert.equal(compare().efficiency.repeatedReads.savingsPercent, null);
});

test("tracker targets use matched deliveries and treat missing coverage and zero baselines as inconclusive", () => {
  const run = (id, ms, time, count, totalTokens) => ({ ...baseline[0], ...identity(id), elapsedMs: time,
    featureResults: structuredClone(baseline[0].featureResults), efficiency: { start: { toSlotMs: ms },
      reads: { observed: 5, repeated: count, files: { observed: 5, repeated: count } }, usage: { totalTokens } } });
  const before = [1, 2, 3].map(id => run(id, 20_000, 120_000, 2, 1000));
  const after = [4, 5, 6].map(id => run(id, 14_999, 90_000, 1, 700));
  const score = (rows = after) => compareHarnessRuns(before, rows).comparisons[0].targets;
  assert.deepEqual(score(), { firstSlotUnder15s: "met", delivery25Percent: "met", repeatedFileReads50Percent: "met", tokens30Percent: "met" });
  assert.ok(Object.values(score([4, 5, 6].map(id => run(id, 15_000, 90_001, 2, 701)))).every(s => s === "open"));
  for (const rows of [after.slice(0, 2), [...after, run(7, 1, 1, 0, 1)],
    [{ ...after[0], outcome: "incomplete" }, ...after.slice(1)], [{ ...after[0], featureResults: [] }, ...after.slice(1)]]) {
    assert.ok(Object.values(score(rows)).every(s => s === "inconclusive"));
  }
  const usage = () => compareHarnessRuns(before, after).comparisons[0].efficiency.usage;
  assert.equal(usage().cacheReadTokens.savingsPercent, null);
  for (const row of [...before, ...after]) row.efficiency.usage.cacheReadTokens = before.includes(row) ? 500 : 400;
  assert.equal(usage().cacheReadTokens.savingsPercent, 20);
  assert.equal(usage().inputTokens.candidate.count, 0);
  delete after[0].efficiency.reads.files;
  assert.equal(score().repeatedFileReads50Percent, "inconclusive");
  assert.equal(score().tokens30Percent, "met");
  for (const row of before) row.efficiency.usage.totalTokens = 0;
  assert.equal(score().tokens30Percent, "inconclusive");
});

test("compare first slot and confirmed rereads separately from image paths and missing measurements", async () => {
  const measured = (rows, toSlotMs, repeated) => rows.map(row => ({ ...row, efficiency: {
    start: { toSlotMs }, reads: { observed: 8, repeated: 4, files: { observed: 5, repeated },
      statusPolls: { observed: 0, repeated: 0 }, imageViews: { observed: 6, repeated: 3 } },
  } }));
  const before = measured(baseline, 40_000, 2), after = measured(await candidates(), 30_000, 1);
  const compare = () => compareHarnessRuns(before, after).comparisons[0].efficiency;
  assert.equal(compare().firstSlotMs.savingsPercent, 25);
  assert.equal(compare().repeatedFileReads.savingsPercent, 50);
  assert.equal(compare().repeatedStatusPolls.savingsPercent, null);
  assert.equal(compare().repeatedImagePaths.savingsPercent, 0);
  delete before[0].efficiency.reads.files;
  assert.equal(compare().repeatedFileReads.savingsPercent, null);
  after[1].efficiency.reads.files.repeated = 6;
  assert.throws(compare, /INVALID_GRADE/u);
});

test("a delayed implementation or hidden background slowdown fails even when total elapsed looks flat", async () => {
  const timed = (rows, ms, backgroundMs) => rows.map(row => ({ ...row, turns: 2,
    efficiency: { start: { toImplementationMs: ms } },
    toolActivity: { partial: false, profiledTurns: 2, toolOpenMs: 10_000, unresolvedMs: 0,
      foregroundMs: 10_000 - backgroundMs, backgroundMs } }));
  const before = timed(baseline, 40_000, 3_000), after = timed(await candidates(), 52_000, 4_000);
  const result = () => compareHarnessRuns(before, after).comparisons[0];
  assert.equal(result().metrics.implementationMs.status, "regression");
  assert.equal(result().metrics.backgroundMs.status, "regression");
  assert.equal(result().metrics.toolWaitMs.status, "stable");
  assert.equal(result().status, "regression");
  after[0].efficiency.start.toImplementationMs = null;
  after[0].toolActivity.partial = true;
  assert.equal(result().status, "inconclusive");
  after[0].efficiency.start.toImplementationMs = -1;
  assert.throws(result, /INVALID_GRADE/u);
});

test("design latency separates initial planning overlap from the interval before implementation", async () => {
  const measured = (rows, lastDesignMs) => rows.map(row => ({ ...row, efficiency: {
    manager: { planMs: 8_000, mapMs: 10_000 },
    start: { lastDesignMs, toSlotMs: 36_000, toImplementationMs: 36_000 } } }));
  const before = measured(baseline, 30_000), after = measured(await candidates(), 18_000);
  const design = () => compareHarnessRuns(before, after).comparisons[0].efficiency.design;
  assert.equal(design().lastSaveMs.savingsPercent, 40);
  assert.equal(design().afterPlanAndMapMs.savingsPercent, 60);
  assert.equal(design().afterDesignMs.candidate.median, 18_000);
  after[0].efficiency.start.lastDesignMs = 7_000;
  after[1].efficiency.start.lastDesignMs = 10_000;
  assert.equal(design().afterPlanAndMapMs.candidate.median, 0);
  delete after[0].efficiency.manager.mapMs;
  assert.equal(design().afterPlanAndMapMs.savingsPercent, null);
  assert.equal(design().lastSaveMs.candidate.count, 3);
  after[0].efficiency.start.toSlotMs = 12_000; // an independent asset Task started first
  after[1].efficiency.start.lastDesignMs = null;
  after[2].efficiency.start.lastDesignMs = 37_000;
  assert.deepEqual(design().afterDesignMs.candidate, { count: 0, eligible: 3 });
  assert.equal(design().lastSaveMs.savingsPercent, null);
  for (const row of after) {
    row.efficiency.start.toSlotMs = 9_000;
    row.efficiency.start.lastDesignBeforeImplementationMs = 26_000;
    row.efficiency.manager.mapMs = 16_000;
  }
  assert.equal(design().lastSaveMs.candidate.median, 26_000);
  assert.equal(design().afterPlanAndMapMs.candidate.median, 10_000);
  assert.equal(design().afterDesignMs.candidate.median, 10_000);
  after[0].efficiency.start.lastDesignBeforeImplementationMs = 37_000;
  after[1].efficiency.start.lastDesignBeforeImplementationMs = null;
  assert.equal(design().afterDesignMs.candidate.count, 1);
});

test("browser transport samples separate volume, latency and slow calls across matched deliveries", async () => {
  const timing = (name, count, median, tail) => ({ name, durationMs: { count, median, p95: tail },
    cumulativeMs: median * (count - 1) + tail, longestMs: tail, failed: 1 });
  const before = baseline.map(row => ({ ...row, requestTimings: [timing("playwright", 10, 400, 2_000)] }));
  const after = (await candidates()).map((row, i) => ({ ...row, requestTimings: [
    timing("playwright", 5, 100, i === 2 ? 30_000 : 1_000), timing("devtools", 3, 50, 250),
    timing("private-label", 9, 50, 100), { name: "other", secret: "private-value" },
  ] }));
  const result = () => compareHarnessRuns(before, after).comparisons[0].efficiency;
  const { playwright, devtools } = result();
  assert.equal(playwright.calls.savingsPercent, 50);
  assert.equal(playwright.medianMs.savingsPercent, 75);
  assert.equal(playwright.cumulativeMs.candidate.median, 1_400);
  assert.equal(playwright.p95Ms.candidate.median, 1_000);
  assert.equal(playwright.longestMs.candidate.p95, 30_000);
  assert.equal(playwright.failed.candidate.median, 1);
  assert.equal(devtools.calls.candidate.median, 3);
  assert.equal(devtools.calls.savingsPercent, null);
  assert.doesNotMatch(JSON.stringify(result()), /private-/u);
  delete after[0].requestTimings;
  assert.equal(result().playwright.calls.savingsPercent, null);
  after[1].requestTimings[0].failed = 9;
  assert.throws(result, /INVALID_GRADE/u);
  after[1].requestTimings = before[0].requestTimings.concat(before[0].requestTimings);
  assert.throws(result, /INVALID_GRADE/u);
});

test("foreground comparisons require complete matching profiles on both sides", async () => {
  const profile = (rows, foregroundMs) => rows.map(r => ({ ...r, turns: 2, toolActivity: {
    profiledTurns: 2, partial: false, toolOpenMs: r.timing.toolWaitMs, foregroundMs,
    backgroundMs: r.timing.toolWaitMs - foregroundMs, unresolvedMs: 0 } }));
  const before = profile(baseline, 6000), after = profile(await candidates(), 4500);
  const savings = () => compareHarnessRuns(before, after).comparisons[0].efficiency.foregroundMs.savingsPercent;
  assert.equal(savings(), 25);
  after[0].toolActivity.partial = true;
  assert.equal(savings(), null);
  delete after[0].toolActivity;
  assert.equal(savings(), null);
});
