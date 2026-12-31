/** Plan or run serial One shot benchmarks. The existing harness owns each private project,
 * its single brief, grading and shutdown. Only bounded coverage counters cross runs. */
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "..");
const providerIds = ["codex", "claude", "muse", "copilot"];
const caseIds = ["dog", "quiz", "koi", "aquarium"];
const validList = (items, allowed) => items?.length && new Set(items).size === items.length &&
  items.every(item => allowed.includes(item));

function plan(args, optIn) {
  const text = { type: "string" }, flag = { type: "boolean" };
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    live: flag, provider: { ...text, multiple: true }, rounds: text, cases: text,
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
  return { live: !!values.live, providers, cases, rounds, planned, autoApprove: !values["no-auto-approve"], flags };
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

async function observe(execute, provider, project, flags) {
  let brief = 0, cleanup = 0, closed = 0, grades = 0, invalid = false, wrongProject = false, grade;
  const args = ["--live", "--provider", provider, "--cases", project, ...flags];
  const record = row => {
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
        grade = { delivered: row.outcome === "delivery-verified", interactions: row.interactions };
    }
  };
  let code;
  try { code = await execute(args, record); }
  catch { code = null; } // A launch error must still leave this project in the missing count.
  if (grades !== 1 || brief !== 1 || wrongProject) grade = undefined;
  const confirmed = !invalid && cleanup === 1 && closed === 1;
  const reason = code !== 0 ? "HARNESS_FAILED" : !confirmed ? "SHUTDOWN_UNCONFIRMED" :
    !grade ? "INVALID_GRADE" : !grade.delivered || grade.interactions === "failed" ? "CHECK_FAILED" : undefined;
  return { grade, confirmed, reason };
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
  let attempted = 0, missing = planned, reason;
  series: for (let round = 1; round <= rounds; round++) {
    for (const row of coverage) {
      if (signal?.aborted) { reason = "INTERRUPTED"; break series; }
      const { provider, project } = row;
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
      if (reason) break series;
    }
  }
  const status = reason ? "stopped" : coverage.every(row => row.passed === rounds) ? "complete" : "inconclusive";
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
    process.exitCode = { planned: 0, complete: 0, stopped: 1, inconclusive: 2 }[result.status];
  } catch (error) {
    const reason = error.message === "LIVE_OPT_IN_REQUIRED" ? error.message : "INVALID_SERIES";
    process.stderr.write(JSON.stringify({ status: "invalid", reason }) + "\n");
    process.exitCode = 2;
  }
}
