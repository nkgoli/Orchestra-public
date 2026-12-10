/** Builds bounded team portraits for project navigation from the registered roster. Portrait presence does not assert runtime activity. */
import type { ProjectRegistryState, ProjectTeam } from "../domain/index.js";

/** UI-106/155/157: bounded navigation portraits, never an activity assertion. */
export function projectTeamPreview(team: ProjectTeam) {
  const roster = [...(team.manager === undefined ? [] : [team.manager]), ...team.consultants];
  return {
    agents: roster.slice(0, 3).map(({ id, name, role, color }) => ({ id, name, role, color })),
    remainingAgentCount: Math.max(0, roster.length - 3),
  };
}

/** Adds the first three roster portraits and remaining count without changing registry or project authority. */
export function projectRegistryNavigationProjection(registry: ProjectRegistryState) {
  return {
    ...registry,
    projects: registry.projects.map((project) => ({
      ...project,
      teamPreview: projectTeamPreview(project.team),
    })),
  };
}
