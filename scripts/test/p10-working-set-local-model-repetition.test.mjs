// Repeats local-model working-set cases to expose nondeterministic loss of context, receipts or terminal outcomes.
import assert from "node:assert/strict";
import test from "node:test";

import {
  REPETITION_SCHEMA_VERSION,
  runWorkingSetRepetition,
} from "../lib/p10-working-set-repetition.mjs";

test("aggregates five exact content-free acceptance receipts", async () => {
  const runs = [];
  const result = await runWorkingSetRepetition({
    repetitions: 5,
    runAcceptance: async (run) => {
      runs.push(run);
      return validReceipt();
    },
  });

  assert.deepEqual(runs, [1, 2, 3, 4, 5]);
  assert.deepEqual(result, {
    schemaVersion: REPETITION_SCHEMA_VERSION,
    result: "passed",
    repetitions: 5,
    modelId: "fixture-32k",
    contextWindowTokens: 32_768,
    providerSessionsPerRun: 3,
    totalProviderSessions: 15,
    managedRuntimeRestarts: 5,
    checkpointsPerRun: 3,
    totalCheckpoints: 15,
    agentCheckpointBoundariesPerRun: 2,
    maximumCheckpointToolAttemptsPerPressureBoundary: 2,
    totalCheckpointToolCorrections: 0,
    distinctCheckpointPayloadsPerRun: 3,
    consecutiveCheckpointPayloadReplaysEveryRun: 0,
    exactLineageEveryRun: true,
    completedWorkRepeated: false,
    unknownSideEffectReconciledBeforeRetryEveryRun: true,
    terminalNotificationsPerRun: ["question", "submission"],
    ownedShutdownEveryRun: true,
    cleanResetReceipts: 5,
  });
});

test("rejects an invalid receipt and stops before the next run", async () => {
  const runs = [];
  await assert.rejects(
    runWorkingSetRepetition({
      repetitions: 5,
      runAcceptance: async (run) => {
        runs.push(run);
        return run === 2
          ? { ...validReceipt(), completedWorkRepeated: true }
          : validReceipt();
      },
    }),
    (error) => {
      assert.equal(
        error.message,
        "P10_WORKING_SET_REPETITION_RECEIPT_INVALID",
      );
      assert.equal(error.failedRun, 2);
      assert.equal(error.completedRuns, 1);
      return true;
    },
  );
  assert.deepEqual(runs, [1, 2]);
});

test("rejects receipts from different installed models", async () => {
  await assert.rejects(
    runWorkingSetRepetition({
      repetitions: 2,
      runAcceptance: async (run) => ({
        ...validReceipt(),
        modelId: run === 1 ? "fixture-32k" : "other-fixture-32k",
      }),
    }),
    { message: "P10_WORKING_SET_REPETITION_RECEIPT_INVALID" },
  );
});

/** Builds a valid working-set receipt for repetition tests. */ function validReceipt() {
  return {
    schemaVersion: "orchestra.p10-working-set-local-model-acceptance.v1",
    result: "passed",
    modelId: "fixture-32k",
    contextWindowTokens: 32_768,
    providerSessions: 3,
    forcedContextPressure: true,
    managedRuntimeRestarts: 1,
    checkpoints: 3,
    agentCheckpointBoundaries: 2,
    checkpointToolCorrections: 0,
    distinctCheckpointPayloads: 3,
    consecutiveCheckpointPayloadReplays: 0,
    exactLineage: true,
    completedWorkRepeated: false,
    unknownSideEffectReconciledBeforeRetry: true,
    terminalNotifications: ["question", "submission"],
    ownedShutdown: true,
  };
}
