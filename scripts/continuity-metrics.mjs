import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

// Keep the output vocabulary closed even if a log contains unexpected fields or labels.
const stagesAllowed = new Set([
  "reviewSubject", "resolveExecutor", "loadTeam", "waitForRuntime", "recheckTeam", "checkProvider",
  "retireExecutor", "allocateWorkspace", "checkRepositoryBinding", "readRecovery", "readWorkspaceWriter",
  "readFollowupOutput", "readReviewOutput", "createParent", "validateGitContract", "allocateGitWorkspace",
  "readOutputRevision", "prepareOutputStaging", "resolveCloneSource", "cloneRepository", "checkoutRevision",
  "applyPatch", "createWorkspace", "materializeFiles", "verifyOutput", "bindOutput", "installInstructions",
  "installSkills", "restoreLease", "recoverGitWorkspace", "copyWorkspace", "copyOutput", "makeOutputWritable",
  "gitTaskLock", "gitReadBinding", "gitVerifyAttempt", "gitValidateBase", "gitRecoverAttempt", "gitSharedLock",
  "gitJoinSharedCheckout", "gitAdoptChainCheckout", "gitReadWorkspace", "gitWaitForMaintenance",
  "gitRestoreArchivedWorkspace", "gitVerifyRetainedCheckout", "gitCreateIntent", "gitTransferBase", "gitRegisterWorktree",
  "gitListFiles", "gitReadTree", "gitPrepareDirectories", "gitMaterializeFiles", "gitInstallIndex",
  "gitCleanupScratch", "gitSaveWorkspace", "gitResolveSubmissionBase", "gitSaveAttempt",
].map(name => "workspacePreparation:" + name));
const validDuration = value => Number.isFinite(value) && value >= 0;

export function distribution(samples) {
  const sorted = samples.filter(validDuration).sort((left, right) => left - right);
  const at = fraction => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(3));
  return sorted.length === 0 ? { count: 0 } : { count: sorted.length, median: at(0.5), p95: at(0.95) };
}

export async function* projectRecords(directory, projectId, since) {
  for (const name of await readdir(directory)) {
    if (!/^sidecar\.jsonl(?:\.\d+)?$/u.test(name)) continue;
    const lines = createInterface({ input: createReadStream(join(directory, name)), crlfDelay: Infinity });
    for await (const line of lines) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.projectId === projectId && typeof record.observedAt === "string" && Date.parse(record.observedAt) >= since) yield record;
    }
  }
}

export async function runtimeMetrics(records) {
  const reads = [], assignments = [], firstActivity = [], promptBytes = [], tokens = [];
  const delivery = new Map(), activity = new Map(), stages = new Map(), turns = new Map(), seen = new Set();
  const checkout = new Map();
  let failedCalls = 0, failedStages = 0, completedTurns = 0, failedTurns = 0;
  for await (const record of records) {
    const { diagnosticId, code, stage, durationMs, counters, attemptId, workItemId, correlationId } = record;
    if (diagnosticId && seen.has(diagnosticId)) continue;
    if (diagnosticId) seen.add(diagnosticId);
    const key = attemptId && workItemId ? JSON.stringify([workItemId, attemptId]) : undefined;
    if (code === "MANAGER_JIRA_ASSIGNMENT_DELIVERED" && validDuration(durationMs)) {
      assignments.push(durationMs);
      if (key) delivery.set(key, durationMs);
    }
    if (code === "TASK_FIRST_RUNTIME_ACTIVITY" && validDuration(durationMs)) {
      firstActivity.push(durationMs);
      if (key) activity.set(key, durationMs);
    }
    if (code === "TASK_WORKSPACE_PREPARATION_STAGE" && record.outcome === "failed") failedStages++;
    if (code === "TASK_WORKSPACE_PREPARATION_STAGE" && record.outcome === "succeeded" &&
        stagesAllowed.has(stage)) {
      if (!stages.has(stage)) stages.set(stage, []);
      stages.get(stage).push(durationMs);
      const fields = stage === "workspacePreparation:gitPrepareDirectories" ? ["directories", "levels", "directoriesCreated"]
        : stage === "workspacePreparation:gitMaterializeFiles" ? ["files", "batches", "checkoutIndexMs", "copyFilesMs"] : [];
      for (const field of fields) {
        if (!validDuration(counters?.[field])) continue;
        if (!checkout.has(field)) checkout.set(field, []);
        checkout.get(field).push(counters[field]);
      }
    }
    if (code === "MANAGER_TURN_COMPLETED") {
      completedTurns++;
      promptBytes.push(counters?.promptBytes);
      tokens.push(counters?.providerInputTokens);
    }
    if (code === "MANAGER_TURN_PROCESS_FAILED" || code === "MANAGER_TURN_COMPLETION_FAILED" || code === "MANAGER_TURN_PREPARATION_FAILED") failedTurns++;
    if (code === "MANAGER_MCP_CALL_REJECTED" || code === "MANAGER_MCP_CALL_FAILED") failedCalls++;
    if (code === "MANAGER_MCP_CALL_COMPLETED" && ["get_work", "list_work", "read_project_context", "get_project_context"].includes(stage)) {
      reads.push(durationMs);
      if (correlationId) turns.set(correlationId, (turns.get(correlationId) ?? 0) + 1);
    }
  }
  const paired = [...delivery].flatMap(([key, value]) => activity.has(key) ? [value + activity.get(key)] : []);
  return {
    completedTurns, failedTurns, failedCalls, failedStages, successfulStatusReadMs: distribution(reads),
    statusReadsPerReadingTurn: distribution([...turns.values()]), promptBytes: distribution(promptBytes),
    providerInputTokens: distribution(tokens), assignmentMs: distribution(assignments),
    deliveredToFirstActivityMs: distribution(firstActivity),
    assignmentThroughFirstActivityMs: distribution(paired),
    assignmentsWithoutPair: assignments.length - paired.length, activitiesWithoutPair: firstActivity.length - paired.length,
    workspaceStageMs: Object.fromEntries([...stages].map(([name, values]) => [name, distribution(values)])),
    checkoutCounters: Object.fromEntries([...checkout].map(([name, values]) => [name, distribution(values)])),
  };
}
