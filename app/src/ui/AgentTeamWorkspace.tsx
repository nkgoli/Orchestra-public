/** Compose service truth and human commands. */

import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useRef,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { useDecisionNavigation } from "./decision-navigation.js";
import type { OutgoingChatMessage } from "./outgoing-chat-message.js";
import { useProjectSearchShortcut } from "./use-project-search-shortcut.js";
import { useWorkspaceConversation } from "./use-workspace-conversation.js";
import { CodeReviewContext, ReviewCacheContext, type ReviewCache } from "./code-review-context.js";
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
import { managerSteerTarget } from "./factory-chat-projection.js";
import { OpeningWorkspaceChat } from "./OpeningWorkspaceChat.js";
import { AgentLiveOutput } from "./AgentLiveOutput.js";
const FactoryWorkspaceChat = lazy(async () => ({ default: (await import("./FactoryWorkspaceChat.js")).FactoryWorkspaceChat }));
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
import { useWorkspaceSettings } from "./use-workspace-settings.js";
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
const ProjectSearch = lazy(() => import("./ProjectSearch.js"));
const ProjectCodeWorkspace = lazy(() => import("./ProjectCodeWorkspace.js"));
import type { OverviewPage } from "./ProjectOverview.js";
const ProjectOverview = lazy(() => import("./ProjectOverview.js"));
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
export function AgentTeamWorkspace(props: AgentTeamWorkspaceProps) {
  const {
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
    deliveryPreview,
    outputFiles,
    workspaceFiles,
    browserTabs,
    designView,
    providerAccountBootstrap,
    initialPresentation,
    onPresentationChange,
  } = props;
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
  const { openAppSettings, settingsOpen, settingsDialog, connectionDiagnostics, autonomousObservations } =
    useWorkspaceSettings(props, setProjectEditor, setConnectionStatus);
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
  const [overview, setOverview] = useState<OverviewPage>();
  const overviewConnection = providerAccountBootstrap ?? commands.b;
  const openOverview = () => setOverview("health");
  const [searching, setSearching] = useState(false);
  const [messageTarget, setMessageTarget] = useState<{ id: string }>();
  const otherDialogOpen = overview !== undefined || searching || recentsOpen || settingsOpen || phone.open || editor !== undefined || projectEditor !== undefined || connectingAgent !== undefined ||
    projectImport.opened;
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const dialogOpen = menuOpen || viewMenuOpen || otherDialogOpen;
  const sidebar = useWorkspaceSidebar(project, initialPresentation, workspaceFiles);
  useProjectSearchShortcut(!dialogOpen && workspaceLaunched && !!manager, setSearching);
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
    projection, observe: commands.observeReadViews, searching: searching || overview === "releases",
    overview: overview === "health" || overview === "releases", sidebar, workspaceTabs, channel: activeChannel.kind,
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

  const { selectedAgent, canSend, conversation, visibleEntries, cardOnlyMessageIds, visibleProvisional, channelTitle, historyTarget, chatPositionKey } =
    useWorkspaceConversation(projection, activeChannel, manager, consultants, showProvisional, workCorrespondence.selectedConversation, commands.loadEarlierMessages);
  const managerCommunicable =
    !projectSuspended &&
    (projection.managerCommunication === undefined ||
      projection.managerCommunication.state === "ready" ||
      projection.managerCommunication.state === "responding");

  const reviewCache = useContext(ReviewCacheContext);
  const reviews = useMemo<ReviewCache>(() => reviewCache ?? { drafts: new Map() },
    [reviewCache, project, projection.scope.authorizationGeneration]);
  const designTalk = useDesignConversation(project, sidebar.designActive, openDesign);
  const journey = useWorkspaceJourney({ projectId: project, projection, manager, sidebar, designTalk, commands, communicable: managerCommunicable,
    paused: projectSuspended, resuming: projectResuming, unavailable: projectControlsUnavailable, onResumeProject, connect: setConnectingAgentId }); // ADR-492
  const artifacts = useArtifactsMenu(project, projection.workHierarchy, workspaceFiles,
    manager && { startPlan, openDesign: designTalk.open, phases: sidebar.phasesLayout }, openBrowserLink,
    (target) => openDetailTab(linkedDocumentTab(target)));
  const { draftSource, setDraft, sending, replyToTask, composerProps } = useHumanChatComposer({ projectId: project, commands, chatAttachments,
      canSend, projectSuspended, managerCommunicable, openingDraft: projectDraft, consultants,
      design: designTalk.inView, activeAgentAttempt: managerSteerTarget(projection, manager?.id) });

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
      ...(!setupShown && overviewConnection ? { overview: openOverview } : {}),
      memory: openMemory,
    } : {}),
  };

  const searchDialog = searching && manager && project && <Suspense fallback={null}>
    <ProjectSearch key={project + projection.scope.authorizationGeneration} projectId={project} projection={projection}
      manager={manager} consultants={consultants} showProvisional={showProvisional} loadingClosedTasks={loadingClosedTasks}
      files={workspaceFiles} revision={sidebar.searchScope.workspaceRevision} loadEarlier={commands.loadEarlierMessages}
      onClose={() => setSearching(false)}
      onTask={task => openDetailTab(workItemTab(task.id, task.key, task.title))}
      onMessage={(id, route) => {
        sidebar.showChat();
        setScreen("workspace");
        if (route) workCorrespondence.openThread(route);
        else selectWorkspaceChannel({ kind: "command" });
        setMessageTarget({ id });
      }}
      onRoom={roomId => { sidebar.showChat(); selectWorkspaceChannel({ kind: "chatroom", roomId }); }}
      onFile={(path, revision) => { setScreen("workspace"); sidebar.openCode(path, revision); }} />
  </Suspense>;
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
      onSearchProject={() => setSearching(true)}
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
    <WorkspaceToolbar projectName={projectName} {...(overviewConnection ? { onOverview: openOverview } : {})} actions={!setupShown} view={setupShown ? undefined : sidebar.views.view}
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
        {searchDialog}{workspaceDialogs}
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
        <CodeReviewContext.Provider value={{ projectId: project, changes: projection.gitChanges, ...reviews,
          send: manager && managerCommunicable && !projectControlsUnavailable && !sending && canSend ? commands.sendMessage : undefined,
          open: (change, path) => openDetailTab(gitChangesTab(change, path)) }}>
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
        onWorkflows={overviewConnection && activeChannel.kind === "command" ? () => setOverview("workflows") : undefined}
        imagePreviewsDisabled={imagePreviewsDisabled}
        key={chatPositionKey}
        scrollRestoration={{ key: chatPositionKey, positions: chatScrollPositions.current }}
        messageTarget={messageTarget} onMessageLocated={setMessageTarget}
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
              ...workspaceTabs.evidenceNavigation,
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
        </CodeReviewContext.Provider>
      </main>

      {overview && overviewConnection && <Suspense fallback={<div role="status">Opening project overview…</div>}>
        <ProjectOverview key={JSON.stringify([project, projection.scope.authorizationGeneration])}
          page={overview} onPage={setOverview} projection={projection} projectName={projectName} connection={overviewConnection}
          suspended={!!projectSuspended} stale={!!projectControlsUnavailable} readiness={autonomousObservations}
          onClose={() => setOverview(undefined)} onSettings={openAppSettings} onTeam={showTeamSetup}
          onWork={openWork} onUsage={openUsage} onChange={change => openDetailTab(gitChangesTab(change))}
          onTask={task => openDetailTab(workItemTab(task.id, task.key, task.title))}
          draftSource={draftSource} onCompose={() => {
            selectWorkspaceChannel({ kind: "command" }); sidebar.showChat();
            requestAnimationFrame(() => document.getElementById("manager-message")?.focus());
          }} />
      </Suspense>}
      {searchDialog}{workspaceDialogs}
      {projectImport.chooser}
      {journey.launch}
      {settingsDialog}
      {phone.dialog}
    </div>
    </ApplicationMenuBar>
  );
}
