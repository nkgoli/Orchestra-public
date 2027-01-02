/**
 * ADR-394: the optional Orchestra tool groups a Task's subagent sees. The MCP server registers the tools every Task uses and
 * adds these groups only for the Tasks that need them; visibility never grants authority, which the bridge checks on every call.
 */
import { featureBoardGroup, projectDesignCitations } from "../../application/index.js";
import type { CodingAgentResolvedTaskContext, ManagedWorkTaskContext } from "../../ports/index.js";

/** The environment variable that names a Task's groups for its runtime host and MCP server. */
export const TASK_TOOL_GROUPS_ENV = "ORCHESTRA_AGENT_TASK_TOOLS";

export type TaskToolGroup = "design" | "sharedhtml" | "research" | "deliberation" | "collaboration" | "image" | "review" | "selfcheck" | "board";

/**
 * The groups this Task needs: design writes for a design Task or one whose words cite a design (Designs/<name>), the research
 * step for a research run, deliberation and peer collaboration with their grants, and image generation when it may deliver files.
 * ADR-397: notify_completion's review report reaches only a review Task, and its self-check report only a human-directed Task.
 * Either record of the contract adds a group, so a Task never loses a tool or field its contract grants.
 */
export function taskToolGroups(task: ManagedWorkTaskContext, resolved?: CodingAgentResolvedTaskContext): readonly TaskToolGroup[] {
  const contracts = [task.executionContract, task.managerTask];
  const words = [task.outcomeRef, ...contracts.map((contract) => JSON.stringify(contract ?? null)), JSON.stringify(resolved ?? null)];
  const design = task.scope.workKind === "design" || task.managerTask?.kind === "design" || (task.designs?.length ?? 0) > 0
    || projectDesignCitations(words).length > 0;
  return [
    ...(featureBoardGroup(task) ? ["board" as const] : []),
    ...(design ? ["design" as const] : []),
    // A citation enables the authoring tools too. Keep them available, but let
    // implementation Tasks read repeated screen markup once per response.
    ...(design && task.scope.workKind === "implementation" && task.managerTask?.kind !== "design"
      ? ["sharedhtml" as const] : []),
    ...(task.research !== undefined || contracts.some((contract) => contract?.research !== undefined) ? ["research" as const] : []),
    ...(contracts.some((contract) => contract?.deliberation !== undefined) ? ["deliberation" as const] : []),
    ...(contracts.some((contract) => contract?.deliberation?.technicalCollaboration === true) ? ["collaboration" as const] : []),
    // The bridge refuses images to an evidence-only Task, so its subagent does not see the tool.
    ...(task.executionContract?.artifactPolicy === "evidenceOnly" ? [] : ["image" as const]),
    ...(contracts.some((contract) => contract?.reviewTask !== undefined) ? ["review" as const] : []),
    ...(contracts.some((contract) => contract?.humanDirection !== undefined) ? ["selfcheck" as const] : []),
  ];
}

/** The variable's value: the groups joined by commas, or none. */
export function taskToolGroupsValue(groups: readonly TaskToolGroup[]): string {
  return groups.length === 0 ? "none" : groups.join(",");
}
