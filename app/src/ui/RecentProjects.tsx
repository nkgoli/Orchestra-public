/** Offer project navigation, explicit resume and guarded deletion over the supplied recent-project list. */

import { useEffect, useId, useState } from "react";
import type { ProjectSummary } from "../core/project-summary.js";
import type { ProjectArchiveControls } from "../core/project-archive.js";
import { AgentFace, FactoryIcon } from "./FactoryWorkspaceShared.js";
import { useProjectFilter } from "./ProjectFilter.js";
import { SelectionSheet } from "./SelectionSheet.js";
import { useProjectDeletion } from "./use-project-deletion.js";
import { useProjectArchive } from "./ProjectArchiveFlow.js";
import { agentRoleLabel } from "../core/project-team.js";

/** UI-106/155/157: local navigation over bounded, service-projected team portraits; ADR-353 export and import of whole projects. */
export function RecentProjects({ projects, loadedProjectId, projectSuspended, projectResuming,
  onSelectProject, onResumeProject, onDeleteProject, onOpenChange, projectArchive,
  open: controlledOpen, onNeedsYou,
}: {
  readonly projects: readonly ProjectSummary[];
  readonly loadedProjectId: string | undefined;
  readonly projectSuspended: boolean;
  readonly projectResuming: boolean;
  readonly onSelectProject: (id: string) => void;
  readonly onResumeProject: ((id?: string) => void) | undefined;
  readonly onDeleteProject: ((project: ProjectSummary) => Promise<boolean>) | undefined;
  readonly onOpenChange: ((open: boolean) => void) | undefined;
  readonly open?: boolean;
  readonly onNeedsYou?: () => void;
  /** ADR-353: present when this shell has native file dialogs. */
  readonly projectArchive?: ProjectArchiveControls;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const deletion = useProjectDeletion(onDeleteProject);
  const id = useId();
  /** Hide the sheet without touching a deletion or archive operation's own state. */
  const hide = (): void => { filter.clear(); deletion.clear(); setLocalOpen(false); onOpenChange?.(false); };
  const archive = useProjectArchive(projectArchive, {
    onOpenProject: (projectId) => { hide(); onSelectProject(projectId); },
    knownProject: (projectId) => projects.some((project) => project.id === projectId),
    onImported: hide,
  });

  /** Dismiss recents and clear the deletion candidate only when no deletion or archive operation is in flight. */
  const close = (): void => {
    if (deletion.isPending() || archive.isBusy()) return;
    archive.dismiss(); hide();
  };
  const controlled = controlledOpen !== undefined;

  useEffect(() => () => { if (!controlled) onOpenChange?.(false); }, [controlled, onOpenChange]);

  /** Close the picker before invoking navigation or resume, unless deletion or an archive operation currently prevents either action. */
  const choose = (action: () => void): void => { if (!deletion.isPending() && !archive.isBusy()) { close(); action(); } };
  const busy = deletion.pending || archive.busy;
  const filter = useProjectFilter(projects, projectId => choose(() => onSelectProject(projectId)),
    busy || !!deletion.candidateId || (open && projectArchive !== undefined && projects.some(project => archive.exportPanel(project.id) !== null)));

  return <div className="factory-recents">
    <button type="button" aria-haspopup="dialog" aria-expanded={open} data-tip="Recent projects"
      aria-controls={open ? id : undefined} onClick={() => { setLocalOpen(true); onOpenChange?.(true); }}>
      <FactoryIcon name="clock" /><span className="factory-rail__label">Recents</span>
    </button>
    {open && <SelectionSheet id={id} className="factory-recents__popover" title="Recent projects"
      closeLabel="Close recent projects" onClose={close} closeDisabled={busy}>
      <div className="factory-recents__head">
        {(projects.length > 1 || filter.filtering) && filter.search}
        {(onNeedsYou || projectArchive !== undefined) && <div className="factory-recents__toolbar">
          {onNeedsYou && <button type="button" disabled={busy} className="factory-recents__import"
            onClick={() => choose(onNeedsYou)}>Needs you</button>}
          {projectArchive !== undefined && <button type="button" className="factory-recents__import" disabled={busy}
            aria-label="Import a project file" title="Import a project file" onClick={archive.startImport}>
            <FactoryIcon name="import" />Import file
          </button>}
        </div>}
        {archive.importPanel}
      </div>
      {projects.length === 0 ? <p className="factory-recents__empty">No recent projects yet. Create or import one to get started.</p>
        : !filter.results.length ? <p className="factory-recents__empty">No projects match your search.</p>
        : <ul className="factory-recents__cards" aria-label="Recent projects">
          {filter.results.map((project) => {
            const active = project.id === loadedProjectId;
            const preview = project.teamPreview;
            const teamSize = preview && preview.agents.length + preview.remainingAgentCount;
            const attention = project.attentionCount === 1 ? "1 needs attention" : `${project.attentionCount} need attention`;
            const exportPanel = archive.exportPanel(project.id);
            return <li key={project.id} className="factory-recents__card" data-current={active}
              data-confirming={deletion.candidateId === project.id || exportPanel !== null}>
              <button className="factory-recents__select" type="button" aria-current={active ? "true" : undefined}
                data-sheet-autofocus={active ? "" : undefined}
                aria-label={project.attentionCount > 0 ? `${project.name} — ${attention}` : project.name}
                disabled={busy} onClick={() => choose(() => onSelectProject(project.id))}>
                <span className="factory-recents__identity">
                <span className={`factory-recents__name${project.attentionCount > 0 ? " factory-recents__name--attention" : ""}`} title={project.name}>{project.name}</span>
                {(active || project.attentionCount > 0) && <span className="factory-recents__meta">
                  {active && <span className="factory-recents__current">{projectSuspended ? "Paused" : "Current"}</span>}
                  {project.attentionCount > 0 && <span className="factory-recents__attention">{attention}</span>}
                </span>}
                </span>
              </button>
              <div className="factory-recents__team" role="group" aria-label={`${project.name} agents`}>
                {preview === undefined ? <span className="factory-recents__team-empty">Team unavailable</span>
                  : preview.agents.length === 0 ? <span className="factory-recents__team-empty">Build your team</span>
                  : <>
                    {preview.agents.map((agent) => <span key={agent.id} className="factory-recents__portrait"
                      role="img" aria-label={`${agent.name}, ${agentRoleLabel(agent.role)}`} title={`${agent.name} · ${agentRoleLabel(agent.role)}`}>
                      <AgentFace agent={agent} />
                    </span>)}
                    {preview.remainingAgentCount > 0 && <span className="factory-recents__overflow"
                      aria-label={`${preview.remainingAgentCount} more ${preview.remainingAgentCount === 1 ? "agent" : "agents"}`}
                      title={`${preview.remainingAgentCount} more ${preview.remainingAgentCount === 1 ? "agent" : "agents"}`}>
                      +{preview.remainingAgentCount}
                    </span>}
                    <span className="factory-recents__team-size">{teamSize} {teamSize === 1 ? "agent" : "agents"}</span>
                  </>}
              </div>
                <div className="factory-recents__card-actions">
                  <button type="button" className="factory-recents__resume"
                    disabled={busy || projectResuming || onResumeProject === undefined}
                    aria-label={`${projectResuming && active ? "Resuming" : "Resume"} ${project.name}`}
                    title={projectResuming && active ? "Resuming…" : "Resume"}
                    onClick={() => choose(() => onResumeProject?.(project.id))}>
                    <FactoryIcon name={projectResuming && active ? "refresh" : "play"} />{projectResuming && active ? "Resuming…" : "Resume"}
                  </button>
                  {projectArchive !== undefined && <button className="factory-recents__export" type="button" disabled={busy || projectResuming}
                    aria-label={`Export ${project.name}`} title={`Export ${project.name} to a file`}
                    onClick={() => { deletion.clear(); archive.startExport(project); }}><FactoryIcon name="export" /></button>}
                  <button className="factory-recents__delete" type="button" disabled={busy || projectResuming || onDeleteProject === undefined}
                    aria-label={`Delete ${project.name}`} title={`Delete ${project.name}`}
                    onClick={(event) => { event.currentTarget.focus(); archive.dismiss(); deletion.request(project); }}><FactoryIcon name="trash" /></button>
                </div>
              {deletion.candidateId === project.id && deletion.confirmation}
              {exportPanel}
            </li>;
          })}
        </ul>}
      <p className="factory-recents__hint">Select a project to view it. Choose Resume to continue agent work.</p>
    </SelectionSheet>}
  </div>;
}
