#!/usr/bin/env node
/** Runs five live local-model continuity qualifications and accepts one bounded JSON receipt from each child. */


import { spawn } from "node:child_process";
import { resolve } from "node:path";

import { runWorkingSetRepetition } from "./lib/p10-working-set-repetition.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const acceptanceEntry = resolve(
  repositoryRoot,
  "scripts",
  "p10-working-set-local-model-acceptance.mjs",
);
const repetitions = 5;

try {
  const result = await runWorkingSetRepetition({
    repetitions,
    runAcceptance: async (run) => {
      reportProgress(run, "start");
      const receipt = await runAcceptanceProcess();
      reportProgress(run, "complete");
      return receipt;
    },
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    schemaVersion: "orchestra.p10-working-set-local-model-repetition-failure.v1",
    reasonCode:
      error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)
        ? error.message
        : "P10_WORKING_SET_REPETITION_FAILED",
    ...(Number.isSafeInteger(error?.failedRun)
      ? { failedRun: error.failedRun }
      : {}),
    ...(Number.isSafeInteger(error?.completedRuns)
      ? { completedRuns: error.completedRuns }
      : {}),
  })}\n`);
  process.exitCode = 1;
}

/** Launches one qualification, caps captured receipt bytes, and requires successful exit with exactly one JSON output line. */
async function runAcceptanceProcess() {
  const child = spawn(process.execPath, [acceptanceEntry], {
    cwd: repositoryRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  const chunks = [];
  let bytes = 0;
  let outputTooLarge = false;
  child.stdout.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > 64 * 1024) {
      outputTooLarge = true;
      return;
    }
    chunks.push(chunk);
  });

  const exitCode = await new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("close", resolvePromise);
  });
  if (exitCode !== 0) {
    throw new Error("P10_WORKING_SET_REPETITION_RUN_FAILED");
  }
  if (outputTooLarge) {
    throw new Error("P10_WORKING_SET_REPETITION_RECEIPT_INVALID");
  }

  const lines = Buffer.concat(chunks)
    .toString("utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) {
    throw new Error("P10_WORKING_SET_REPETITION_RECEIPT_INVALID");
  }
  try {
    return JSON.parse(lines[0]);
  } catch {
    throw new Error("P10_WORKING_SET_REPETITION_RECEIPT_INVALID");
  }
}

/** Writes repetition progress to stderr so stdout remains the final machine-readable receipt. */
function reportProgress(run, stage) {
  process.stderr.write(`${JSON.stringify({
    schemaVersion: "orchestra.p10-working-set-local-model-repetition-progress.v1",
    run,
    repetitions,
    stage,
  })}\n`);
}
