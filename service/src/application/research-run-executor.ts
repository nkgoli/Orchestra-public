/** ADR-354: no automatic path starts a turn for a paused or stopped research run; a run starts when its Task first runs. */
import type { ResearchSpecification } from "../domain/index.js";
import { ExecutionFailureError, type ManagedWorkExecutorPort } from "../ports/index.js";
import type { ResearchRunAuthority, ResearchRunService } from "./research-run-service.js";

/** The typed refusal no automatic layer retries; the human's Resume or Finish starts the owner again. */
export const RESEARCH_RUN_PAUSED = "RESEARCH_RUN_PAUSED";

/** Admits one research Task's turn. */
export interface ResearchRunGate {
  /** Refuses a paused or stopped run; starts the run on its Task's first turn. Tasks without a run specification pass. */
  admit(input: { readonly projectId: string; readonly taskId: string; readonly research?: ResearchSpecification }): Promise<void>;
}

/** The gate over the run service: a run's state decides, never the executor. */
export function researchRunGate(runs: Pick<ResearchRunService, "read" | "ensureStarted">, tenantId: string,
  authority: (projectId: string, taskId: string) => ResearchRunAuthority,
  onStarted?: (scope: { readonly projectId: string; readonly taskId: string }) => void): ResearchRunGate {
  return {
    async admit({ projectId, taskId, research }) {
      if (research === undefined) return;
      const scope = { tenantId, projectId, taskId };
      let run = await runs.read(scope);
      if (run === undefined) {
        run = await runs.ensureStarted(scope, research, authority(projectId, taskId));
        onStarted?.({ projectId, taskId });
      }
      if (run.status !== "running") {
        throw new ExecutionFailureError({ version: 1, cause: RESEARCH_RUN_PAUSED, stage: "admission", effect: "notStarted", recovery: "none", identity: { taskId } });
      }
    },
  };
}

/**
 * Wrap an executor so execute, continue and recover pass the research gate first. The retry
 * preflight and every other member are forwarded unchanged, bound to the original executor.
 */
export function withResearchRuns<T extends ManagedWorkExecutorPort>(executor: T, gate: ResearchRunGate): T {
  const guarded: Partial<ManagedWorkExecutorPort> = {
    execute: async (input) => {
      const research = input.taskContext?.executionContract?.research;
      await gate.admit({ projectId: input.projectId, taskId: input.workItemId, ...(research === undefined ? {} : { research }) });
      return executor.execute(input);
    },
    ...(executor.continue === undefined ? {} : {
      continue: async (input: Parameters<NonNullable<ManagedWorkExecutorPort["continue"]>>[0]) => {
        const research = input.workItem.executionContract?.research;
        await gate.admit({ projectId: input.projectId, taskId: input.workItemId, ...(research === undefined ? {} : { research }) });
        return executor.continue!(input);
      },
    }),
    ...(executor.recover === undefined ? {} : {
      recover: async (input: Parameters<NonNullable<ManagedWorkExecutorPort["recover"]>>[0]) => {
        const research = input.workItem.executionContract?.research;
        await gate.admit({ projectId: input.projectId, taskId: input.workItem.id, ...(research === undefined ? {} : { research }) });
        return executor.recover!(input);
      },
    }),
  };
  return new Proxy(executor, {
    get(target, property) {
      if (typeof property === "string" && Object.hasOwn(guarded, property)) return guarded[property as keyof ManagedWorkExecutorPort];
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
