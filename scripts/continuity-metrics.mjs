/** Aggregate content-free project diagnostics and replay settled-request coverage for continuity benchmarks. */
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
  "validateExecutionAuthority", "restoreExecution", "readExecutionRecovery", "prepareExecution",
  "readPredecessorOutcomes", "materializeInputs", "restoreWorkingSet", "observeHandoffInputs",
  "resolveTaskContext", "resolveReviewSubject", "provisionBridge", "refreshBridge",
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

// Replay actual request boundaries, never arbitrary batches. A reopened, failed, or incomplete request is not a clean join.
export function settledSamples(items) {
  const groups = Map.groupBy(items.filter(item => item.level === "task" && item.request?.requestId), item => item.request.requestId);
  return [...groups.values()].filter(group => group.every(item => item.state === "CLOSED" && !item.reconciliationRequired &&
    ["COMPLETED", "FIXED", "VERIFIED"].includes(item.latestResolution?.code) && item.submissions?.at(-1)?.id &&
    item.submissions.at(-1).submittedAt)).map(group => ({
    group, at: group.map(item => item.submissions.at(-1).submittedAt).sort().at(-1),
  })).sort((left, right) => right.at.localeCompare(left.at)).slice(0, 10).map(({ group }) => group);
}

// A summary may be enough to answer the human. It is not necessarily the exact submission coordinate.
export function settledCoverage(group, overview) {
  let excerpts = 0;
  const missing = [];
  for (const item of group) {
    const matches = row => row.id === item.id && row.version === item.version;
    const latest = item.submissions.at(-1);
    const submitted = overview.taskEvents?.items.find(matches)?.submission;
    const summary = submitted?.summary ?? overview.recentResults?.find(matches)?.report;
    if (summary && latest.summary.startsWith(summary)) excerpts++;
    if (submitted?.id !== latest.id) missing.push(item);
  }
  return { excerpts, missing };
}

export async function* projectRecords(directory, projectId, since) {
  // Raw rows retain more detail. Read them first so a compact copy never replaces them.
  yield* recordsIn(directory, projectId, since);
  try { yield* recordsIn(join(directory, "task-timing"), projectId, since); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function* recordsIn(directory, projectId, since) {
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

/** Join the original assignment and public output intervals, never terminal timestamps or per-turn ACP offsets.
 * The first runtime activity may instead be a tool or permission request. Require exact, unambiguous attempt pairs. */
export function firstVisibleOutputTimings() {
  const attempts = new Map(), seen = new Set();
  let assignments = 0, outputs = 0;
  return {
    /** Accept raw or compact dispatch rows in any order. */
    observe({ code, diagnosticId, durationMs, projectId, workItemId, attemptId, assignmentGeneration }) {
      const delivery = code === "MANAGER_JIRA_ASSIGNMENT_DELIVERED";
      if ((!delivery && code !== "TASK_FIRST_VISIBLE_OUTPUT") || !Number.isSafeInteger(durationMs) || durationMs < 0) return;
      if (diagnosticId && seen.has(diagnosticId)) return;
      if (diagnosticId) seen.add(diagnosticId);
      if (delivery) assignments++;
      else outputs++;
      const coordinates = [projectId, workItemId, attemptId];
      if (!coordinates.every(value => typeof value === "string" && value.trim())) return;
      if (assignmentGeneration !== undefined && (typeof assignmentGeneration !== "string" || !/^\d+$/u.test(assignmentGeneration))) return;
      const key = JSON.stringify([...coordinates, assignmentGeneration]);
      const attempt = attempts.get(key) ?? {};
      const field = delivery ? "delivery" : "output";
      // Multiple distinct observations of a first event are ambiguous, even when the values happen to be equal.
      attempt[field] = attempt[field] === undefined ? durationMs : null;
      attempts.set(key, attempt);
    },
    /** Report missing pairs separately. Older builds did not record a public-output interval. */
    summary() {
      const visible = [], paired = [];
      let ambiguousVisibleOutputAttempts = 0;
      for (const { delivery, output } of attempts.values()) {
        if (delivery === null || output === null) ambiguousVisibleOutputAttempts++;
        if (!validDuration(output)) continue;
        visible.push(output);
        if (validDuration(delivery) && Number.isSafeInteger(delivery + output)) paired.push(delivery + output);
      }
      return { deliveredToFirstVisibleOutputMs: distribution(visible), assignmentThroughFirstVisibleOutputMs: distribution(paired),
        assignmentsWithoutVisibleOutput: assignments - paired.length, visibleOutputsWithoutAssignment: outputs - paired.length,
        ambiguousVisibleOutputAttempts };
    },
  };
}

/** Execution time is cumulative across calls. Parallel operations can overlap in wall time. */
function browserOperationTiming({ queue, execution }) {
  const sum = samples => samples.reduce((total, ms) => total + ms, 0);
  return {
    queueMs: { ...distribution(queue), cumulative: sum(queue) },
    executionMs: { ...distribution(execution), cumulative: sum(execution), over5s: execution.filter(ms => ms > 5_000).length },
  };
}

/** Count completed or failed browser dispatches once, with no arguments or free-form labels. */
export function browserTimings() {
  const categories = ["browserNavigation", "browserSnapshot", "browserScreenshot", "browserWait",
    "browserInspection", "browserScript", "browserInteraction", "browserOther",
    "devtoolsNavigation", "devtoolsSnapshot", "devtoolsScreenshot", "devtoolsWait", "devtoolsInspection",
    "devtoolsScript", "devtoolsInteraction", "devtoolsEmulation", "devtoolsPerformance", "devtoolsAudit", "devtoolsOther"];
  const groups = new Map(), seen = new Set();
  return {
    observe({ code, stage, instanceId, diagnosticId, counters }) {
      if (!["MCP_REQUEST_FINISHED", "MCP_REQUEST_FAILED"].includes(code) ||
          stage !== "tools_call" || !["bundled:playwright", "bundled:chrome-devtools"].includes(instanceId) ||
          !validDuration(counters?.queueMs) || !validDuration(counters?.executionMs)) return;
      const category = categories.filter(name => counters[name] === 1);
      // Reject mixed or mislabeled rows. Keep prior Playwright reports directly comparable.
      if (category.length !== 1 || !category[0].startsWith(instanceId === "bundled:playwright" ? "browser" : "devtools") ||
          (diagnosticId && seen.has(diagnosticId))) return;
      if (diagnosticId) seen.add(diagnosticId);
      const samples = groups.get(category[0]) ?? { queue: [], execution: [] };
      samples.queue.push(counters.queueMs);
      samples.execution.push(counters.executionMs);
      groups.set(category[0], samples);
    },
    summary() {
      return groups.size ? { browserTimings: Object.fromEntries([...groups].map(([operation, samples]) =>
        [operation, browserOperationTiming(samples)])) } : {};
    },
  };
}

/** Measure observed work and coverage without including private project identifiers or tool content. */
export async function runtimeMetrics(records) {
  const visibleOutput = firstVisibleOutputTimings(), browser = browserTimings();
  const reads = [], assignments = [], firstActivity = [], resumed = [], promptBytes = [], tokens = [];
  const delivery = new Map(), activity = new Map(), stages = new Map(), turns = new Map(), seen = new Set();
  const checkout = new Map();
  let repeatedActivitySignals = 0, failedCalls = 0, failedStages = 0, completedTurns = 0, failedTurns = 0, unchangedTaskReads = 0;
  for await (const record of records) {
    const { diagnosticId, code, stage, durationMs, counters, attemptId, workItemId, correlationId } = record;
    if (diagnosticId && seen.has(diagnosticId)) continue;
    if (diagnosticId) seen.add(diagnosticId);
    visibleOutput.observe(record);
    browser.observe(record);
    const key = attemptId && workItemId ? JSON.stringify([record.projectId, workItemId, attemptId]) : undefined;
    if (code === "MANAGER_JIRA_ASSIGNMENT_DELIVERED" && validDuration(durationMs)) {
      assignments.push(durationMs);
      if (key) delivery.set(key, durationMs);
    }
    if (code === "TASK_FIRST_RUNTIME_ACTIVITY" && validDuration(durationMs)) {
      // Older services timed every continuation from the original delivery.
      // Keep only the earliest signal for each exact attempt, even across rotated logs.
      if (!key) firstActivity.push(durationMs);
      else {
        if (activity.has(key)) repeatedActivitySignals++;
        activity.set(key, Math.min(activity.get(key) ?? Infinity, durationMs));
      }
    }
    if (code === "TASK_RESUMED_RUNTIME_ACTIVITY" && validDuration(durationMs)) resumed.push(durationMs);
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
    if (code === "MANAGER_MCP_STATUS_UNCHANGED" && stage === "get_work") unchangedTaskReads++;
    if (code === "MANAGER_MCP_CALL_COMPLETED" && ["get_work", "list_work", "read_project_context", "get_project_context"].includes(stage)) {
      reads.push(durationMs);
      if (correlationId) turns.set(correlationId, (turns.get(correlationId) ?? 0) + 1);
    }
  }
  for (const value of activity.values()) firstActivity.push(value);
  const paired = [...delivery].flatMap(([key, value]) => activity.has(key) ? [value + activity.get(key)] : []);
  return {
    completedTurns, failedTurns, failedCalls, failedStages, unchangedTaskReads, successfulStatusReadMs: distribution(reads),
    statusReadsPerReadingTurn: distribution([...turns.values()]), promptBytes: distribution(promptBytes),
    providerInputTokens: distribution(tokens), assignmentMs: distribution(assignments),
    deliveredToFirstActivityMs: distribution(firstActivity), repeatedActivitySignals,
    resumeToActivityMs: distribution(resumed),
    assignmentThroughFirstActivityMs: distribution(paired), ...visibleOutput.summary(), ...browser.summary(),
    assignmentsWithoutPair: assignments.length - paired.length, activitiesWithoutPair: firstActivity.length - paired.length,
    workspaceStageMs: Object.fromEntries([...stages].map(([name, values]) => [name, distribution(values)])),
    checkoutCounters: Object.fromEntries([...checkout].map(([name, values]) => [name, distribution(values)])),
  };
}
