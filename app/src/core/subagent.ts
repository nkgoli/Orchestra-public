/** ADR-273: a subagent ID is `<profileId>.sub-<12 hex>`; display and lookups resolve it through its profile. */
const SUBAGENT_ID = /^(.+)\.sub-([0-9a-f]{12})$/u;

/** The profile a subagent was spawned from, or the ID itself for a profile or the Agent. */
export function subagentProfileId(agentId: string): string {
  return SUBAGENT_ID.exec(agentId)?.[1] ?? agentId;
}

/** Find the team entry for an agent ID, resolving a spawned subagent to its profile. */
export function findTeamAgent<T extends { readonly id: string }>(agents: readonly T[], agentId: string | undefined): T | undefined {
  if (agentId === undefined) return undefined;
  return agents.find(({ id }) => id === agentId) ?? agents.find(({ id }) => id === subagentProfileId(agentId));
}

/** Display name: `<profile name> · sub-xxxx` for a subagent, the profile name otherwise. */
export function teamAgentLabel(agents: readonly { readonly id: string; readonly name: string }[], agentId: string): string | undefined {
  const agent = findTeamAgent(agents, agentId);
  if (agent === undefined) return undefined;
  const match = SUBAGENT_ID.exec(agentId);
  return match === null || agent.id === agentId ? agent.name : `${agent.name} · sub-${match[2]!.slice(0, 4)}`;
}
