/** ADR-346: a scripted project blocked-servers record for UI tests. It keeps the version fence and typed refusals, never real servers. */

import type { ProjectAgentToolsClientPort, ProjectAgentToolsView } from "../../app/src/core/agent-tools-port.js";

/** Hold one project's view; a save under a stale version or with a scripted refusal is refused by its code. */
export class FakeProjectAgentTools implements ProjectAgentToolsClientPort {
  readonly loads: string[] = [];
  readonly saves: { projectId: string; expectedVersion: number; blocked: readonly string[] }[] = [];
  /** Refuse the next save with this code, as the service would. */
  refuseNext?: string;
  constructor(public view: ProjectAgentToolsView) {}

  /** Record the read and return a detached copy of the current view. */
  async load(projectId: string, signal?: AbortSignal): Promise<ProjectAgentToolsView> {
    this.loads.push(projectId);
    signal?.throwIfAborted();
    return structuredClone(this.view);
  }

  /** Record the change and apply it under the version fence. */
  async save(projectId: string, expectedVersion: number, blocked: readonly string[]): Promise<ProjectAgentToolsView> {
    this.saves.push({ projectId, expectedVersion, blocked: [...blocked] });
    const refusal = this.refuseNext;
    this.refuseNext = undefined;
    if (refusal !== undefined) throw new Error(refusal);
    if (expectedVersion !== this.view.version) throw new Error("AGENT_TOOLS_CHANGED");
    const seen = this.view.servers.filter(({ firstSeenAt }) => firstSeenAt !== undefined);
    this.view = { ...this.view, version: this.view.version + 1, blocked: [...blocked], servers: [
      ...seen.map((server) => ({ ...server, blocked: blocked.includes(server.name) })),
      ...blocked.filter((name) => !seen.some((server) => server.name === name)).map((name) => ({ name, blocked: true })),
    ] };
    return structuredClone(this.view);
  }
}
