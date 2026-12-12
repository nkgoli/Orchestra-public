/** Edit a project team with one Manager and equally capable Consultants. */
import { useEffect, useState } from "react";
import type { ProjectWorkspaceTeam } from "../core/project-registry.js";
import { removeTeamMember, replaceTeamMember, selectManager, simpleTeam } from "../core/project-team.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { AgentEditor, EditorMode, WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import { suggestedCharacter } from "./agent-character-catalog.js";

/** Adopt only a service-accepted roster; draft edits never grant authority. */
export function useTeamEditor(
  projected: ProjectWorkspaceTeam | undefined,
  replace: ProjectCockpitCommands["replaceWorkspaceTeam"],
) {
  const [team, setTeam] = useState<ProjectWorkspaceTeam>(projected === undefined ? { consultants: [] } : simpleTeam(projected));
  const [editor, setEditor] = useState<AgentEditor>();
  const [teamStatus, setTeamStatus] = useState("");

  useEffect(() => { if (projected !== undefined) setTeam(simpleTeam(projected)); }, [projected]);

  /** Save an exact roster, including its chosen Manager, before showing it as current. */
  const commitTeam = async (next: ProjectWorkspaceTeam, options?: { readonly throwOnFailure: boolean }): Promise<ProjectWorkspaceTeam | undefined> => {
    if (replace === undefined) {
      setTeamStatus("Team changes are unavailable.");
      return undefined;
    }
    setTeamStatus("Saving team...");
    try {
      const committed = await replace(simpleTeam(next));
      setTeamStatus(committed === undefined ? "The team was not changed." : "");
      return committed === undefined ? undefined : simpleTeam(committed);
    } catch (error) {
      setTeamStatus("The team could not be saved. No local-only change was kept.");
      if (options?.throwOnFailure) throw error;
      return undefined;
    }
  };

  /** Show a team change only when its command succeeded. */
  const updateTeam = async (next: ProjectWorkspaceTeam): Promise<void> => {
    const committed = await commitTeam(next);
    if (committed !== undefined) setTeam(committed);
  };

  /** Populate identity fields without exposing a free-form role that changes no permission. */
  const openEditor = (mode: EditorMode, agent?: WorkspaceAgent): void => {
    if (mode === "addManager" && team.manager !== undefined) {
      setTeamStatus("This project already has an Agent. Make another profile the Agent or edit the current one.");
      return;
    }
    const character = suggestedCharacter(mode === "addManager" ? "manager" : "consultant", team.consultants.length);
    setEditor({
      mode,
      ...(agent === undefined ? {} : { agentId: agent.id }),
      name: agent?.name ?? character.name,
      role: mode === "addManager" || mode === "editManager" ? "Manager" : "Consultant",
      color: agent?.color ?? character.color,
      ...(agent?.roleInstructions === undefined ? {} : { roleInstructions: agent.roleInstructions }),
      ...(agent?.teamRole === undefined ? {} : { teamRole: agent.teamRole }),
    });
  };

  /** Change only identity or membership; runtime/model settings remain on the same agent ID. */
  const saveEditor = async (): Promise<void> => {
    if (editor === undefined) return;
    const name = editor.name.trim();
    if (name.length === 0) return;
    const isManager = editor.mode === "addManager" || editor.mode === "editManager";
    const existing = [team.manager, ...team.consultants].find((agent) => agent?.id === editor.agentId);
    const { roleInstructions: _instructions, teamRole: _teamRole, ...kept } = existing ?? {};
    const roleInstructions = editor.roleInstructions?.trim();
    const agent: WorkspaceAgent = {
      ...kept,
      id: existing?.id ?? crypto.randomUUID(),
      name,
      role: isManager ? "Manager" : "Consultant",
      color: editor.color,
      ...(roleInstructions ? { roleInstructions } : {}),
      // ADR-499: only a subagent profile has a role.
      ...(!isManager && editor.teamRole !== undefined ? { teamRole: editor.teamRole } : {}),
    };
    let next: ProjectWorkspaceTeam;
    if (editor.mode === "addManager") {
      if (team.manager !== undefined) {
        setTeamStatus("This project already has an Agent.");
        setEditor(undefined);
        return;
      }
      next = { manager: agent, consultants: team.consultants };
    } else if (editor.mode === "addConsultant") {
      next = { ...(team.manager === undefined ? {} : { manager: team.manager }), consultants: [...team.consultants, agent] };
    } else {
      if (existing === undefined) { setTeamStatus("This agent is no longer on the team."); return; }
      next = replaceTeamMember(team, agent);
    }
    const committed = await commitTeam(next);
    if (committed === undefined) return;
    setTeam(committed);
    setEditor(undefined);
  };

  /** Reassign the single Manager position to a selected Consultant. */
  const chooseManager = (agentId: string): void => {
    try { void updateTeam(selectManager(team, agentId)); }
    catch (error) { setTeamStatus(error instanceof Error ? error.message : "The Agent could not be changed."); }
  };

  /** A Manager remains assigned; another agent must be selected before removal. */
  const removeAgent = async (agent: WorkspaceAgent): Promise<void> => {
    let next: ProjectWorkspaceTeam;
    try { next = removeTeamMember(team, agent.id); }
    catch (error) {
      setTeamStatus(error instanceof Error ? error.message : "The agent could not be removed.");
      return;
    }
    const committed = await commitTeam(next);
    if (committed === undefined) return;
    setTeam(committed);
  };

  return {
    manager: team.manager, consultants: team.consultants,
    editor, setEditor, teamStatus, setTeamStatus, openEditor, saveEditor, removeAgent,
    chooseManager, commitTeam, applyCommittedTeam: (next: ProjectWorkspaceTeam) => setTeam(simpleTeam(next)),
  };
}
