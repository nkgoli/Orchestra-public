import { PROJECT_GIT_PREPARATION_STAGES, type OperationalDiagnosticsPort } from "../ports/index.js";

/** One closed vocabulary for producers and the retained timing projection. */
export const WORKSPACE_PREPARATION_STAGES = [
  "reviewSubject", "resolveExecutor", "loadTeam", "waitForRuntime", "recheckTeam",
  "checkProvider", "retireExecutor", "allocateWorkspace", "checkRepositoryBinding", "readRecovery",
  "readWorkspaceWriter", "readFollowupOutput", "readReviewOutput", "createParent", "validateGitContract",
  "allocateGitWorkspace", "readOutputRevision", "prepareOutputStaging", "resolveCloneSource", "cloneRepository",
  "checkoutRevision", "applyPatch", "createWorkspace", "materializeFiles", "verifyOutput",
  "bindOutput", "installInstructions", "installSkills", "restoreLease", "recoverGitWorkspace",
  "copyWorkspace", "copyOutput", "makeOutputWritable", "validateExecutionAuthority", "restoreExecution",
  "readExecutionRecovery", "prepareExecution", "readPredecessorOutcomes", "materializeInputs", "materializeReviewedAssets", "restoreWorkingSet",
  "observeHandoffInputs", "observeSourceKnowledge", "resolveTaskContext", "resolveReviewSubject", "provisionBridge", "refreshBridge",
  ...PROJECT_GIT_PREPARATION_STAGES,
] as const;
type WorkspacePreparationStage = typeof WORKSPACE_PREPARATION_STAGES[number];

/** Trace only reached steps. Observers and clocks are best effort and never gate the underlying work. */
export function taskWorkspacePreparationTiming(diagnostics: OperationalDiagnosticsPort | undefined, now: () => string,
  input: { readonly projectId: string; readonly workItemId: string; readonly journeyId?: string; readonly attemptId?: string;
    readonly assignmentGeneration?: number }) {
  function observe(stage: WorkspacePreparationStage, outcome: "started" | "succeeded" | "failed", durationMs?: number,
    counters?: Readonly<Record<string, number>>): void {
    try {
      void diagnostics?.record({ code: "TASK_WORKSPACE_PREPARATION_STAGE", subsystem: "runtime",
        severity: outcome === "failed" ? "warning" : "info", stage: `workspacePreparation:${stage}`, outcome,
        projectId: input.projectId, workItemId: input.workItemId, operationId: input.workItemId,
        ...(input.journeyId === undefined ? {} : { correlationId: input.journeyId }),
        ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
        ...(input.assignmentGeneration === undefined ? {} : { assignmentGeneration: String(input.assignmentGeneration) }),
        ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs: Math.max(0, durationMs) } : {}),
        ...(counters === undefined ? {} : { counters }),
      }).catch(() => undefined);
    } catch { /* A synchronous sink failure cannot affect workspace custody. */ }
  }
  function clock(): number {
    try { return Date.parse(now()); } catch { return NaN; }
  }
  async function step<T>(stage: WorkspacePreparationStage, work: () => Promise<T>): Promise<T> {
    if (!diagnostics) return work();
    const start = clock();
    observe(stage, "started");
    try {
      const value = await work();
      observe(stage, "succeeded", clock() - start);
      return value;
    } catch (error) {
      observe(stage, "failed", clock() - start);
      throw error;
    }
  }
  return { observe, step };
}
