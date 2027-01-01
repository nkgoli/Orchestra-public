/** Plan or run serial One shot benchmarks. The existing harness owns each private project,
 * its single brief, grading and shutdown. Only bounded measurements cross runs. */
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { toolTime } from "./harness-regression.mjs";

const root = resolve(import.meta.dirname, "..");
const providerIds = ["codex", "claude", "muse", "copilot"];
const caseIds = ["dog", "quiz", "koi", "aquarium"];
const validList = (items, allowed) => items?.length && new Set(items).size === items.length &&
  items.every(item => allowed.includes(item));

function plan(args, optIn) {
  const text = { type: "string" }, flag = { type: "boolean" };
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    live: flag, collect: flag, provider: { ...text, multiple: true }, rounds: text, cases: text,
    "quiz-name": text, "fish-name": text, "no-auto-approve": flag,
  } });
  const single = tokens.filter(token => token.name !== "provider").map(token => token.name);
  const providers = values.provider, cases = values.cases?.split(",") ?? caseIds;
  const rounds = Number(values.rounds), planned = rounds * (providers?.length ?? 0) * cases.length;
  if (new Set(single).size !== single.length || !validList(providers, providerIds) || !validList(cases, caseIds) ||
      !/^[1-9]\d*$/u.test(values.rounds) || !Number.isSafeInteger(planned)) throw Error("INVALID_SERIES");
  const flags = [];
  for (const key of ["quiz-name", "fish-name"]) {
    if (values[key] === undefined) continue;
    if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/u.test(values[key])) throw Error("INVALID_SERIES");
    flags.push("--" + key, values[key]);
  }
  if (values["no-auto-approve"]) flags.push("--no-auto-approve");
  if (values.live && optIn !== "1") throw Error("LIVE_OPT_IN_REQUIRED");
  return { live: !!values.live, ...(values.collect && { collect: true }), providers, cases, rounds, planned, autoApprove: !values["no-auto-approve"], flags };
}

// Stream only the harness's JSON records. Never relay its stderr, project content or paths.
// Wait for close (including drained stdout), not just exit, before checking cleanup receipts.
function launch(args, record) {
  const child = spawn(process.execPath, [resolve(root, "app/src-tauri/scripts/benchmark-harness.mjs"), ...args],
    { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  return new Promise(resolveExit => {
    let failed = false;
    child.once("error", () => { failed = true; });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("error", () => { failed = true; });
    lines.on("line", line => {
      try { record(JSON.parse(line)); } catch { failed = true; }
    });
    child.once("close", code => resolveExit(failed ? null : code));
  });
}

// Allow a cohort to retain measured failures without leaking project paths, text or tool payloads.
function measurements(row) {
  const fields = { elapsedMs: row.elapsedMs, firstTaskMs: row.firstTaskMs,
    implementationMs: row.efficiency?.start?.toImplementationMs, toolWaitMs: row.timing?.toolWaitMs,
    foregroundMs: toolTime(row, "foregroundMs"), backgroundMs: toolTime(row, "backgroundMs"),
    unresolvedMs: toolTime(row, "unresolvedMs"), permissionMs: row.permissionMs,
    tokens: row.efficiency?.usage?.totalTokens, reads: row.efficiency?.reads?.observed,
    repeated: row.efficiency?.reads?.repeated };
  const result = Object.fromEntries(Object.entries(fields).filter(([, n]) => Number.isSafeInteger(n) && n >= 0));
  // Link local grades by their generated identifiers without repeating the name variants in the log.
  if (typeof row.runId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(row.runId) &&
      typeof row.scenarioDigest === "string" && /^[a-f0-9]{64}$/u.test(row.scenarioDigest) &&
      typeof row.projectApproval === "boolean") {
    Object.assign(result, { runId: row.runId, scenarioDigest: row.scenarioDigest, projectApproval: row.projectApproval });
  }
  return result;
}

async function observe(execute, provider, project, flags) {
  let providerStop, fatal = false, paused = false;
  let brief = 0, cleanup = 0, closed = 0, grades = 0, invalid = false, wrongProject = false, grade;
  const args = ["--live", "--provider", provider, "--cases", project, ...flags];
  const record = row => {
    if (row.error === "BENCHMARK_PAUSED") paused = true;
    else if (row.stage === "projects" && row.error === "PROVIDER_NOT_AUTHENTICATED" && !brief) providerStop = "sign-in";
    else if (row.error !== undefined && !(row.stage === "projects" && row.error === "TEST_BUDGET")) fatal = true;
    if (row.stage === "fixture-drain" && row.refused !== 0) fatal = true;
    if (row.stage === "provider-stop") {
      if (row.project !== project || !["sign-in", "provider-limit", "tool-unavailable"].includes(row.reason)) fatal = true;
      else providerStop = row.reason;
    }
    if (row.stage === "brief") {
      brief++;
      wrongProject ||= row.project !== project;
    } else if (row.stage === "runtime-cleanup") {
      cleanup++;
      invalid ||= row.unconfirmed !== 0 || closed !== 0;
    } else if (row.stage === "closed") {
      closed++;
      invalid ||= row.stopped !== true;
    } else if (row.outcome !== undefined) {
      grades++;
      if (row.project === project && row.provider === provider && row.messages === 1 &&
          ["delivery-verified", "incomplete"].includes(row.outcome) &&
          ["passed", "failed", "unsupported", "inconclusive", "unverified"].includes(row.interactions))
        grade = { delivered: row.outcome === "delivery-verified", interactions: row.interactions, ...measurements(row) };
    }
  };
  let code;
  try { code = await execute(args, record); }
  catch { code = null; } // A launch error must still leave this project in the missing count.
  if (grades !== 1 || brief !== 1 || wrongProject) grade = undefined;
  const confirmed = !invalid && cleanup === 1 && closed === 1;
  const miss = grade && (!grade.delivered || grade.interactions === "failed");
  const canCollect = confirmed && code === 1 && !fatal && !paused && !wrongProject &&
    (miss || (!brief && !grades && providerStop === "sign-in"));
  const reason = paused ? "BENCHMARK_PAUSED" : code === null ? "HARNESS_FAILED" : !confirmed ? "SHUTDOWN_UNCONFIRMED" :
    fatal || (code !== 0 && !canCollect) ? "HARNESS_FAILED" :
    providerStop ?? (!grade ? "INVALID_GRADE" : miss ? "CHECK_FAILED" : undefined);
  return { grade, confirmed, reason, canCollect, providerStop };
}

/** Validate the entire schedule before the first launch. Without --live, only emit the plan.
 * On cancellation let the active harness drain its own fixture. Never retry or start a successor. */
export async function runSeries(args, { execute = launch, emit = () => {}, optIn = process.env.LIVE_PROVIDER_TESTS, signal } = {}) {
  const { flags, ...schedule } = plan(args, execute === launch ? process.env.LIVE_PROVIDER_TESTS : optIn);
  emit({ stage: "series-plan", ...schedule });
  if (!schedule.live) return { status: "planned" };
  const { rounds, providers, cases, planned } = schedule;
  const coverage = providers.flatMap(provider => cases.map(project => ({
    provider, project, missing: rounds, delivered: 0, passed: 0, failed: 0, unsupported: 0, inconclusive: 0, unverified: 0,
  })));
  const unavailable = new Set();
  let incomplete = false;
  let attempted = 0, missing = planned, reason;
  series: for (let round = 1; round <= rounds; round++) {
    for (const row of coverage) {
      if (signal?.aborted) { reason = "INTERRUPTED"; break series; }
      const { provider, project } = row;
      if (unavailable.has(provider)) continue;
      const at = { round, provider, project, index: ++attempted, planned };
      emit({ stage: "series-start", ...at });
      const result = await observe(execute, provider, project, flags);
      if (result.grade) {
        missing--;
        row.missing--;
        if (result.grade.delivered) row.delivered++;
        row[result.grade.interactions]++;
      }
      reason = signal?.aborted ? "INTERRUPTED" : result.reason;
      emit({ stage: "series-result", ...at, ...result.grade, confirmed: result.confirmed, reason });
      if (reason) {
        if (!schedule.collect || !result.canCollect || signal?.aborted) break series;
        if (result.providerStop) unavailable.add(provider);
        incomplete = true;
        reason = undefined;
      }
    }
  }
  const status = reason ? "stopped" : incomplete ? "incomplete" : coverage.every(row => row.passed === rounds) ? "complete" : "inconclusive";
  const summary = { stage: "series-summary", status, reason, planned, attempted, missing, coverage };
  emit(summary);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.once(signal, () => controller.abort());
  try {
    const result = await runSeries(process.argv.slice(2), {
      emit: row => process.stdout.write(JSON.stringify(row) + "\n"), signal: controller.signal,
    });
    process.exitCode = { planned: 0, complete: 0, stopped: 1, incomplete: 1, inconclusive: 2 }[result.status];
  } catch (error) {
    const reason = error.message === "LIVE_OPT_IN_REQUIRED" ? error.message : "INVALID_SERIES";
    process.stderr.write(JSON.stringify({ status: "invalid", reason }) + "\n");
    process.exitCode = 2;
  }
}
