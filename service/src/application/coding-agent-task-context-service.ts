/** Resolves exact Task-linked requirement bodies from immutable bindings. Current accepted successors and ambient conversation context cannot replace the bound source version. */
import type { PlanVersionRecord } from "../domain/index.js";
import type {
  CodingAgentResolvedTaskContext,
  CodingAgentTaskContextPort,
  ManagedWorkTaskContext,
  ManagerTurnDecision,
} from "../ports/index.js";
import type { ManagerHierarchyCommandJournalService } from "./manager-hierarchy-command-journal-service.js";
import { RequirementSetNotFoundError, type RequirementSetService } from "./requirement-set-service.js";

/** Provides read-only source records and deterministic identities for verifying direct-command requirement bindings. */
interface Dependencies {
  readonly hierarchyJournal: Pick<ManagerHierarchyCommandJournalService, "completed">;
  readonly requirementSets: Pick<RequirementSetService, "load">;
  readonly digest: (value: string) => string;
  readonly uuid: (scope: string) => string;
}

/**
 * REQ-106/110/111: deliver exact linked Requirement bodies, never inferred Task
 * instructions or ambient project context. Existing command/Requirement Set
 * records remain authoritative; this read-only view introduces no stored schema.
 */
export class CodingAgentTaskContextService implements CodingAgentTaskContextPort {
  readonly #dependencies: Dependencies;

  /** Retains source lookup and identity ports without creating new requirement state. */
  constructor(dependencies: Dependencies) {
    this.#dependencies = dependencies;
  }

  /** Verifies the Task/Plan binding and exact requirement-key set, then adds only uniquely resolved linked bodies. */
  async resolve(
    task: ManagedWorkTaskContext,
    plan: PlanVersionRecord,
    context: CodingAgentResolvedTaskContext,
  ): Promise<CodingAgentResolvedTaskContext> {
    const binding = plan.requirementSetBinding;
    const planTask = plan.content.tasks.find(({ taskId }) => taskId === task.scope.taskId);
    if (binding.tenantId !== task.scope.tenantId || binding.projectId !== task.scope.projectId ||
        plan.id !== task.scope.planVersionId || planTask === undefined) {
      throw new Error("TASK_REQUIREMENT_BINDING_MISMATCH");
    }

    /** Accepts bare keys or references prefixed by this exact requirement version; a foreign or nested fragment links nothing. */
    const keyOf = (ref: string): string | undefined => {
      if (!ref.includes("#")) return ref;
      const prefix = `${binding.requirementSetVersionId}#`;
      if (!ref.startsWith(prefix) || ref.slice(prefix.length).includes("#")) return undefined;
      return ref.slice(prefix.length);
    };
    // ADR-336: links that do not resolve exactly no longer stop the Task. It starts with the requirements
    // that do, plus a line naming each one left out. No other source or accepted successor ever stands in for
    // one.
    const unmatched = new Set<string>();
    const keys: string[] = [];
    for (const ref of task.requirementRefs) {
      const key = keyOf(ref);
      if (key === undefined || !planTask.requirementKeys.includes(key)) unmatched.add(key ?? ref);
      else if (!keys.includes(key)) keys.push(key);
    }
    for (const key of planTask.requirementKeys) if (!keys.includes(key)) unmatched.add(key);
    if (keys.length === 0 && unmatched.size === 0) return { ...context, requirements: [] };
    let records: readonly { key: string; text: string }[] = [];
    if (keys.length > 0) {
      try {
        records = await this.#requirements(plan);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "TASK_REQUIREMENT_SOURCE_UNAVAILABLE") throw error;
      }
    }
    const requirements = keys.flatMap((key) => {
      const matches = records.filter((record) => record.key === key);
      if (matches.length !== 1) { unmatched.add(key); return []; }
      return [`${binding.requirementSetVersionId}#${key}: ${matches[0]!.text}`];
    });
    return { ...context, requirements: unmatched.size === 0 ? requirements
      : [...requirements, `Not available: ${[...unmatched].join(", ")}. These requirement links did not resolve to the accepted plan's requirements; continue with the ones above and ask if one is needed.`] };
  }

  /** Recovers requirements from the matching completed direct command only after deterministic IDs, ordinal and content hash agree. */
  async #directRequirements(plan: PlanVersionRecord): Promise<readonly { key: string; text: string }[]> {
    const binding = plan.requirementSetBinding;
    const commands = await this.#dependencies.hierarchyJournal.completed(binding);
    for (const state of commands) {
      const command = state.command;
      if (state.projectId !== binding.projectId || command.tenantId !== binding.tenantId ||
          command.projectId !== binding.projectId || typeof command.sourceMessageId !== "string") continue;
      const decision = command.decision as ManagerTurnDecision | undefined;
      if (decision?.kind !== "projectWork") continue;

      /** Reconstructs the command's original scoped identities instead of accepting a nearby plan or requirement record. */
      const identity = (kind: string, ...scope: string[]) => this.#dependencies.uuid(
        JSON.stringify(["orchestra", kind, binding.tenantId, binding.projectId, ...scope]),
      );
      const journeyId = `journey:${identity("journey", command.sourceMessageId)}`;
      if (plan.id !== `plan:${identity("plan", journeyId)}` ||
          binding.requirementSetId !== `requirements:${identity("requirements", journeyId)}` ||
          binding.requirementSetVersionId !== `requirements-version:${identity("requirements-version", journeyId)}`) continue;
      if (binding.requirementSetOrdinal !== 1 || binding.requirementSetContentHash !==
          `sha256:${this.#dependencies.digest(JSON.stringify(decision.requirements))}`) {
        throw new Error("TASK_REQUIREMENT_BINDING_MISMATCH");
      }
      return decision.requirements.requirements.map(({ clientRef, text }) => ({ key: clientRef, text }));
    }
    throw new Error("TASK_REQUIREMENT_SOURCE_UNAVAILABLE");
  }

  /** Loads the bound accepted or superseded version; only an absent aggregate permits exact direct-command recovery. */
  async #requirements(plan: PlanVersionRecord): Promise<readonly { key: string; text: string }[]> {
    const binding = plan.requirementSetBinding;
    let state;
    try {
      state = await this.#dependencies.requirementSets.load(binding.tenantId, binding.requirementSetId);
    } catch (error) {
      // P10CTX-09/REQ-111: later Tasks/Features change their construction template,
      // not their immutable source binding. Only an absent aggregate permits the
      // exact completed direct command to prove that binding; all other failures
      // propagate without substituting another source or an accepted successor.
      if (error instanceof RequirementSetNotFoundError) return this.#directRequirements(plan);
      throw error;
    }
    if (state.id !== binding.requirementSetId || state.tenantId !== binding.tenantId ||
        state.projectId !== binding.projectId) throw new Error("TASK_REQUIREMENT_BINDING_MISMATCH");
    const version = state.versions.find(({ id }) => id === binding.requirementSetVersionId);
    const standing = state.standings.find(({ versionId }) => versionId === binding.requirementSetVersionId);
    if (version === undefined || standing === undefined ||
        (standing.lifecycle !== "accepted" && standing.lifecycle !== "superseded")) {
      throw new Error("TASK_REQUIREMENT_SOURCE_UNAVAILABLE");
    }
    if (version.ordinal !== binding.requirementSetOrdinal || version.contentHash !== binding.requirementSetContentHash) {
      throw new Error("TASK_REQUIREMENT_BINDING_MISMATCH");
    }
    // An accepted successor never substitutes for the Task's immutable version.
    // Dispatch/replan authority belongs to the existing command boundary.
    return [...version.content.functionalRequirements, ...version.content.nonfunctionalRequirements];
  }
}
