#!/usr/bin/env node
/** Probes the packaged Node and managed ACP runtime, reporting bounded readiness metadata without child output. */


import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const observations = [];

observeManagedAcp();

const blockers = observations
  .filter(({ ready }) => !ready)
  .map(({ id, reasonCode }) => ({ id, reasonCode }));

process.stdout.write(
  `${JSON.stringify({
    schemaVersion: "orchestra.phase8-installed-preflight.v2",
    status: blockers.length === 0 ? "ready" : "blocked",
    observations,
    blockers,
  })}\n`,
);

if (blockers.length > 0) process.exitCode = 2;

/** Checks the bundled executable first, then replaces that observation with the managed runtime readiness result. */
function observeManagedAcp() {
  const nodeExecutable = join(
    repositoryRoot,
    "app",
    "src-tauri",
    "binaries",
    process.platform === "win32"
      ? "orchestra-agent-node-x86_64-pc-windows-msvc.exe"
      : "orchestra-agent-node-x86_64-unknown-linux-gnu",
  );
  const probe = join(
    repositoryRoot,
    "service",
    "scripts",
    "test-managed-acp-runtime.mjs",
  );
  observations.push(
    runObservation("managedAcp", nodeExecutable, ["--version"]),
  );
  if (!observations.at(-1).ready) return;

  const readiness = runObservation(
    "managedAcp",
    process.execPath,
    ["--no-warnings", probe],
    repositoryRoot,
    180_000,
    { ORCHESTRA_ACP_NODE_EXECUTABLE: nodeExecutable },
  );
  observations[observations.length - 1] = readiness;
}

/** Runs a hidden, time-bounded probe and retains only its status, failure category, and output byte counts. */
function runObservation(id, command, args, cwd, timeout = 20_000, environment = {}) {
  const result = spawnSync(command, args, {
    encoding: "buffer",
    timeout,
    windowsHide: true,
    cwd,
    env: { ...process.env, ...environment },
    shell: process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(command),
  });
  if (result.error !== undefined) {
    return {
      id,
      ready: false,
      reasonCode:
        result.error.code === "ETIMEDOUT"
          ? "RUNTIME_OBSERVATION_TIMEOUT"
          : result.error.code === "EACCES" || result.error.code === "EPERM"
            ? "RUNTIME_EXECUTABLE_ACCESS_DENIED"
          : "RUNTIME_OBSERVATION_FAILED",
    };
  }
  const stdoutBytes = result.stdout?.byteLength ?? 0;
  const stderrBytes = result.stderr?.byteLength ?? 0;
  return {
    id,
    ready: result.status === 0,
    reasonCode:
      result.status === 0 ? "RUNTIME_OBSERVED" : "RUNTIME_NOT_READY",
    exitStatus: result.status,
    counters: { stdoutBytes, stderrBytes },
  };
}
