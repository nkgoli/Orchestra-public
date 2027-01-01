#!/usr/bin/env node
/**
 * Verify the public source tree and report every local gate instead of stopping at
 * the first failure. Exit status is non-zero when any required step fails.
 *
 *   npm run verify              # full gate
 *   npm run verify -- --quick   # checks and focused tests without a full build
 */
import { spawnSync } from "node:child_process";
import process from "node:process";

const quick = process.argv.includes("--quick");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

// Cargo verifies native code before any release payloads exist. Packaging commands use the normal config.
const cargoEnvironment = process.platform === "win32"
  ? { ...process.env, TAURI_CONFIG: JSON.stringify({ bundle: { externalBin: [], resources: [] } }) }
  : process.env;

/** One gate: the command, and whether it can be skipped when its toolchain is absent. */
const steps = [
  { name: "improvement tracker", command: ["node", "scripts/check-improvements.mjs", "--summary"] },
  { name: "engineering check tests", command: ["node", "--test", "scripts/test/engineering-standards.test.mjs"] },
  { name: "release and setup tests", command: [npm, "run", "-s", "test:release-and-setup"] },
  { name: "production reachability", command: [npm, "run", "-s", "check:production-reachability"] },
  { name: "service boundaries", command: [npm, "run", "-s", "check:service-boundaries"] },
  { name: "service boundary tests", command: [npm, "run", "-s", "test:service-boundaries"] },
  { name: "schema compatibility", command: [npm, "run", "-s", "check:schema-compat"] },
  { name: "harness evaluation", command: ["node", "--test",
    "scripts/test/harness-evaluation.test.mjs", "scripts/test/harness-features.test.mjs",
    "scripts/test/harness-regression.test.mjs", "scripts/test/harness-repairs.test.mjs", "scripts/test/harness-series.test.mjs",
    "scripts/test/scene-model-parts.test.mjs", "scripts/test/harness-replay-static.test.mjs", "scripts/test/harness-performance.test.mjs", "scripts/test/provider-capability-probe.test.mjs"] },
  { name: "offline ACP overhead", command: ["node", "scripts/check-harness-performance.mjs"] },
  // Only the comparison process reads private report paths. Never interpolate them into a command.
  ...(process.env.ORCHESTRA_HARNESS_BASELINE !== undefined || process.env.ORCHESTRA_HARNESS_CANDIDATE !== undefined
    ? [{ name: "measured One shot regressions", command: ["node", "scripts/harness-regression.mjs", "--from-env"] }] : []),
  { name: "continuity metrics", command: ["node", "--test", "scripts/test/continuity-metrics.test.mjs"] },
  { name: "ACP adapter conformance", command: [npm, "run", "-s", "test:acp-adapters"] },
  ...(quick ? [] : [
    { name: "build all workspaces", command: [npm, "run", "-s", "build", "--workspaces", "--if-present"] },
    { name: "direct CLI and Orchestra comparison", command: ["node", "--no-warnings", "--test", "scripts/test/benchmark-outcomes.test.mjs"] },
    { name: "project activation comparison", command: ["node", "--no-warnings", "--test", "scripts/test/benchmark-activation.test.mjs"] },
    { name: "test all workspaces", command: [npm, "test", "--workspaces", "--if-present"] },
    { name: "cargo clippy", command: ["cargo", "clippy", "--workspace", "--all-targets", "--", "-D", "warnings"], optionalTool: "cargo", env: cargoEnvironment },
    { name: "cargo build", command: ["cargo", "build", "--workspace"], optionalTool: "cargo", env: cargoEnvironment },
    { name: "cargo test", command: ["cargo", "test", "--workspace"], optionalTool: "cargo", env: cargoEnvironment },
  ]),
];

/** True when an executable answers `--version`; used only for optional toolchains. */
function available(tool) {
  return spawnSync(tool, ["--version"], { stdio: "ignore", shell: process.platform === "win32" }).status === 0;
}

const results = [];
for (const step of steps) {
  if (step.optionalTool !== undefined && !available(step.optionalTool)) {
    results.push({ name: step.name, outcome: "skipped", detail: `${step.optionalTool} not installed` });
    continue;
  }
  process.stdout.write(`\n=== ${step.name}: ${step.command.join(" ")}\n`);
  const started = Date.now();
  const run = spawnSync(step.command[0], step.command.slice(1), {
    stdio: "inherit",
    env: step.env ?? process.env,
    shell: process.platform === "win32",
  });
  results.push({
    name: step.name,
    outcome: run.status === 0 ? "passed" : "failed",
    detail: `${Math.round((Date.now() - started) / 1000)}s${run.status === 0 ? "" : `, exit ${run.status ?? run.signal}`}`,
  });
}

process.stdout.write("\n=== verify summary\n");
for (const result of results) process.stdout.write(`${result.outcome.padEnd(8)} ${result.name} (${result.detail})\n`);
const failed = results.filter((result) => result.outcome === "failed");
process.stdout.write(failed.length === 0 ? "\nAll required gates passed.\n" : `\n${failed.length} gate(s) failed.\n`);
process.exit(failed.length === 0 ? 0 : 1);
