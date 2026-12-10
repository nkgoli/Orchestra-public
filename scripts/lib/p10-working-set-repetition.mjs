/** Aggregate bounded repetitions of the working-set acceptance harness only after each receipt satisfies its recovery contract. */

const ACCEPTANCE_SCHEMA_VERSION =
  "orchestra.p10-working-set-local-model-acceptance.v1";

export const REPETITION_SCHEMA_VERSION =
  "orchestra.p10-working-set-local-model-repetition.v1";

/** Run one to five acceptance attempts with a stable model and context size, preserving the failed run number on error. */
export async function runWorkingSetRepetition({ repetitions, runAcceptance }) {
  if (
    !Number.isSafeInteger(repetitions) ||
    repetitions < 1 ||
    repetitions > 5 ||
    typeof runAcceptance !== "function"
  ) {
    throw new Error("P10_WORKING_SET_REPETITION_CONFIGURATION_INVALID");
  }

  let modelId;
  let contextWindowTokens;
  let totalProviderSessions = 0;
  let totalManagedRuntimeRestarts = 0;
  let totalCheckpoints = 0;
  let totalCheckpointToolCorrections = 0;

  for (let run = 1; run <= repetitions; run += 1) {
    try {
      const receipt = await runAcceptance(run);
      validateAcceptanceReceipt(receipt);

      if (
        (modelId !== undefined && receipt.modelId !== modelId) ||
        (contextWindowTokens !== undefined &&
          receipt.contextWindowTokens !== contextWindowTokens)
      ) {
        throw new Error("P10_WORKING_SET_REPETITION_RECEIPT_INVALID");
      }

      modelId ??= receipt.modelId;
      contextWindowTokens ??= receipt.contextWindowTokens;
      totalProviderSessions += receipt.providerSessions;
      totalManagedRuntimeRestarts += receipt.managedRuntimeRestarts;
      totalCheckpoints += receipt.checkpoints;
      totalCheckpointToolCorrections += receipt.checkpointToolCorrections;
    } catch (error) {
      throw repetitionRunError(error, run);
    }
  }

  return {
    schemaVersion: REPETITION_SCHEMA_VERSION,
    result: "passed",
    repetitions,
    modelId,
    contextWindowTokens,
    providerSessionsPerRun: 3,
    totalProviderSessions,
    managedRuntimeRestarts: totalManagedRuntimeRestarts,
    checkpointsPerRun: 3,
    totalCheckpoints,
    agentCheckpointBoundariesPerRun: 2,
    maximumCheckpointToolAttemptsPerPressureBoundary: 2,
    totalCheckpointToolCorrections,
    distinctCheckpointPayloadsPerRun: 3,
    consecutiveCheckpointPayloadReplaysEveryRun: 0,
    exactLineageEveryRun: true,
    completedWorkRepeated: false,
    unknownSideEffectReconciledBeforeRetryEveryRun: true,
    terminalNotificationsPerRun: ["question", "submission"],
    ownedShutdownEveryRun: true,
    cleanResetReceipts: repetitions,
  };
}

/** Expose a bounded reason code and completed-run count while retaining the original error as the cause. */
function repetitionRunError(error, failedRun) {
  const reasonCode =
    error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)
      ? error.message
      : "P10_WORKING_SET_REPETITION_FAILED";
  const result = new Error(reasonCode, { cause: error });
  result.failedRun = failedRun;
  result.completedRuns = failedRun - 1;
  return result;
}

/** Require the exact three-session pressure/restart evidence and terminal-report sequence claimed by an acceptance receipt. */
function validateAcceptanceReceipt(receipt) {
  if (
    receipt === null ||
    typeof receipt !== "object" ||
    Array.isArray(receipt) ||
    receipt.schemaVersion !== ACCEPTANCE_SCHEMA_VERSION ||
    receipt.result !== "passed" ||
    typeof receipt.modelId !== "string" ||
    receipt.modelId.trim().length === 0 ||
    receipt.contextWindowTokens !== 32_768 ||
    receipt.providerSessions !== 3 ||
    receipt.forcedContextPressure !== true ||
    receipt.managedRuntimeRestarts !== 1 ||
    receipt.checkpoints !== 3 ||
    receipt.agentCheckpointBoundaries !== 2 ||
    !Number.isSafeInteger(receipt.checkpointToolCorrections) ||
    receipt.checkpointToolCorrections < 0 ||
    receipt.checkpointToolCorrections > 3 ||
    receipt.distinctCheckpointPayloads !== 3 ||
    receipt.consecutiveCheckpointPayloadReplays !== 0 ||
    receipt.exactLineage !== true ||
    receipt.completedWorkRepeated !== false ||
    receipt.unknownSideEffectReconciledBeforeRetry !== true ||
    receipt.ownedShutdown !== true ||
    !Array.isArray(receipt.terminalNotifications) ||
    receipt.terminalNotifications.length !== 2 ||
    receipt.terminalNotifications[0] !== "question" ||
    receipt.terminalNotifications[1] !== "submission"
  ) {
    throw new Error("P10_WORKING_SET_REPETITION_RECEIPT_INVALID");
  }
}
