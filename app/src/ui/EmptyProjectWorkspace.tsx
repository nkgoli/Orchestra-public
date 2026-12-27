/** Provide project creation, import (ADR-491), recents and settings before a project is selected; all durable operations use the supplied registry callbacks. */
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import {
  projectFolderFailureReason,
  type ProjectRegistryProjection,
  type RegisteredProject,
} from "../core/project-registry.js";
import { useProjectEntry } from "./project-creation.js";
import { useProjectImport } from "./ProjectImportChooser.js";
import { FactoryWorkspaceDialogs } from "./FactoryWorkspaceDialogs.js";
import { useProjectFilter } from "./ProjectFilter.js";
import { FactoryWorkspaceRail, recentWorkspaceProjects } from "./FactoryWorkspaceRail.js";
import { ApplicationMenuBar } from "./ApplicationMenuBar.js";
import { AgentFace, FactoryIcon } from "./FactoryWorkspaceShared.js";
import { ProjectCreationProgress } from "./ProjectCreationProgress.js";
import type { ProjectCreationProgress as ProjectCreationProgressValue } from "../core/project-creation-progress.js";
import type { ProjectSummary } from "../core/project-summary.js";
import type { RemoteWorkerClientPort } from "../client/remote-workers.js";
import type {
  ConnectionBootstrap,
  DiagnosticsPort,
  KeychainPort,
} from "../shell/ports.js";

// First start only: people with projects never load it.
const FirstStartAgents = lazy(() => import("./FirstStartAgents.js"));
const FactoryWorkspaceSettings = lazy(() => import("./FactoryWorkspaceSettings.js"));
/** The landing card lists this many projects; the rest stay one click away in Recents. */
const RECENT_LIMIT = 5;

/** An open folder holding a score, drawn in the active workspace palette. */
function ProjectIllustration() {
  return <svg className="project-illustration" aria-hidden="true" viewBox="0 0 248 160" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
    <path d="M17 118c33 11 57-21 42-34-12-10-19 14 5 12 58-4 90-95 159-59" strokeDasharray="3 6" opacity=".6" />
    <path d="M42 134h159" opacity=".24" />
    <g transform="rotate(-6 124 89)">
      <path d="M64 122 54 48q-1-8 7-8h38l14 13h58q7 0 8 7l6 62" fill="currentColor"/>
      <path d="m86 79 17-58 78 18-15 65Z" fill="var(--o-accent-soft)"/>
      <path d="M76 113V39q0-5 5-5h68l16 16v63Z" fill="var(--o-surface)"/>
      <path d="M149 34v16h16M92 53h27m-27 8h43" opacity=".6"/>
      <path d="M64 122l5-46q1-8 9-8h109q8 0 7 8l-6 46q-1 8-9 8H71q-8 0-7-8Z" fill="var(--o-accent-soft)"/>
      <path d="M110 96v7m8-13v19m8-24v29m8-22v15m8-11v7" strokeWidth="4"/>
    </g>
    <path d="M47 33v-9m-9 13-7-6m10 17-12 1m176 25 4-10 4 10 10 4-10 4-4 10-4-10-10-4Z"/>
    <circle cx="201" cy="24" r="3"/><circle cx="39" cy="81" r="2"/>
  </svg>;
}


/** Supply registry projections and explicit project/settings capabilities without activating a project on render. */
export interface EmptyProjectWorkspaceProps {
  readonly registry: ProjectRegistryProjection;
  readonly onSelectProject: (projectId: string) => void;
  readonly onResumeProject?: (projectId?: string) => void;
  readonly projectResuming?: boolean;
  readonly recentsOpen?: boolean;
  readonly onRecentsOpenChange?: (open: boolean) => void;
  readonly commandFailure?: string;
  readonly onCreateProject: (
    name: string,
    workspace?: import("../client/project-registry.js").CreateProjectWorkspaceInput,
    onProgress?: (progress: import("../core/project-creation-progress.js").ProjectCreationProgress | null) => void,
  ) => Promise<RegisteredProject | undefined>;
  /** ADR-328: open a chosen folder as its project, reporting ADR-178 stages while a new one is prepared. */
  readonly onOpenProjectFolder?: (
    onProgress?: (progress: import("../core/project-creation-progress.js").ProjectCreationProgress | null) => void,
  ) => Promise<void>;
  readonly onImportProject: (
    definition: string,
  ) => Promise<RegisteredProject | undefined>;
  readonly onDeleteProject: (project: ProjectSummary) => Promise<boolean>;
  /** ADR-353: export and import whole projects, when the shell has native file dialogs. */
  readonly projectArchive?: import("../core/project-archive.js").ProjectArchiveControls;
  readonly remoteWorkers?: RemoteWorkerClientPort;
  readonly providerAccountBootstrap?: ConnectionBootstrap;
  readonly runtimeDependencies?: import("../shell/ports.js").RuntimeDependenciesPort;
  readonly agentDownloads?: import("../shell/ports.js").AgentDownloadsPort;
  readonly keychain?: KeychainPort;
  readonly mcpBrowser?: import("../shell/ports.js").ShellPorts["mcpBrowser"];
  readonly diagnostics?: DiagnosticsPort;
}

/** Render the no-selection shell and own its transient editors, settings landing page and recents disclosure. */
export function EmptyProjectWorkspace({
  registry,
  onSelectProject,
  onResumeProject,
  projectResuming,
  recentsOpen: controlledRecentsOpen,
  onRecentsOpenChange,
  commandFailure,
  onCreateProject,
  onOpenProjectFolder,
  onImportProject,
  onDeleteProject,
  projectArchive,
  remoteWorkers,
  providerAccountBootstrap,
  runtimeDependencies,
  agentDownloads,
  keychain,
  mcpBrowser,
  diagnostics,
}: EmptyProjectWorkspaceProps) {
  const { editor, setEditor, ...entry } = useProjectEntry(registry.projects.map(({ name }) => name),
    { createProject: onCreateProject, importProjectDefinition: onImportProject });
  // ADR-491: one Import… for a project file or a definition.
  const projectImport = useProjectImport({ projectArchive, openDefinition: entry.openImport, onOpenProject: onSelectProject,
    knownProject: (projectId) => registry.projects.some(({ id }) => id === projectId) });
  const [folder, setFolder] = useState<{ readonly progress?: ProjectCreationProgressValue | null; readonly failure?: string }>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsLanding, setSettingsLanding] = useState<"personalization" | "general" | "data-support" | "agents" | "mcp">("personalization");
  const [localRecentsOpen, setLocalRecentsOpen] = useState(false);
  const recentsOpen = controlledRecentsOpen ?? localRecentsOpen;
  /** Keep the local recents fallback aligned with the optional controlled-state callback. */
  const setRecentsOpen = useCallback((open: boolean) => {
    setLocalRecentsOpen(open);
    onRecentsOpenChange?.(open);
  }, [onRecentsOpenChange]);

  /** Choose the requested settings landing page before showing its lazy dialog. */
  const openSettings = (landing: typeof settingsLanding = "personalization"): void => { setSettingsLanding(landing); setSettingsOpen(true); };
  /** Dismiss the settings dialog while retaining its selected landing page for this mount. */
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const projects = useMemo(() => recentWorkspaceProjects(registry.projects.map(({ id, name, teamPreview }) => ({
    id,
    name,
    attentionCount: 0,
    ...(teamPreview === undefined ? {} : { teamPreview }),
  }))), [registry.projects]);
  const filter = useProjectFilter(projects, onSelectProject);
  const visible = filter.filtering ? filter.results : projects.slice(0, RECENT_LIMIT);

  // The packaged service creates only the built-in Welcome project at registry version 1.
  const firstProject = registry.version === 1 && (projects.length === 0 || (projects.length === 1 && projects[0]?.id === "welcome"));

  const showRecents = !firstProject && projects.length > 0;

  /** ADR-328/178: open a folder as its project, showing the service's stages until it opens or fails. */
  const openFolder = async (): Promise<void> => {
    if (onOpenProjectFolder === undefined || (folder !== undefined && folder.failure === undefined)) return;
    setFolder({});
    try {
      await onOpenProjectFolder((progress) => setFolder({ progress }));
      setFolder(undefined);
    } catch (error: unknown) {
      setFolder({ failure: projectFolderFailureReason(error) ?? "The folder couldn’t be opened. Try choosing it again." });
    }
  };

  return (
    <ApplicationMenuBar disabled={recentsOpen || settingsOpen || editor !== undefined || projectImport.opened}
      actions={{ newProject: entry.create, importProject: projectImport.open, recentProjects: () => setRecentsOpen(true),
        ...(onOpenProjectFolder === undefined ? {} : { openFolder: () => void openFolder() }),
        settings: () => openSettings(), appearance: () => openSettings(), support: () => openSettings("data-support"), applicationInfo: () => openSettings("general") }}>
    <div className="factory-workspace factory-workspace--setup factory-workspace--empty">
      <FactoryWorkspaceRail
        projects={projects}
        screen="setup"
        workspaceLaunched={false}
        manager={undefined}
        onSelectProject={onSelectProject}
        recentsOpen={recentsOpen}
        onRecentsOpenChange={setRecentsOpen}
        {...(onResumeProject === undefined ? {} : { onResumeProject })}
        {...(projectResuming === undefined ? {} : { projectResuming })}
        onDeleteProject={onDeleteProject}
        {...(projectArchive === undefined ? {} : { projectArchive })}
        onCreateProject={entry.create}
        onImportProject={projectImport.open}
        onShowSetup={() => undefined}
        onShowSettings={() => openSettings()}
        onSelectChannel={() => undefined}
      />
      <main className="factory-empty-project" aria-labelledby="empty-project-title">
        <section className="factory-empty-project__card">
          {commandFailure !== undefined && <p role="alert">{commandFailure}</p>}
          <div className="project-entry-hero">
            <div>
              <h1 id="empty-project-title">{firstProject ? "Start your first project" : "Projects"}</h1>
              {(!showRecents || onResumeProject === undefined) ? (
                <p>{onOpenProjectFolder
                  ? "Create a new workspace or open a folder you already use."
                  : "Create a new workspace or import a project."}
                  {firstProject && " Your project opens in Project Chat, where you choose the model your Agent runs on."}</p>
              ) : <p>Open a project to look around. Choose <strong>Resume</strong> to continue agent work.</p>}
              <div className="factory-empty-project__actions">
                <button type="button" className="is-primary" onClick={entry.create}>
                  <FactoryIcon name="plus" size={17} />New project
                </button>
                {onOpenProjectFolder !== undefined && <button type="button" disabled={folder !== undefined && folder.failure === undefined} onClick={() => void openFolder()}>
                  <FactoryIcon name="folder" size={17} />Open folder…
                </button>}
                <button type="button" onClick={projectImport.open}>
                  <FactoryIcon name="import" size={17} />Import…
                </button>
              </div>
            </div>
            <ProjectIllustration />
          </div>
          {folder?.progress !== undefined && <ProjectCreationProgress progress={folder.progress} />}
          {folder?.failure !== undefined && <p role="alert">{folder.failure}</p>}
          {showRecents && (
            <section className="factory-empty-project__recents" aria-labelledby="empty-project-recents">
              <div className="project-entry-list-head">
                <h2 id="empty-project-recents">{filter.filtering ? "Search results" : "Recent projects"}</h2>
                {(projects.length > RECENT_LIMIT || filter.filtering) && filter.search}
              </div>
              {filter.results.length === 0 && <p>No projects match your search.</p>}
              <ul>
                {visible.map((project) => (
                  <li key={project.id}>
                    <button type="button" className="factory-empty-project__open" title={project.name} onClick={() => onSelectProject(project.id)}>
                      <FactoryIcon name="folder" size={18} /><span>{project.name}</span>
                    </button>
                    {!!project.teamPreview?.agents.length && <div className="project-entry-team" aria-label={project.name + " agents"} role="group">
                      {project.teamPreview.agents.map(agent => <span key={agent.id} title={agent.name} role="img" aria-label={agent.name}>
                        <AgentFace agent={agent} />
                      </span>)}
                      {project.teamPreview.remainingAgentCount > 0 && <small>+{project.teamPreview.remainingAgentCount}</small>}
                    </div>}
                    {onResumeProject !== undefined && (
                      <button type="button" className="factory-empty-project__resume" aria-label={`Resume ${project.name}`}
                        disabled={projectResuming} onClick={() => onResumeProject(project.id)}>
                        <FactoryIcon name="play" size={13} />Resume
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {projects.length > RECENT_LIMIT && !filter.filtering && (
                <button type="button" className="factory-empty-project__all" onClick={() => setRecentsOpen(true)}>
                  See all {projects.length} projects <FactoryIcon name="arrowRight" size={15} />
                </button>
              )}
            </section>
          )}
          {firstProject && providerAccountBootstrap !== undefined && <Suspense fallback={null}>
            <FirstStartAgents bootstrap={providerAccountBootstrap} settingsOpen={settingsOpen} onOpenSettings={openSettings}
              {...(runtimeDependencies === undefined ? {} : { runtimeDependencies })}
              {...(agentDownloads === undefined ? {} : { agentDownloads })} />
          </Suspense>}
        </section>
      </main>
      <FactoryWorkspaceDialogs
        editor={undefined}
        projectEditor={editor}
        connectingAgent={undefined}
        autonomousObservations={[]}
        connectionStatus=""
        onEditorChange={() => undefined}
        onProjectEditorChange={setEditor}
        onSaveEditor={() => undefined}
        onSaveProject={entry.submit}
        onCloseEditor={() => undefined}
        onCloseProject={() => setEditor(undefined)}
        onCloseConnection={() => undefined}
        onConnectManaged={() => undefined}
      />
      {projectImport.chooser}
      {settingsOpen && (
        <Suspense fallback={<div role="status">Opening Settings…</div>}>
          <FactoryWorkspaceSettings
            initialTab={settingsLanding}
            {...(projectArchive === undefined ? {} : { archiveControls: {
              archive: projectArchive, openProject: onSelectProject,
              knownProject: (projectId: string) => registry.projects.some(({ id }) => id === projectId),
            } })}
            onChooseImportFile={undefined}
            onClose={closeSettings}
            {...(remoteWorkers === undefined ? {} : { remoteWorkers })}
            {...(providerAccountBootstrap === undefined
              ? {}
              : { providerAccountBootstrap })}
            {...(runtimeDependencies === undefined ? {} : { runtimeDependencies })}
            {...(keychain === undefined ? {} : { keychain })}
            {...(mcpBrowser === undefined ? {} : { mcpBrowser })}
            {...(diagnostics === undefined ? {} : { diagnostics })}
          />
        </Suspense>
      )}
    </div>
    </ApplicationMenuBar>
  );
}
