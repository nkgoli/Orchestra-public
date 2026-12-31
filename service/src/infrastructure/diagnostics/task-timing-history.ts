/** A small share of sidecar storage keeps Task timing facts independent of unrelated trace traffic.
 * Only validated observations reach this writer. Nothing here opens a project or authorizes work. */
import { WORKSPACE_PREPARATION_STAGES } from "../../application/index.js";
import type { DiagnosticQuery, DiagnosticQueryOutcome, DiagnosticTraceQueryPort } from "../../ports/index.js";
import type { DiagnosticRecordV1 } from "./diagnostic-record.js";
import { DiagnosticSegmentStore, MAX_CLOSED_GENERATIONS, MAX_RECORD_AGE_MS, MAX_SEGMENT_AGE_MS,
  type SegmentStoreOptions } from "./diagnostic-segment-store.js";
import { DiagnosticTraceReader } from "./diagnostic-trace-reader.js";

const timingCodes = ["TASK_HELPER_TURN", "TASK_WORKSPACE_PREPARATION_STAGE", "ACP_TURN_TIMING", "ACP_TOOL_TIMING", "ACP_TOOL_GROUP"];
const dispatchCodes = new Set(["MANAGER_JIRA_ASSIGNMENT_DELIVERED", "TASK_FIRST_RUNTIME_ACTIVITY", "TASK_FIRST_VISIBLE_OUTPUT", "TASK_RESUMED_RUNTIME_ACTIVITY"]);
const workspaceStages = new Set(WORKSPACE_PREPARATION_STAGES.map(stage => "workspacePreparation:" + stage));
const turnCounters = ["outputMs", "reasoningMs", "toolWaitMs", "permissionWaitMs", "quietMs", "providerWaitMs", "firstActivityMs", "firstOutputMs", "firstToolMs",
  "outputEvents", "reasoningEvents", "tools", "permissions"];
const profileCounters = ["toolOpenMs", "foregroundMs", "backgroundMs", "unresolvedMs", "parallelMs", "unfinished",
  "oldestOpenMs", "peakTools", "backgroundCalls", "trackedCalls"];
const groupCounters = ["calls", "activeMs", "longestMs", "failed", "unfinished", "backgroundCalls"];
const groupNames = new Set(["browser", "blender", "build", "verification", "shell", "files", "orchestra", "mcp", "other"]);
const helperModes = new Set(["analyze", "implement", "investigate"]);

/** Keep attempt identity only on dispatch pairs. No correlation, host or session metadata. */
function measurement(record: DiagnosticRecordV1): string | undefined {
  const { code, projectId, workItemId, outcome, durationMs, diagnosticId, component, schemaVersion, severity, observedAt } = record;
  if (!projectId || !workItemId || (!timingCodes.includes(code) && !dispatchCodes.has(code))) return undefined;
  const base = { schemaVersion, component, severity, code, observedAt, diagnosticId, projectId, workItemId, outcome, durationMs };
  if (code === "TASK_HELPER_TURN") {
    const { operationId, runId, stage } = record;
    if (!operationId || !runId || !stage || !helperModes.has(stage)) return undefined;
    return JSON.stringify({ ...base, operationId, runId, stage });
  }
  if (durationMs === undefined) return undefined;
  if (dispatchCodes.has(code)) {
    const assignmentGeneration = record.assignmentGeneration;
    return record.attemptId ? JSON.stringify({ ...base, attemptId: record.attemptId,
      ...(assignmentGeneration && /^\d+$/u.test(assignmentGeneration) ? { assignmentGeneration } : {}) }) : undefined;
  }
  const select = (keys: readonly string[]) => Object.fromEntries(keys.map(key => [key, record.counters?.[key]]));
  if (code === "TASK_WORKSPACE_PREPARATION_STAGE") {
    if (outcome !== "succeeded" && outcome !== "failed") return undefined;
    const stage = record.stage && workspaceStages.has(record.stage) ? record.stage : undefined;
    const counters = stage === "workspacePreparation:gitPrepareDirectories" ? select(["directories", "levels", "directoriesCreated"])
      : stage === "workspacePreparation:gitMaterializeFiles" ? select(["files", "batches", "checkoutIndexMs", "copyFilesMs"]) : undefined;
    return JSON.stringify({ ...base, stage, counters });
  }
  // A fresh, opaque turn ID joins out-of-order profile fragments without
  // retaining command names, arguments, call IDs, host or session metadata.
  const { runtimeTurnId, stage } = record;
  if (code === "ACP_TOOL_TIMING" || code === "ACP_TOOL_GROUP") {
    if (!runtimeTurnId || !stage || (code === "ACP_TOOL_TIMING" ? stage !== "toolTiming" : !groupNames.has(stage))) return undefined;
    return JSON.stringify({ ...base, runtimeTurnId, stage, counters: select(code === "ACP_TOOL_TIMING" ? profileCounters : groupCounters) });
  }
  const reasonCode = record.reasonCode;
  const timeout = reasonCode === "MODEL_IDLE_TIMEOUT" || reasonCode === "SHELL_TOOL_TIMEOUT" || reasonCode === "COMPACTION_TIMEOUT";
  return JSON.stringify({ ...base, runtimeTurnId, ...(timeout ? { reasonCode } : {}), counters: select(turnCounters) });
}

export class TaskTimingHistory implements DiagnosticTraceQueryPort {
  readonly #writer: DiagnosticSegmentStore;
  readonly #reader: DiagnosticTraceReader;
  readonly #clock: SegmentStoreOptions["clock"];
  readonly #retentionMs: number;
  readonly #batchLimit: number;
  #queued = "";
  #queuedBytes = 0;
  #writes = Promise.resolve();
  #lastLoss = -Infinity;

  constructor(options: SegmentStoreOptions & { readonly writerQuotaBytes: number }) {
    this.#clock = options.clock;
    this.#retentionMs = options.maxRecordAgeMs ?? MAX_RECORD_AGE_MS;
    const generations = options.maxClosedGenerations ?? MAX_CLOSED_GENERATIONS;
    const maxSegmentBytes = Math.floor(options.writerQuotaBytes / (generations + 1));
    this.#batchLimit = maxSegmentBytes;
    this.#writer = new DiagnosticSegmentStore({ ...options, maxSegmentBytes,
      maxSegmentAgeMs: Math.min(MAX_SEGMENT_AGE_MS, this.#retentionMs) });
    this.#reader = new DiagnosticTraceReader({ logDirectory: options.logDirectory, namespaces: ["sidecar"] });
  }

  /** Never await this secondary I/O on the diagnostic path. Keep at most one segment
   * in flight and one queued, coalescing bursts of nested workspace measurements. */
  capture(record: DiagnosticRecordV1): void {
    const observation = measurement(record);
    if (!observation) return;
    const bytes = Buffer.byteLength(observation) + 1;
    if (this.#queuedBytes + bytes > this.#batchLimit) {
      this.#lastLoss = Date.parse(record.observedAt);
      return;
    }
    this.#queued += observation + "\n";
    this.#queuedBytes += bytes;
    if (this.#queuedBytes !== bytes) return;
    this.#writes = this.#writes.then(async () => {
      const batch = this.#queued;
      this.#queued = "";
      this.#queuedBytes = 0;
      try {
        if ((await this.#writer.append(batch)).stored) return;
      } catch { /* Optional history cannot fail an ordinary trace write. */ }
      this.#lastLoss = Date.parse(record.observedAt);
    });
  }

  /** Read only the requested Task. Apply age at read time even if no append has rotated an idle segment. */
  async query({ projectId, workItemId, limit }: DiagnosticQuery): Promise<DiagnosticQueryOutcome> {
    if (!projectId || !workItemId) return { status: "unavailable", reasonCode: "DIAGNOSTIC_RECORD_UNAVAILABLE" };
    await this.#writes;
    const cutoff = Date.parse(this.#clock.now()) - this.#retentionMs;
    const page = await this.#reader.query({ projectId, workItemId, component: "sidecar", recentTaskCodes: timingCodes,
      from: new Date(cutoff).toISOString(), limit: limit ?? 500 });
    return page.status === "ok" && this.#lastLoss >= cutoff ? { ...page, truncatedScan: true } : page;
  }
}
