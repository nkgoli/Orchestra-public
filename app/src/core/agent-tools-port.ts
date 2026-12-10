/** ADR-346/P10TOOLCALLS-01: the human's view and change of which of the agents' own MCP servers a project blocks. */
import type { ProjectAgentToolsView } from "@orchestra/schemas/wire/agent-tools";
export type { ProjectAgentToolsView } from "@orchestra/schemas/wire/agent-tools";

export interface ProjectAgentToolsClientPort {
  /** Read the servers the project's agents used and the ones it blocks. */
  load(projectId: string, signal?: AbortSignal): Promise<ProjectAgentToolsView>;
  /** Replace the blocked list under the record version. */
  save(projectId: string, expectedVersion: number, blocked: readonly string[]): Promise<ProjectAgentToolsView>;
}
