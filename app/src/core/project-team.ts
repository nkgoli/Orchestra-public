/** One project manager and a user-chosen set of equally capable consultants. */
import type { ProjectWorkspaceTeam, WorkspaceAgentBinding } from "./project-registry.js";

/** Create the only automatic team member; provider and model remain user choices. */
export function createDefaultTeam(nextId: () => string): ProjectWorkspaceTeam {
  return {
    manager: { id: nextId(), name: "Agent", role: "Manager", color: "#7ea8ee" },
    consultants: [],
  };
}

/** ADR-328: a new project copies another project's team, keeping every setting but giving each agent a new identity. */
export function copyTeam(team: ProjectWorkspaceTeam, nextId: () => string): ProjectWorkspaceTeam {
  const copied = simpleTeam(team);
  return {
    manager: copied.manager === undefined ? createDefaultTeam(nextId).manager! : { ...copied.manager, id: nextId() },
    consultants: copied.consultants.map((agent) => ({ ...agent, id: nextId() })),
  };
}

/** ADR-328: "New project", or the first "New project N" no existing project already uses. */
export function newProjectName(names: readonly string[]): string {
  const taken = new Set(names.map((name) => name.trim().toLocaleLowerCase()));
  if (!taken.has("new project")) return "New project";
  let number = 2;
  while (taken.has(`new project ${number}`)) number += 1;
  return `New project ${number}`;
}

/** ADR-499: what people call the roles the human gives subagent profiles. */
export const TEAM_ROLE_LABELS = { designer: "Designer", reviewer: "Code reviewer" } as const;

/** ADR-273: stored role values keep their names, but people see the Agent and its subagent profiles. */
export function agentRoleLabel(role: string): string {
  return role === "Manager" ? "Agent" : role === "Consultant" ? "Subagent profile" : role;
}

/**
 * Presentation roles follow team membership, never an editable job title or preset.
 * ADR-290/356: subagents do the work in one way of working, so the retired Conserve tokens,
 * delegate-only, profile-role and Agent-merge settings are dropped on the next save.
 */
export function simpleTeam(team: ProjectWorkspaceTeam): ProjectWorkspaceTeam {
  const withoutRetired = ({ delegateOnly: _delegateOnly, agentMerges: _agentMerges, subagentRole: _subagentRole,
    conserveTokens: _conserveTokens, ...agent }: WorkspaceAgentBinding) => agent;
  // ADR-499: Designer and Code reviewer are subagent profiles' roles; the Agent is the Manager, so a profile made the Agent leaves its role.
  const withoutTeamRole = ({ teamRole: _teamRole, ...agent }: WorkspaceAgentBinding) => agent;
  return {
    ...(team.manager === undefined ? {} : { manager: { ...withoutTeamRole(withoutRetired(team.manager)), role: "Manager" } }),
    consultants: team.consultants.map((agent) => ({ ...withoutRetired(agent), role: "Consultant" })),
  };
}

/** Promote a selected consultant and return the former manager to the consultant roster. */
export function selectManager(team: ProjectWorkspaceTeam, agentId: string): ProjectWorkspaceTeam {
  if (team.manager?.id === agentId) return simpleTeam(team);
  const manager = team.consultants.find(({ id }) => id === agentId);
  if (manager === undefined) throw new Error("Choose an agent in this project.");
  return simpleTeam({
    manager,
    consultants: [
      ...(team.manager === undefined ? [] : [team.manager]),
      ...team.consultants.filter(({ id }) => id !== agentId),
    ],
  });
}

/** Keep a manager assigned while allowing any consultant to be removed. */
export function removeTeamMember(team: ProjectWorkspaceTeam, agentId: string): ProjectWorkspaceTeam {
  if (team.manager?.id === agentId) throw new Error("Choose another Agent before removing this profile.");
  return simpleTeam({
    ...(team.manager === undefined ? {} : { manager: team.manager }),
    consultants: team.consultants.filter(({ id }) => id !== agentId),
  });
}

/** Replace an existing agent's identity fields without changing its manager/consultant authority. */
export function replaceTeamMember(team: ProjectWorkspaceTeam, agent: WorkspaceAgentBinding): ProjectWorkspaceTeam {
  return simpleTeam({
    ...(team.manager === undefined ? {} : { manager: team.manager.id === agent.id ? agent : team.manager }),
    consultants: team.consultants.map((member) => member.id === agent.id ? agent : member),
  });
}
