/** Compose service truth and human commands. */

import {
  lazy,
  Suspense,
  useCallback,
  useRef,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { useDecisionNavigation } from "./decision-navigation.js";
import type { OutgoingChatMessage } from "./outgoing-chat-message.js";
import type { ProvisionalActivity } from "../core/chat-activity.js";
import { useHumanChatComposer } from "./use-human-chat-composer.js";
import { createHumanChatDraft, type HumanChatDraftSource } from "./human-chat-draft.js";
import type {
  AutonomousCodingAgentReadiness,
  AutonomousCodingAgentReadinessPort,
} from "../core/coding-agent-readiness.js";
import { useTeamEditor } from "./use-team-editor.js";
import { useProviderAccountState } from "./use-provider-account-state.js";
import { usePhoneAccessSheet } from "./use-phone-access-sheet.js";
import type { DeliveryPreviewClientPort } from "../core/delivery-preview.js";
import { useProjectEntry } from "./project-creation.js";
import { useWorkspaceImport } from "./ProjectImportChooser.js";
import { useWorkspaceJourney } from "./use-project-journey.js";
import type {
  BrowserTabWebviewPort,
  DeliveryPreviewWebviewPort,
  DesignViewWebviewPort,
  DiagnosticsPort,
  KeychainPort,
  ConnectionBootstrap,
} from "../shell/ports.js";
import type { ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import { DesignModePane, PlanModePane, useDesignConversation } from "./CanvasModePanes.js";
import { CanvasChat } from "./CanvasChat.js";
import {
  type OutputFileClientPort,
  workItemTab,
  memoryRecordTab,
  gitChangesTab,
  linkedDocumentTab,
} from "../core/workspace-tabs.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import {
  observedAgentModelLabels,
  type ChannelSelection,
  type RuntimeLaunchPreferences,
  type WorkspaceAgent,
} from "./FactoryWorkspaceShared.js";
import { FactoryWorkspaceRail } from "./FactoryWorkspaceRail.js";
import { DesktopControlNotice } from "./DesktopControlNotice.js";
import { ProjectRecoveryNotice } from "./ProjectRecoveryNotice.js";
import { ApplicationMenuBar, type ApplicationMenuActions } from "./ApplicationMenuBar.js";
import { useArtifactsMenu } from "./ArtifactsMenu.js";
import { managerSteerTarget, workspaceChannelView, workspaceChatTarget } from "./factory-chat-projection.js";
import { OpeningWorkspaceChat } from "./OpeningWorkspaceChat.js";
import { AgentLiveOutput } from "./AgentLiveOutput.js";
const FactoryWorkspaceChat = lazy(async () => ({ default: (await import("./FactoryWorkspaceChat.js")).FactoryWorkspaceChat }));
import { chatHistoryTarget } from "./chat-history-target.js";
import { useEmptyThreadLoad } from "./use-empty-thread-load.js";
import { chatScrollKey } from "./chat-scroll-position.js";
import { FactoryWorkspaceDialogs } from "./FactoryWorkspaceDialogs.js";
import { ContextualWorkspacePane } from "./ContextualWorkspacePane.js";
import { useDesignViewShellLifecycle, usePreviewShellLifecycle } from "./use-preview-shell-lifecycle.js";
import { useWorkspaceTabs } from "./use-workspace-tabs.js";
import { useWorkspaceReadViews } from "./use-workspace-read-views.js";
import { workspaceTabNavigation } from "./workspace-tab-navigation.js";
import { useWorkspacePanelToggle, useWorkspaceSidebar } from "./use-workspace-sidebar.js";
import { useTeamActivityPreference } from "./use-team-activity-preference.js";
import { useWorkspacePresentation } from "./use-workspace-presentation.js";
import type { WorkspacePresentationSnapshot } from "./workspace-presentation.js";
export type { WorkspacePresentationSnapshot };
import { useContextualWorkspace } from "./use-contextual-workspace.js";
import { useChatAttachments } from "./use-chat-attachments.js";
import { useCodingAgentDiagnostics } from "./useCodingAgentDiagnostics.js";
import { useRuntimeReadiness } from "./use-runtime-readiness.js";
import { useWorkCorrespondence } from "./use-work-correspondence.js";
import type { AgentRuntimeConnectionOptions } from "./create-agent-runtime-connectors.js";
import type { RemoteWorkerClientPort } from "../client/remote-workers.js";
import { useTaskUsageClient } from "./use-task-usage-client.js";
// ADR-409: the top bar holds the views, so it loads with the workspace.
import WorkspaceToolbar from "./WorkspaceToolbar.js";

const WorkspaceConversationControls = lazy(() => import("./WorkspaceConversationControls.js"));
/** Load connection actions on demand. */
const loadAgentRuntimeConnectors = () =>
  import("./create-agent-runtime-connectors.js");
const FactoryTeamSetup = lazy(async () => {
  const module = await import("./FactoryTeamSetup.js");
  return { default: module.FactoryTeamSetup };
});
const FactoryWorkspaceSettings = lazy(() => import("./FactoryWorkspaceSettings.js"));
const ProjectCodeWorkspace = lazy(() => import("./ProjectCodeWorkspace.js"));
const ChatroomWorkspace = lazy(() => import("./ChatroomWorkspace.js"));

export interface AgentTeamWorkspaceProps {
  readonly openingDraft?: HumanChatDraftSource;
  readonly outgoingMessages?: readonly OutgoingChatMessage[];
  readonly projection: ProjectCockpitProjection;
  readonly commands: ProjectCockpitCommands;
  readonly projectSuspended?: boolean;
  readonly projectControlsUnavailable?: boolean;
  readonly imagePreviewsDisabled?: boolean;
  readonly projectResuming?: boolean;
  readonly onResumeProject?: (projectId?: string) => void;
  readonly recentsOpen?: boolean;
  readonly onRecentsOpenChange?: (open: boolean) => void;
  readonly autonomousReadiness?: AutonomousCodingAgentReadinessPort;
  readonly diagnostics?: DiagnosticsPort;
  readonly deliveryPreview?: {
    readonly client: DeliveryPreviewClientPort;
    readonly webview: DeliveryPreviewWebviewPort;
    readonly diagnostics?: DiagnosticsPort;
  };
  readonly outputFiles?: OutputFileClientPort;
  readonly workspaceFiles?: ProjectWorkspaceFilesPort;
  readonly browserTabs?: BrowserTabWebviewPort;
  /** ADR-404: the desktop shell's isolated design view, where Design mode shows HTML designs. */
  readonly designView?: DesignViewWebviewPort;
  readonly remoteWorkers?: RemoteWorkerClientPort;
  readonly providerAccountBootstrap?: ConnectionBootstrap;
  readonly keychain?: KeychainPort;
  readonly mcpBrowser?: import("../shell/ports.js").ShellPorts["mcpBrowser"];
  readonly runtimeDependencies?: import("../shell/ports.js").RuntimeDependenciesPort;
  readonly initialPresentation?: WorkspacePresentationSnapshot;
  readonly onPresentationChange?: (snapshot: WorkspacePresentationSnapshot) => void;
  readonly onAppSettingsVisibilityChange?: (visible: boolean) => void;
}

/** Restore presentation and compose panes. */
export function AgentTeamWorkspace({
  openingDraft,
  outgoingMessages,
  projection,
  commands,
  projectSuspended = false,
  projectControlsUnavailable = false,
  imagePreviewsDisabled = false,
  projectResuming = false,
  onResumeProject,
  recentsOpen: controlledRecentsOpen,
  onRecentsOpenChange,
  autonomousReadiness,
  diagnostics,
  deliveryPreview,
  outputFiles,
  workspaceFiles,
  browserTabs,
  designView,
  remoteWorkers,
  providerAccountBootstrap,
  keychain,
  mcpBrowser,
  runtimeDependencies,
  initialPresentation,
  onPresentationChange,
  onAppSettingsVisibilityChange,
}: AgentTeamWorkspaceProps) {
  const [screen, setScreen] = useState<"setup" | "workspace">(
    initialPresentation?.screen ??
      (projection.workspaceTeam?.manager === undefined ? "setup" : "workspace"),
  );
  const [workspaceLaunched, setWorkspaceLaunched] = useState(
    initialPresentation?.workspaceLaunched ??
      (initialPresentation?.screen === "workspace" ||
        projection.workspaceTeam?.manager !== undefined),
  );
  const {
    manager, consultants, editor, setEditor, teamStatus,
    openEditor, saveEditor, removeAgent, chooseManager, commitTeam, applyCommittedTeam,
  } = useTeamEditor(projection.workspaceTeam, commands.replaceWorkspaceTeam);
  const [activeChannel, setActiveChannel] = useState<ChannelSelection>(
    initialPresentation?.activeChannel ?? { kind: "command" },
  );
  const { editor: projectEditor, setEditor: setProjectEditor, ...projectEntry } = useProjectEntry(projection.projects.map(({ name }) => name), commands);
  const projectImport = useWorkspaceImport(commands, projectEntry.openImport, projection.projects); // ADR-491
  const [connectingAgentId, setConnectingAgentId] = useState<string>();
  const [connectionStatus, setConnectionStatus] = useState("");
  // ADR-415: also read while an agent runs on a user-added endpoint, so its card names the model.
  const providerAccountState = useProviderAccountState(providerAccountBootstrap, connectingAgentId,
    [manager, ...consultants].some((agent) => agent?.runtimeKind === "custom-api"));
  const connectionDiagnostics = useCodingAgentDiagnostics(diagnostics);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { observations: autonomousObservations, observe: observeReadiness } =
    useRuntimeReadiness(autonomousReadiness, settingsOpen, setConnectionStatus, connectionDiagnostics);
  const [settingsLanding, setSettingsLanding] = useState<"personalization" | "general" | "data-support" | "agents" | "phone">("personalization");
  const [menuOpen, setMenuOpen] = useState(false);
  const [showProvisional, setShowProvisional] = useState(
    initialPresentation?.activeViewFilter === "allActivity",
  );
  const [projectDraft] = useState(() => openingDraft ?? createHumanChatDraft());
  const chatAttachments = useChatAttachments(projectDraft, commands.uploadAttachment, projection.attachmentsPerMessage, projection.attachmentMaxBytes);
  const project = projection.loadedProjectId;
  const projectName =
    projection.projects.find(({ id }) => id === project)?.name ?? "Project";
  // ADR-368: Use on phone; the sheet's "Open phone access settings" lands on that category.
  const phone = usePhoneAccessSheet(providerAccountBootstrap, project, projectName, () => openAppSettings("phone"));
  const workspaceTabs = useWorkspaceTabs(project);
  const taskUsageClient = useTaskUsageClient(commands.b,
    workspaceTabs.tabs.some((tab) => tab.kind === "workItem" || tab.kind === "work"));
  const agents = useMemo(
    () => (manager === undefined ? consultants : [manager, ...consultants]),
    [consultants, manager],
  );
  const agentModelLabels = observedAgentModelLabels(agents, autonomousObservations, providerAccountState.projection);
  const connectingAgent = agents.find(({ id }) => id === connectingAgentId);
  const [localRecentsOpen, setLocalRecentsOpen] = useState(false);
  const recentsOpen = controlledRecentsOpen ?? localRecentsOpen;
  /** Update recents visibility and notify the controlled parent. */
  const setRecentsOpen = useCallback((open: boolean) => {
    setLocalRecentsOpen(open);
    onRecentsOpenChange?.(open);
  }, [onRecentsOpenChange]);
  const otherDialogOpen = recentsOpen || settingsOpen || phone.open || editor !== undefined || projectEditor !== undefined || connectingAgent !== undefined ||
    projectImport.opened;
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const dialogOpen = menuOpen || viewMenuOpen || otherDialogOpen;
  const sidebar = useWorkspaceSidebar(project, initialPresentation, workspaceFiles);
  const contextual = useContextualWorkspace({
    projectId: project,
    ...(projection.canvases === undefined ? {} : { canvases: projection.canvases }),
    ...(initialPresentation?.canvasWidth === undefined
      ? {}
      : { initialWidth: initialPresentation.canvasWidth }),
    ...(initialPresentation?.canvasCollapsed === undefined
      ? {}
      : { initiallyCollapsed: initialPresentation.canvasCollapsed }),
    dialogOpen,
    openTab: workspaceTabs.open,
    openEvidence: commands.openEvidence,
    openRoute: commands.openRoute,
  });
  const setupShown = screen === "setup" && !sidebar.codeActive;
  const { loadingClosedTasks, loadingAgentHistory } = useWorkspaceReadViews({
    projection, observe: commands.observeReadViews, sidebar, workspaceTabs, channel: activeChannel.kind,
    workspace: screen === "workspace", teamSetup: setupShown && agents.length > 0,
    detailAvailable: manager !== undefined && !contextual.collapsed, showProvisional,
  });
  const { openDetailTab, openNewBrowserTab, openBrowserLink, openOutputFile, openWork, openMemory, openUsage, openPlan, openDesign, openMap, startPlan, openPreview } = workspaceTabNavigation({
    openTab: workspaceTabs.open,
    openNewBrowser: workspaceTabs.openNewBrowser,
    setCollapsed: contextual.setCollapsed,
    showChat: sidebar.showChat,
    showWorkspace: () => setScreen("workspace"),
    launch: () => { setWorkspaceLaunched(true); setScreen("workspace"); },
    plan: sidebar.togglePlan,
    design: sidebar.toggleDesign,
    map: sidebar.toggleMap,
    start: sidebar.startPlan,
    preview: deliveryPreview && { client: deliveryPreview.client, projectId: project },
  });
  const workCorrespondence = useWorkCorrespondence({
    conversations: projection.teamConversations ?? [],
    activeChannel,
    setActiveChannel,
    activateWorkPane: openWork,
    openRoute: commands.openRoute,
  });
  const liveActivity = useTeamActivityPreference(project, activeChannel.kind, !sidebar.chatHidden && !dialogOpen);
  const viewOptions = { onOpenChange: setViewMenuOpen, showProvisional, onShowProvisional: setShowProvisional, ...(liveActivity === undefined ? {} : { liveActivity }) };
  usePreviewShellLifecycle(
    project,
    screen,
    dialogOpen || sidebar.chatHidden,
    !contextual.collapsed &&
      workspaceTabs.tabs.some(
        (tab) =>
          tab.id === workspaceTabs.activeTabId && tab.kind === "preview",
    ),
    deliveryPreview,
  );
  useDesignViewShellLifecycle(designView, screen !== "workspace" || dialogOpen || !sidebar.designActive);

  useEffect(() => {
    if (!workspaceLaunched || activeChannel.kind !== "agent") return;
    if (
      manager?.id !== activeChannel.agentId &&
      !consultants.some(({ id }) => id === activeChannel.agentId)
    ) {
      setActiveChannel({ kind: "team" });
    }
  }, [activeChannel, consultants, manager, workspaceLaunched]);

  const chatScrollPositions = useWorkspacePresentation({
    sidebarSnapshot: sidebar.snapshot, screen, workspaceLaunched, activeChannel, showProvisional,
    canvasWidth: contextual.width, canvasCollapsed: contextual.collapsed,
    initialScrollPositions: initialPresentation?.chatScrollPositions, onPresentationChange,
  });

  const runtimeConnectionOptions: AgentRuntimeConnectionOptions = {
    manager,
    consultants,
    commitTeam,
    applyCommittedTeam,
    setConnectingAgentId,
    setConnectionStatus,
  };

  /** Load the selected agent/runtime connector, respecting paused-project configuration. */
  const connectManagedAgent = (
    agent: WorkspaceAgent,
    observation: AutonomousCodingAgentReadiness,
    preferences: RuntimeLaunchPreferences,
  ): void => {
    void loadAgentRuntimeConnectors().then(
      ({ connectManaged }) =>
        connectManaged(
          runtimeConnectionOptions,
          agent,
          observation,
          preferences,
        ),
      () => setConnectionStatus("Agent runtime controls are unavailable."),
    );
  };

  const settingsScope = useMemo(
    () => projection.scope,
    [
      projection.scope.authorizationGeneration,
      projection.scope.dataClassification,
      projection.scope.environment,
      projection.scope.organization,
      projection.scope.projectId,
      projection.scope.projectName,
    ],
  );
  /** Keep local settings visibility and the parent’s modal visibility observation in sync. */
  const setAppSettingsVisible = useCallback(
    (visible: boolean) => {
      onAppSettingsVisibilityChange?.(visible);
      setSettingsOpen(visible);
    },
    [onAppSettingsVisibilityChange],
  );
  /** Dismiss settings through the shared visibility callback. */
  const closeSettings = useCallback(
    () => setAppSettingsVisible(false),
    [setAppSettingsVisible],
  );
  /** Dismiss settings and open an empty project-definition import draft. */
  const chooseSettingsImportFile = useCallback(() => {
    setAppSettingsVisible(false);
    setProjectEditor({ mode: "import", name: "", definition: "", status: "" });
  }, [setAppSettingsVisible]);
  useEffect(
    () => () => onAppSettingsVisibilityChange?.(false),
    [onAppSettingsVisibilityChange],
  );
  const settingsImportFile = commands.importProjectDefinition === undefined
    ? undefined
    : chooseSettingsImportFile;
  /** Refresh observed runtime choices after remote-worker settings report a change. */
  const handleRemoteWorkersChanged = useCallback(
    () => void observeReadiness(),
    [observeReadiness],
  );

  const { selectedAgent, canSend, usesProjectRoom } = workspaceChatTarget(activeChannel, manager, consultants);
  const selectedWorkItemConversation = workCorrespondence.selectedConversation;
  const managerCommunicable =
    !projectSuspended &&
    (projection.managerCommunication === undefined ||
      projection.managerCommunication.state === "ready" ||
      projection.managerCommunication.state === "responding");

  const designTalk = useDesignConversation(project, sidebar.designActive, openDesign);
  const journey = useWorkspaceJourney({ projectId: project, projection, manager, sidebar, designTalk, commands, communicable: managerCommunicable,
    paused: projectSuspended, resuming: projectResuming, unavailable: projectControlsUnavailable, onResumeProject, connect: setConnectingAgentId }); // ADR-492
  const artifacts = useArtifactsMenu(project, projection.workHierarchy, workspaceFiles,
    manager && { startPlan, openDesign: designTalk.open, phases: sidebar.phasesLayout }, openBrowserLink,
    (target) => openDetailTab(linkedDocumentTab(target)));
  const { draftSource, setDraft, sending, replyToTask, composerProps } = useHumanChatComposer({ projectId: project, commands, chatAttachments,
      canSend, projectSuspended, managerCommunicable, openingDraft: projectDraft, consultants,
      design: designTalk.inView, activeAgentAttempt: managerSteerTarget(projection, manager?.id) });

  const conversation = useMemo(
    () => workspaceChannelView(activeChannel, projection, manager, consultants, showProvisional),
    [activeChannel, projection, manager, consultants, showProvisional],
  );
  const { entries: visibleEntries, cardOnlyMessageIds } = conversation;
  const visibleProvisional: readonly ProvisionalActivity[] = canSend
    ? projection.provisional.filter(
        (entry) => entry.channelId === projection.selectedChannelId,
      )
    : [];
  const channelTitle =
    selectedWorkItemConversation !== undefined
      ? `Task thread · ${selectedWorkItemConversation.workItemKey ?? selectedWorkItemConversation.workItemId}`
      : (activeChannel.kind === "agent" || activeChannel.kind === "pair") && selectedAgent !== undefined
      ? selectedAgent.name
      : "Project Chat";
  const historyTarget = chatHistoryTarget(selectedWorkItemConversation, usesProjectRoom, projection);
  useEmptyThreadLoad(project, selectedWorkItemConversation, commands.loadEarlierMessages);
  const chatPositionKey = chatScrollKey(project, projection.scope.authorizationGeneration,
    activeChannel.kind === "pair" ? `pair:${activeChannel.consultantId}` :
      activeChannel.kind === "workItemThread" ? `thread:${selectedWorkItemConversation?.conversationId ?? activeChannel.route}` :
        `project:${projection.selectedChannelId}`, showProvisional);

  /** Show the chosen conversation and clear Task correspondence when leaving a Task thread. */
  const selectWorkspaceChannel = (channel: ChannelSelection): void => {
    sidebar.showConversation();
    setActiveChannel(channel);
    if (channel.kind !== "workItemThread") workCorrespondence.clear();
    setScreen("workspace");
  };

  const target = useDecisionNavigation(projection.loadedProjectId)?.target;
  const opened = useRef<typeof target>(undefined);
  useEffect(() => {
    if (target && opened.current !== target) {
      setWorkspaceLaunched(true);
      selectWorkspaceChannel({ kind: "command" });
      sidebar.showChat();
    }
    opened.current = target;
  }, [target]);

  /** Open roster setup in the chat-side workspace presentation. */
  const showTeamSetup = (): void => {
    sidebar.showChat();
    setScreen("setup");
  };

  /** Select the requested settings landing page and open the settings surface. */
  const openAppSettings = (landing: typeof settingsLanding = "personalization"): void => {
    setSettingsLanding(landing);
    setAppSettingsVisible(true);
  };
  const menuActions: ApplicationMenuActions = {
    ...(commands.createProject === undefined ? {} : { newProject: projectEntry.create }),
    ...(commands.openProjectFolder === undefined ? {} : { openFolder: projectEntry.openFolder }),
    ...(commands.importProjectDefinition === undefined ? {} : { importProject: projectImport.open }),
    recentProjects: () => setRecentsOpen(true),
    teamSetup: showTeamSetup,
    settings: () => openAppSettings(),
    appearance: () => openAppSettings(),
    support: () => openAppSettings("data-support"),
    applicationInfo: () => openAppSettings("general"),
    ...(workspaceLaunched ? {
      projectChat: () => selectWorkspaceChannel({ kind: "command" }),
      work: openWork,
      memory: openMemory,
    } : {}),
  };

  const settingsDialog = settingsOpen && (
    <Suspense fallback={<div role="status">Opening Settings…</div>}>
      <FactoryWorkspaceSettings
        initialTab={settingsLanding}
        scope={settingsScope}
        {...(remoteWorkers === undefined ? {} : { remoteWorkers })}
        {...(providerAccountBootstrap === undefined ? {} : { providerAccountBootstrap })}
        {...(keychain === undefined ? {} : { keychain })}
        {...(mcpBrowser === undefined ? {} : { mcpBrowser })}
        {...(diagnostics === undefined ? {} : { diagnostics })}
        {...(runtimeDependencies === undefined ? {} : { runtimeDependencies })}
        onSelectProjectWorkspace={commands.selectProjectWorkspace}
        onRemoteWorkersChanged={handleRemoteWorkersChanged}
        onChooseImportFile={settingsImportFile}
        onClose={closeSettings}
      />
    </Suspense>
  );

  const workspaceDialogs = (
    <FactoryWorkspaceDialogs
      editor={editor}
      projectEditor={projectEditor}
      connectingAgent={connectingAgent}
      autonomousObservations={autonomousObservations}
      providerAccounts={providerAccountState.projection}
      providerAccountStatus={providerAccountState.status}
      connectionStatus={connectionStatus}
      connectionDiagnosticId={connectionDiagnostics.diagnosticId}
      onEditorChange={setEditor}
      onProjectEditorChange={setProjectEditor}
      onSaveEditor={saveEditor}
      onSaveProject={projectEntry.submit}
      onCloseEditor={() => setEditor(undefined)}
      onCloseProject={() => setProjectEditor(undefined)}
      onCloseConnection={() => {
        setConnectingAgentId(undefined);
        setConnectionStatus("");
        connectionDiagnostics.clear();
      }}
      onConnectManaged={connectManagedAgent}
      onOpenProviderSettings={() => {
        setConnectingAgentId(undefined);
        setConnectionStatus("");
        openAppSettings("agents");
      }}
      onOpenDiagnostics={connectionDiagnostics.open}
    />
  );

  const panel = useWorkspacePanelToggle(sidebar, contextual, workspaceTabs, openWork);

  const workspaceRail = (
    <FactoryWorkspaceRail
      {...sidebar.railProps}
      projection={projection}
      screen={screen}
      workspaceLaunched={workspaceLaunched}
      manager={manager}
      activeChannel={activeChannel}
      workOpen={panel.workOpen}
      projectSuspended={projectSuspended}
      projectResuming={projectResuming}
      {...(onResumeProject === undefined ? {} : { onResumeProject })}
      onSelectProject={commands.selectProject}
      onRecentsOpenChange={setRecentsOpen}
      onDeleteProject={commands.deleteProject}
      projectArchive={commands.projectArchive}
      recentsOpen={recentsOpen}
      onCreateProject={projectEntry.create}
      {...(commands.renameProject === undefined ? {} : { onRenameProject: commands.renameProject })}
      onImportProject={projectImport.open}
      onShowSetup={showTeamSetup}
      onShowSettings={() => openAppSettings()}
      onOpenWork={openWork}
      onOpenFile={openOutputFile}
      onOpenThreadRoute={workCorrespondence.openThread}
      onSelectChannel={selectWorkspaceChannel}
    />
  );

  const launchWorkspace = (): void => {
    if (!workspaceLaunched) setActiveChannel({ kind: "team" });
    setWorkspaceLaunched(true);
    setScreen("workspace");
  };
  // ADR-409: views on every screen; setup has no actions or raised view.
  const toolbar = (
    <WorkspaceToolbar projectName={projectName} actions={!setupShown} view={setupShown ? undefined : sidebar.views.view}
      onViewChange={(next) => setupShown && next === "chat" ? launchWorkspace() : sidebar.views.onViewChange(next)}
      available={manager !== undefined} panelOpen={panel.open}
      projectSuspended={projectSuspended} projectResuming={projectResuming}
      onResumeProject={onResumeProject}
      workOpen={panel.workOpen} onOpenMap={openMap} onOpenDesign={openDesign} onOpenPlan={openPlan} flow={projection.workHierarchy?.flow}
      onTeam={showTeamSetup} onBrowser={openNewBrowserTab} onWork={openWork}
      planWaiting={projection.workHierarchy?.plan?.waitingOnYou.length}
      usageOpen={panel.usageOpen} onUsage={openUsage} {...phone.toolbar}
      onTogglePanel={panel.toggle}>
      {!sidebar.chatHidden && !sidebar.canvasMode && <Suspense fallback={null}><WorkspaceConversationControls {...viewOptions}
        canvases={contextual.projections} onOpenCanvas={contextual.open}
        {...(deliveryPreview === undefined ? {} : { previewLaunch: { onOpen: openPreview } })}
      /></Suspense>}
    </WorkspaceToolbar>
  );

  if (setupShown) {
    return (
      <ApplicationMenuBar actions={menuActions} extra={artifacts} disabled={otherDialogOpen} onOpenChange={setMenuOpen}>
      <div className="factory-workspace factory-workspace--setup" style={sidebar.railWidthStyle}>
        {workspaceRail}
        <main className="factory-workspace__stage">
          {toolbar}
          <ProjectRecoveryNotice recovery={projection.startupRecovery} />
          <div className="factory-workspace__content">
            <Suspense fallback={<div role="status">Opening team setup…</div>}>
            <FactoryTeamSetup
              manager={manager}
              consultants={consultants}
              workspaceLaunched={workspaceLaunched}
              projectSuspended={projectSuspended}
              teamStatus={teamStatus}
              activity={projection.agentActivity?.agents}
              readiness={autonomousObservations}
              onOpenAgentSettings={() => openAppSettings("agents")}
              modelLabel={(agent) => agentModelLabels[agent.id]}
              onAddManager={() => openEditor("addManager")}
              onAddConsultant={() => openEditor("addConsultant")}
              onConnect={(agent) => setConnectingAgentId(agent.id)}
              onEditManager={(agent) => openEditor("editManager", agent)}
              onEditConsultant={(agent) => openEditor("editConsultant", agent)}
              onRemove={(agent) => void removeAgent(agent)}
              onMakeManager={(agent) => chooseManager(agent.id)}
              onLaunch={launchWorkspace}
            />
            </Suspense>
          </div>
        </main>
        {workspaceDialogs}
        {projectImport.chooser}
        {settingsDialog}
        {phone.dialog}
      </div>
      </ApplicationMenuBar>
    );
  }

  return (
    <ApplicationMenuBar actions={menuActions} extra={artifacts} disabled={otherDialogOpen} onOpenChange={setMenuOpen}>
    <div
      className={`factory-workspace${
        contextual.collapsed ? " factory-workspace--canvas-collapsed" : ""
      }${sidebar.canvasMode ? " factory-workspace--plan" : ""}${sidebar.designActive ? " factory-workspace--design" : ""}`}
      style={{ ...sidebar.railWidthStyle, "--factory-canvas-width": `${contextual.width}px` } as CSSProperties}
    >
      {workspaceRail}
      <main className="factory-workspace__stage">
        {toolbar}
        <ProjectRecoveryNotice recovery={projection.startupRecovery} />
        {!sidebar.chatHidden && <DesktopControlNotice control={projection.desktopControl} team={projection.workspaceTeam}
          activity={projection.agentActivity} onStop={commands.stopDesktopControl} />}
        {journey.bar}
        {/* ADR-405: the Mind map step and Plan mode share a pane; an empty step leaves its request in the message box (ADR-492: or a step screen). */}
        {journey.screen ?? <>
          {(sidebar.mapActive || sidebar.planActive) && <PlanModePane step={sidebar.mapActive ? "map" : "plan"} cockpit={projection} agents={agents}
            loadingClosedTasks={loadingClosedTasks}
            commands={commands} workspaceFiles={workspaceFiles} onOpenTab={openDetailTab} onClose={sidebar.mapActive ? openMap : openPlan}
            {...sidebar.plan} onOpenCode={sidebar.openCode} onAskAgent={setDraft} />}
          {sidebar.designActive && <DesignModePane talk={designTalk} cockpit={projection} commands={commands} onClose={openDesign} dock={sidebar.plan.dock}
            onAskAgent={setDraft} {...(designView === undefined ? {} : { designView })} obscured={dialogOpen} />}
        </>}
        <CanvasChat floating={sidebar.canvasMode} hidden={sidebar.chatHidden} dock={sidebar.plan.dock} cockpit={projection}
          views={manager && { channel: activeChannel, lead: manager.id, onSelect: selectWorkspaceChannel, options: viewOptions }}>
          {activeChannel.kind === "chatroom" ? <Suspense fallback={<div role="status">Opening team room…</div>}>
            <ChatroomWorkspace
              room={projection.chatrooms?.find((room) => room.roomId === activeChannel.roomId)}
              draftSource={draftSource}
              canDraft={manager !== undefined && managerCommunicable && !sending && !chatAttachments.uploading &&
                chatAttachments.pending.length === 0}
              onBack={() => selectWorkspaceChannel({ kind: "team" })}
              onDraft={(command) => {
                if (!manager || !managerCommunicable || sending || draftSource.getSnapshot().draft.trim().length !== 0 || chatAttachments.pending.length > 0) return;
                setDraft(command); selectWorkspaceChannel({ kind: "team" });
              }} />
          </Suspense> : activeChannel.kind === "agent" ? <AgentLiveOutput projection={projection} agentId={activeChannel.agentId}
            loadingHistory={loadingAgentHistory} projectSuspended={projectSuspended} projectControlsUnavailable={projectControlsUnavailable} bootstrap={commands.b}
            onChangeAgent={() => setScreen("setup")} /> : <Suspense fallback={<OpeningWorkspaceChat draftSource={canSend ? draftSource : undefined}
        onSend={canSend && managerCommunicable && !sending && !chatAttachments.uploading ? composerProps.onSubmit : undefined}
        onResume={canSend && projectSuspended ? onResumeProject : undefined} resuming={projectResuming} outgoing={canSend ? outgoingMessages : undefined}
        conversation={conversation} manager={manager} consultants={consultants} />}><FactoryWorkspaceChat
        showHeader={false}
        imagePreviewsDisabled={imagePreviewsDisabled}
        key={chatPositionKey}
        scrollRestoration={{ key: chatPositionKey, positions: chatScrollPositions.current }}
        channelTitle={channelTitle}
        projectName={projectName}
        selectedAgent={selectedAgent}
        manager={manager}
        consultants={consultants}
        canSend={canSend}
        {...(outgoingMessages === undefined ? {} : { outgoingMessages })}
        projectSuspended={projectSuspended}
        projectControlsUnavailable={projectControlsUnavailable}
        projectResuming={projectResuming}
        {...(onResumeProject === undefined ? {} : { onResumeProject: () => onResumeProject() })}
        {...(liveActivity === undefined ? {} : { liveActivity })}
        managerCommunication={projection.managerCommunication}
        chatImageGallery={projection.chatImageGallery}
        {...(projection.agentActivity === undefined
          ? {}
          : { agentActivity: projection.agentActivity })}
        visibleEntries={visibleEntries}
        cardOnlyMessageIds={cardOnlyMessageIds}
        teamConversations={projection.teamConversations ?? []}
        chatrooms={projection.chatrooms ?? []}
        onOpenChatroom={(roomId) => selectWorkspaceChannel({ kind: "chatroom", roomId })}
        visibleProvisional={visibleProvisional}
        requirementReview={projection.requirementReview}
        planReview={projection.planReview}
        projectPlan={projection.workHierarchy?.plan}
        workItems={projection.workHierarchy?.items}
        agentQuestions={projection.agentQuestions}
        humanWaitDefaults={projection.humanWaitDefaults}
        researchRuns={projection.researchRuns} codeOrigin={projection.codeOrigin}
        designs={projection.workHierarchy?.designs} onOpenDesign={designTalk.open}
        {...(sidebar.planActive || sidebar.mapActive ? {} : { onOpenPlan: openPlan })} onStartPlan={startPlan}
        onConnectAgent={manager === undefined ? undefined : () => setConnectingAgentId(manager.id)}
        onGuidedStart={journey.start} journeyActive={journey.active}
        canvases={contextual.projections}
        showProvisional={showProvisional}
        {...composerProps}
        onReplyToTask={(target) => { replyToTask(target); selectWorkspaceChannel({ kind: "command" }); }}
        pendingAttachments={chatAttachments.pending}
        attachmentsInvalid={chatAttachments.invalid}
        uploadingAttachments={chatAttachments.uploading}
        {...(chatAttachments.failure === undefined
          ? {}
          : { attachmentFailure: chatAttachments.failure })}
        commands={commands}
        projectId={project} projects={projection.projects} gitChanges={projection.gitChanges}
        onReviewChanges={(change, path) => openDetailTab(gitChangesTab(change, path))}
        {...(historyTarget === undefined || commands.loadEarlierMessages === undefined
          ? {}
          : {
              onLoadEarlier: () => commands.loadEarlierMessages?.(
                historyTarget.channelId,
                historyTarget.before,
              ) ?? Promise.resolve(false),
            })}
        {...(projection.deliverySummary === undefined
          ? {}
          : { deliverySummary: projection.deliverySummary })}
        {...(projection.taskOutputSummaries === undefined ? {} : { taskOutputSummaries: projection.taskOutputSummaries })}
        onShowProvisional={setShowProvisional}
        onSelectFiles={(files) => void chatAttachments.uploadFiles(files)}
        onRemoveAttachment={chatAttachments.remove}
        onSelectManager={() => {
          if (manager !== undefined) {
            selectWorkspaceChannel({ kind: "command" });
          }
        }}
        onSelectAgent={(agentId) =>
          selectWorkspaceChannel({ kind: "agent", agentId })
        }

        onOpenOutput={openPreview}
        onOpenFile={openOutputFile}
        onOpenLink={openBrowserLink}
        {...(artifacts.openArtifact === undefined ? {} : { onOpenArtifact: artifacts.openArtifact })}
        {...(artifacts.openSavedFile === undefined ? {} : { onOpenSavedFile: artifacts.openSavedFile })}
        onOpenCanvas={contextual.open}
      /></Suspense>}

          <ContextualWorkspacePane
            projectId={project}
            visible={manager !== undefined && !sidebar.panelHidden}
            tabs={workspaceTabs.tabs}
            {...(workspaceTabs.activeTabId === undefined
              ? {}
              : { activeTabId: workspaceTabs.activeTabId })}
            dialogOpen={dialogOpen || sidebar.panelHidden}
            contextual={contextual}
            commands={commands}
            loadingClosedTasks={loadingClosedTasks}
            agentActivity={projection.agentActivity}
            results={{
              projectId: project,
              agents,
              taskUsageClient,
              changes: projection.gitChanges,
              deliveries: projection.taskOutputSummaries ?? (projection.deliverySummary?.output === undefined ? [] : [projection.deliverySummary]),
              truncated: projection.gitChangesTruncated === true || projection.taskOutputSummariesTruncated === true,
              onOpenFile: openOutputFile,
              onOpenLink: openBrowserLink,
              loadScreenshot: commands.loadEvidenceImage,
              onReview: (change, path) => openDetailTab(gitChangesTab(change, path)),
              client: commands.gitChanges,
              ...(artifacts.openArtifact === undefined ? {} : { onOpenArtifact: artifacts.openArtifact }),
              ...(artifacts.openSavedFile === undefined ? {} : { onOpenSavedFile: artifacts.openSavedFile }),
            }}
            recovery={projectSuspended || projectControlsUnavailable || commands.b === undefined ? undefined : {
              bootstrap: commands.b, projectId: project, projectRevision: projection.projectRevision,
              agentId: manager?.id, defaults: projection.humanWaitDefaults,
              onReset: commands.resetProject, onTakeoverDecision: commands.decideTaskTakeover,
            }}
            workHierarchy={projection.workHierarchy}
            {...(projection.memoryInspector === undefined
              ? {}
              : { memoryInspector: projection.memoryInspector })}
            {...(commands.b === undefined ? {} : { usageBootstrap: commands.b })}
            {...(taskUsageClient === undefined ? {} : { taskUsageClient })}
            {...(commands.memory === undefined
              ? {}
              : { memoryCommands: commands.memory })}
            agents={agents}
            {...(workCorrespondence.activeWorkItemRoute === undefined
              ? {}
              : { activeWorkItemRoute: workCorrespondence.activeWorkItemRoute })}
            onOpenThreadRoute={workCorrespondence.openThread}
            onOpenWorkItem={(id, key, title) => openDetailTab(workItemTab(id, key, title))}
            onOpenMemoryRecord={(id, title) => openDetailTab(memoryRecordTab(id, title))}
            onActivate={workspaceTabs.activate}
            onClose={workspaceTabs.close}
            onNewBrowserTab={openNewBrowserTab}
            onOpenBrowser={workspaceTabs.replace}
            {...(workspaceFiles === undefined ? {} : { workspaceFiles })}
            documentLinks={{
              onOpenLink: openBrowserLink,
              ...(artifacts.openArtifact === undefined ? {} : { onOpenArtifact: artifacts.openArtifact }),
              ...(artifacts.openSavedFile === undefined ? {} : { onOpenSavedFile: artifacts.openSavedFile }),
            }}
            {...(outputFiles === undefined ? {} : { outputFiles })}
            {...(browserTabs === undefined ? {} : { browser: browserTabs })}
            {...(deliveryPreview === undefined ? {} : { deliveryPreview })}
          />
        </CanvasChat>
        {(sidebar.codeActive || sidebar.files.tabs.length > 0) && <Suspense fallback={null}>
          <ProjectCodeWorkspace projectId={project} projectName={projectName} visible={sidebar.codeActive} files={sidebar.files}
            searchScope={sidebar.searchScope}
            {...(workspaceFiles === undefined ? {} : { workspaceFiles })}
            gitChangesClient={commands.gitChanges} historyOpen={panel.historyOpen} />
        </Suspense>}
      </main>

      {workspaceDialogs}
      {projectImport.chooser}
      {journey.launch}
      {settingsDialog}
      {phone.dialog}
    </div>
    </ApplicationMenuBar>
  );
}
