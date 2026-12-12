#!/usr/bin/env node
/** Compare two built LocalProjectCheckRunners on a pinned local commit.
 * Usage: node scripts/benchmark-parallel-checks.mjs --baseline service/.live-evidence/before --repo <repository>
 * The fixed, read-only Git launcher isolates scheduling from checkout creation, provider latency and project scripts.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const { values } = parseArgs({ options: {
  baseline: { type: "string" }, current: { type: "string", default: resolve(import.meta.dirname, "../service/dist") },
  repo: { type: "string" }, commit: { type: "string" },
} });
if (!values.baseline || !values.repo) throw new Error("Specify --baseline <service build directory> and --repo <local repository>.");
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
if (values.commit !== undefined && !sha.test(values.commit)) throw new Error("Use a full commit SHA.");
const load = (directory, name) => import(pathToFileURL(resolve(directory, "infrastructure/runtime", name + ".js")).href);
const { hardenedGitEnvironment, hardenedGitArguments } = await load(values.current, "hardened-git");
const { LocalProjectCheckRunner: Before } = await load(values.baseline, "local-project-check-runner");
const { LocalProjectCheckRunner: After } = await load(values.current, "local-project-check-runner");
const repo = await realpath(values.repo);
const args = argv => hardenedGitArguments(["--no-lazy-fetch", "--no-optional-locks", "-C", repo, ...argv]);
const gitOptions = environment => ({ cwd: import.meta.dirname, env: hardenedGitEnvironment(environment), windowsHide: true });
const { stdout } = await promisify(execFile)("git", args(["rev-parse", "--verify", (values.commit ?? "HEAD") + "^{commit}"]),
  { ...gitOptions(process.env), timeout: 30_000 });
const commitSha = stdout.trim();
if (!sha.test(commitSha) || values.commit !== undefined && commitSha !== values.commit) throw new Error("Invalid commit.");
const inspections = [
  ["File inventory", ["ls-tree", "-r", "--full-tree", "--name-only", "-z", commitSha]],
  ["History size", ["rev-list", "--count", commitSha]],
  ["Tree identity", ["rev-parse", "--verify", commitSha + "^{tree}"]],
];
const commands = inspections.map(([name, argv]) => ({ name, command: "git " + argv.join(" ") }));
const receiptRoot = await mkdtemp(join(tmpdir(), "orchestra-parallel-checks-"));
const round = value => Number(value.toFixed(2));
const summarize = data => {
  const sorted = [...data].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return { median: round((sorted[mid - 1] + sorted[mid]) / 2), p95: round(sorted[Math.ceil(sorted.length * 0.95) - 1]) };
};

/** Use the real runner and real Git processes. Hash the entire stream before exit, including any bytes beyond the runner's output limit. */
async function trial(parallel, pair) {
  const digests = new Map();
  let active = 0, peak = 0;
  const Runner = parallel ? After : Before;
  const runner = new Runner({
    parentEnvironment: process.env, receiptRoot,
    folders: { async withCheckFolder(binding, action) {
      if (binding.commitSha !== commitSha) throw new Error("Changed revision.");
      return action(repo);
    } },
    launcher: async () => ({ command, cwd, environment }) => {
      const index = commands.findIndex(item => item.command === command);
      if (index < 0 || cwd !== repo || digests.has(index)) throw new Error("Unexpected check.");
      const hash = createHash("sha256");
      digests.set(index, hash);
      const child = spawn("git", args(inspections[index][1]), { ...gitOptions(environment), stdio: ["ignore", "pipe", "pipe"] });
      peak = Math.max(peak, ++active);
      child.stdout.on("data", chunk => hash.update(chunk));
      child.once("close", () => { active--; });
      return {
        child: { stdout: child.stdout, stderr: child.stderr,
          once: (event, handler) => child.once(event === "exit" ? "close" : event, handler) },
        async stop() { child.kill(); },
      };
    },
  });
  const request = { projectId: "benchmark", repositoryId: "benchmark", repositoryGeneration: 1,
    candidateId: "pinned", runId: String(pair) + (parallel ? "-parallel" : "-serial"), commitSha, timeoutMs: 60_000,
    commands: commands.map((item, index) => parallel && index > 0 ? { ...item, parallelWithPrevious: true } : item) };
  const start = performance.now();
  const results = await runner.run(request);
  const ms = round(performance.now() - start);
  if (results.length !== commands.length || results.some((result, i) => result.status !== "passed" || result.exitCode !== 0 ||
    result.name !== commands[i].name || result.command !== commands[i].command)) throw new Error("Git inspection failed or command order changed.");
  if (active || peak !== (parallel ? commands.length : 1)) throw new Error("The selected builds did not run the expected command groups.");
  return { ms, hashes: commands.map((_, i) => digests.get(i).digest("hex")) };
}

try {
  const pairs = [];
  let references;
  for (let i = 0; i < 10; i++) {
    const times = {};
    for (const parallel of i % 2 ? [true, false] : [false, true]) {
      const { ms, hashes } = await trial(parallel, i);
      references ??= hashes;
      if (hashes.some((hash, index) => hash !== references[index])) throw new Error("Inspection outputs changed.");
      times[parallel ? "parallelMs" : "serialMs"] = ms;
    }
    pairs.push(times);
  }
  const serialMs = summarize(pairs.map(pair => pair.serialMs));
  const parallelMs = summarize(pairs.map(pair => pair.parallelMs));
  console.log(JSON.stringify({
    commitSha, checks: commands.map(item => item.name), matchingInspections: pairs.length * commands.length * 2,
    serialMs, parallelMs, medianReductionPercent: round(100 * (1 - parallelMs.median / serialMs.median)),
    parallelFasterPairs: pairs.filter(pair => pair.parallelMs < pair.serialMs).length, pairs,
  }));
} finally {
  await rmdir(receiptRoot);
}
