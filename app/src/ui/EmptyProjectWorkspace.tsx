/** Provide project creation, import (ADR-491), recents and settings before a project is selected; all durable operations use the supplied registry callbacks. */
import { lazy, Suspense, useCallback, useState } from "react";
import {
  projectFolderFailureReason,
  type ProjectRegistryProjection,
  type RegisteredProject,
} from "../core/project-registry.js";
import { useProjectEntry } from "./project-creation.js";
import { useProjectImport } from "./ProjectImportChooser.js";
import { FactoryWorkspaceDialogs } from "./FactoryWorkspaceDialogs.js";
import { FactoryWorkspaceRail } from "./FactoryWorkspaceRail.js";
import { ApplicationMenuBar } from "./ApplicationMenuBar.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { ProjectCreationProgress } from "./ProjectCreationProgress.js";
import type { ProjectCreationProgress as ProjectCreationProgressValue } from "../core/project-creation-progress.js";
import type { ProjectSummary } from "../core/project-summary.js";
import type { RemoteWorkerClientPort } from "../client/remote-workers.js";
import type {
  ConnectionBootstrap,
  DiagnosticsPort,
  KeychainPort,
} from "../shell/ports.js";

const FactoryWorkspaceSettings = lazy(() => import("./FactoryWorkspaceSettings.js"));
/** The landing card lists this many projects; the rest stay one click away in Recents. */
const RECENT_LIMIT = 5;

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
  const [settingsLanding, setSettingsLanding] = useState<"personalization" | "general" | "data-support">("personalization");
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
  const projects = registry.projects.map(({ id, name, teamPreview }) => ({
    id,
    name,
    attentionCount: 0,
    ...(teamPreview === undefined ? {} : { teamPreview }),
  }));

  // The packaged service creates only the built-in Welcome project at registry version 1.
  const firstProject = registry.version === 1 && (projects.length === 0 || (projects.length === 1 && projects[0]?.id === "welcome"));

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
          <div className="factory-empty-project__mark" aria-hidden="true">
            <FactoryIcon name="folder" size={28} />
            <span>
              <FactoryIcon name="plus" size={13} />
            </span>
          </div>
          {!firstProject && <p className="eyebrow">Project workspace</p>}
          <h1 id="empty-project-title">{firstProject ? "Start your first project" : "No project selected"}</h1>
          {firstProject ? (
            <p>{onOpenProjectFolder
              ? "Create a new workspace or open a folder you already use."
              : "Create a new workspace or import a project."}</p>
          ) : (
            <p>{projects.length > 0
              ? "Open a project to look around, or resume it to let its agents work."
              : "Create a project or import one."}</p>
          )}
          {!firstProject && projects.length > 0 && (
            <section className="factory-empty-project__recents" aria-labelledby="empty-project-recents">
              <h2 id="empty-project-recents">Your projects</h2>
              <ul>
                {projects.slice(0, RECENT_LIMIT).map((project) => (
                  <li key={project.id}>
                    <button type="button" className="factory-empty-project__open" onClick={() => onSelectProject(project.id)}>
                      <FactoryIcon name="folder" size={15} /><span>{project.name}</span>
                    </button>
                    {onResumeProject !== undefined && (
                      <button type="button" className="factory-empty-project__resume" aria-label={`Resume ${project.name}`}
                        disabled={projectResuming} onClick={() => onResumeProject(project.id)}>
                        <FactoryIcon name="play" size={13} />Resume
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {projects.length > RECENT_LIMIT && (
                <button type="button" className="factory-empty-project__all" onClick={() => setRecentsOpen(true)}>
                  See all {projects.length} projects
                </button>
              )}
            </section>
          )}
          <div className="factory-empty-project__actions">
            <button type="button" className="is-primary" onClick={entry.create}>
              <FactoryIcon name="plus" size={16} />
              New project
            </button>
            {onOpenProjectFolder !== undefined && <button type="button" disabled={folder !== undefined && folder.failure === undefined} onClick={() => void openFolder()}>
              <FactoryIcon name="folder" size={16} />
              Open folder…
            </button>}
            <button type="button" onClick={projectImport.open}>
              <FactoryIcon name="import" size={16} />
              Import…
            </button>
          </div>
          {folder?.progress !== undefined && <ProjectCreationProgress progress={folder.progress} />}
          {folder?.failure !== undefined && <p role="alert">{folder.failure}</p>}
          <div className="factory-empty-project__safety">
            <span>
              <FactoryIcon name="bot" size={16} />
            </span>
            {firstProject ? (
              <p>
                <strong>Connect your Agent</strong>
                Your project opens in Project Chat, where you choose the model your Agent runs on.
              </p>
            ) : (
              <p>
                <strong>Agents wait for you.</strong>
                Nothing runs until you resume a project.
              </p>
            )}
          </div>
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
