/** Bind live project projections, command receipts and presentation recovery to one authenticated service instance. */

import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { parseCockpitViews, type CockpitDetailView } from "@orchestra/schemas/wire/views";
import { ApplicationMenuBar } from "./ApplicationMenuBar.js";
import { ProjectOpeningShell } from "./ProjectOpeningShell.js";
import { ReviewCacheContext, type ReviewCache } from "./code-review-context.js";
import { ReviewArchive } from "./review-archive.js";
import { createHumanChatDraft, needsFullComposer, type HumanChatDraftSource } from "./human-chat-draft.js";
import { copyTeam, createDefaultTeam } from "../core/project-team.js";
import {
  LiveCockpitClient,
  type CockpitPerformanceObservation,
  type LiveCockpitCommand,
} from "../client/live-cockpit.js";
import { ProjectOutputClient } from "../client/project-output.js";
import {
  DeliveryPreviewClient,
} from "../client/delivery-preview.js";
import type {
  DeliveryPreviewClientPort,
} from "../core/delivery-preview.js";
import type { OutputFileClientPort } from "../core/workspace-tabs.js";
import type { ProjectGitChangesPort } from "../core/project-git-changes.js";
import { CodingAgentReadinessClient } from "../client/coding-agent-readiness.js";
import type { RemoteWorkerClientPort } from "../client/remote-workers.js";
import { ProjectRegistryClient } from "../client/project-registry.js";
import type { ProjectArchiveClient } from "../client/project-archive.js";
import type { ProjectArchiveControls } from "../core/project-archive.js";
import type { ResearchRunClient } from "../client/research-run.js";
import type { ResearchRunControls } from "../core/research-run.js";
import { projectCreationFailureMessage } from "../core/project-registry.js";
import type {
  ProjectRegistryProjection,
  ProjectWorkspaceTeam,
  RegisteredProject,
} from "../core/project-registry.js";
import { diagnosticContext, isRetryableServiceReadFailure, isServiceConnectionFailure, ServiceRequestError } from "../client/service-request-error.js";
import { deliverAttention } from "../core/attention.js";
import { parseRoute } from "@orchestra/schemas/wire/routes";
import type {
  ConnectionBootstrap,
  DiagnosticsPort,
  NotificationPort,
  BrowserTabWebviewPort,
  DeliveryPreviewWebviewPort,
  DesignViewWebviewPort,
  KeychainPort,
  RuntimeDependenciesPort,
} from "../shell/ports.js";
import type { WorkspacePresentationSnapshot } from "./AgentTeamWorkspace.js";
import type { ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import { ProjectCockpit, type ProjectCockpitCommands } from "./ProjectCockpit.js";
import { type ProjectCockpitProjection } from "@orchestra/schemas/wire";
import {
  ProjectResumeStore,
  type ProjectResumeStorage,
} from "./project-resume-store.js";
import { useConnectionRecoveryDelay } from "./use-connection-recovery-delay.js";
import { EmptyProjectWorkspace } from "./EmptyProjectWorkspace.js";
import type { ProjectSummary } from "../core/project-summary.js";
import type { RequirementReviewProjection } from "../core/requirement-review.js";
import { DecisionNavigation, type DecisionTarget } from "./decision-navigation.js";
import type { PlanReviewProjection } from "../core/plan-review.js";
import { beginJourney } from "./project-journey.js";
import type {
  ChatHistoryPage,
  CommittedChatEntry,
  TeamConversationProjection,
} from "../core/chat-activity.js";

export interface LiveProjectCockpitProps {
  readonly openingDraft?: { readonly projectId: string; readonly source: HumanChatDraftSource };
  readonly bootstrap: ConnectionBootstrap;
  readonly notifications: NotificationPort;
  readonly diagnostics?: DiagnosticsPort;
  readonly deliveryPreviewWebview?: DeliveryPreviewWebviewPort;
  /** ADR-404: the desktop shell's isolated design view for HTML designs. */
  readonly designViewWebview?: DesignViewWebviewPort;
  readonly browserTabWebview?: BrowserTabWebviewPort;
  readonly keychain?: KeychainPort;
  readonly mcpBrowser?: import("../shell/ports.js").ShellPorts["mcpBrowser"];
  readonly projectWorkspaceSelection?: import("../shell/ports.js").ProjectWorkspaceSelectionPort;
  /** ADR-353: native save and open dialogs for project files. */
  readonly projectArchiveSelection?: import("../shell/ports.js").ProjectArchiveSelectionPort;
  /** ADR-353: replaceable for tests; the default talks to the service over loopback. */
  readonly projectArchiveClientFactory?: (bootstrap: ConnectionBootstrap) => Pick<ProjectArchiveClient,
    "readiness" | "exportProject" | "stageImport" | "commitImport" | "discardImport">;
  /** ADR-354: replaceable for tests; the default talks to the service over loopback. */
  readonly researchRunClientFactory?: (bootstrap: ConnectionBootstrap) => Pick<ResearchRunClient, "journal" | "control">;
  readonly runtimeDependencies?: RuntimeDependenciesPort;
  /** First start opens agents' official download pages through the desktop shell. */
  readonly agentDownloads?: import("../shell/ports.js").AgentDownloadsPort;
  readonly clientFactory?: (
    bootstrap: ConnectionBootstrap,
    observePerformance?: (
      observation: CockpitPerformanceObservation,
    ) => void,
  ) => LiveCockpitPort;
  readonly projectRegistryClientFactory?: (
    bootstrap: ConnectionBootstrap,
  ) => Pick<
    ProjectRegistryClient,
    "create" | "importDefinition" | "replaceTeam"
  > & Partial<Pick<ProjectRegistryClient, "load" | "activate" | "delete" | "openFolder" | "readFolder" | "rename">>;
  readonly outputFileClientFactory?: (
    bootstrap: ConnectionBootstrap,
  ) => OutputFileClientPort;
  /** Tests may inject the authenticated, commit-pinned project workspace client. */
  readonly workspaceFilesClientFactory?: (bootstrap: ConnectionBootstrap) => ProjectWorkspaceFilesPort;
  readonly deliveryPreviewClientFactory?: (
    bootstrap: ConnectionBootstrap,
  ) => DeliveryPreviewClientPort;
  /** Injected for deterministic tests; production uses the WebView's per-user storage. */
  readonly projectResumeStorage?: ProjectResumeStorage;
  /** Durable shell backup of the last viewed ID, never project or execution authority. */
  readonly projectNavigation?: import("../shell/ports.js").ProjectNavigationPort;
  /** Reacquire native bootstrap when an established service instance disappears. */
  readonly onServiceDisconnected?: () => void;
  /** Keeps the mounted workspace inspection-only while native supervision replaces the service. */
  readonly serviceRecovering?: boolean;
}

type LiveCockpitPort = Pick<
  LiveCockpitClient,
  "load" | "dispatch" | "postMessage" | "watch"
> & Partial<Pick<
  LiveCockpitClient,
  "uploadChatAttachment" | "loadChatAttachmentPreview" | "loadChatImage" | "loadEvidenceImage" | "loadHistory" | "loadOpeningChat" | "postMessageReceipt" | "confirmMessageReceipt"
>>;

type PendingOutgoingChatMessage = import("./outgoing-chat-message.js").OutgoingChatMessage & {
  readonly serviceInstanceId: string;
  readonly authorizationGeneration: string;
};

/** A local send preview never invents a committed message, timestamp, ordering or delivery fact. */
function outgoingMessageVisible(message: PendingOutgoingChatMessage, projection: ProjectCockpitProjection, instanceId: string): boolean {
  if (message.serviceInstanceId !== instanceId || message.authorizationGeneration !== projection.scope.authorizationGeneration ||
      message.projectId !== projection.loadedProjectId || message.channelId !== projection.selectedChannelId) return false;
  if (message.messageId !== undefined && projection.committed.some(entry => entry.kind === "message" && entry.messageId === message.messageId)) return false;
  return message.state !== "sent" || message.channelVersion === undefined || projection.selectedChannelVersion < message.channelVersion;
}

type LoadState =
  | { readonly status: "loading"; readonly retrying?: boolean; readonly registry?: ProjectRegistryProjection;
      readonly conversation?: { readonly client: LiveCockpitPort; readonly projectId: string; readonly messages: ChatHistoryPage["messages"]; readonly controls?: ChatHistoryPage["controls"] } }
  | {
      readonly status: "empty";
      readonly registry: ProjectRegistryProjection;
    }
  | {
      readonly status: "ready";
      readonly confirmedAt: number;
      readonly client: LiveCockpitPort;
      readonly projection: ProjectCockpitProjection;
      readonly readFailure?: { readonly diagnosticId?: string; readonly retrying?: boolean };
    }
  | {
      readonly status: "failed";
      readonly reason: string;
      readonly diagnosticId?: string;
      readonly registry?: ProjectRegistryProjection;
    };

/** Construct the authenticated HTTP/SSE cockpit client with optional bounded performance observations. */
const defaultClientFactory = (
  bootstrap: ConnectionBootstrap,
  observePerformance?: (
    observation: CockpitPerformanceObservation,
  ) => void,
): LiveCockpitPort =>
  new LiveCockpitClient(bootstrap, undefined, undefined, {
    ...(observePerformance === undefined ? {} : { observePerformance }),
  });

/** Construct the submitted-output client for this authenticated bootstrap. */
const defaultOutputFileClientFactory = (
  bootstrap: ConnectionBootstrap,
): OutputFileClientPort => new ProjectOutputClient(bootstrap);

/** Expose repository read operations through one lazily imported workspace-files client. */
const defaultWorkspaceFilesClientFactory = (bootstrap: ConnectionBootstrap): ProjectWorkspaceFilesPort => {
  let client: Promise<ProjectWorkspaceFilesPort> | undefined;

  /** Memoize the authenticated client import used by this adapter’s forwarded operations. */
  const load = () => client ??= import("../client/project-workspace-files.js")
    .then(({ createProjectWorkspaceFilesClient }) => createProjectWorkspaceFilesClient(bootstrap));
  return {
    listFolderDirectory: async (request) => (await load()).listFolderDirectory!(request),
    searchFolder: async (request) => (await load()).searchFolder!(request),
    listBranches: async (request) => (await load()).listBranches!(request),
    listDirectory: async (request) => (await load()).listDirectory(request),
    readFile: async (request) => (await load()).readFile(request),
    // ADR-387: Code mode reads, saves and deletes the project's current files.
    readCurrentFile: async (request) => (await load()).readCurrentFile!(request),
    writeFile: async (request) => (await load()).writeFile!(request),
    deleteFile: async (request) => (await load()).deleteFile!(request),
    listArtifacts: async (request) => (await load()).listArtifacts!(request),
    readArtifact: async (request) => (await load()).readArtifact!(request),
    readLinkedFile: async (request) => (await load()).readLinkedFile!(request),
    readArtifactMedia: async (request) => (await load()).readArtifactMedia!(request),
  };
};

/** Construct the registry client that owns project creation, activation and roster commands. */
const defaultProjectRegistryClientFactory = (
  bootstrap: ConnectionBootstrap,
): Pick<
  ProjectRegistryClient,
  "create" | "importDefinition" | "replaceTeam" | "load" | "activate" | "delete"
> & Partial<Pick<ProjectRegistryClient, "openFolder" | "readFolder">> => new ProjectRegistryClient(bootstrap);

/** ADR-353: load the archive client, and its wire validator, only when export or import is used. */
const defaultProjectArchiveClientFactory = (bootstrap: ConnectionBootstrap): Pick<ProjectArchiveClient,
  "readiness" | "exportProject" | "stageImport" | "commitImport" | "discardImport"> => {
  let client: Promise<ProjectArchiveClient> | undefined;
  const load = () => client ??= import("../client/project-archive.js").then(({ ProjectArchiveClient }) => new ProjectArchiveClient(bootstrap));
  return {
    readiness: async (projectId, signal) => (await load()).readiness(projectId, signal),
    exportProject: async (projectId, selectionId, idempotencyKey) => (await load()).exportProject(projectId, selectionId, idempotencyKey),
    stageImport: async (selectionId) => (await load()).stageImport(selectionId),
    commitImport: async (preview, workspaceSelectionId, idempotencyKey) => (await load()).commitImport(preview, workspaceSelectionId, idempotencyKey),
    discardImport: async (importId) => (await load()).discardImport(importId),
  };
};

/** ADR-354: load the research client, and its wire validator, only when a research card reads or steers its run. */
const defaultResearchRunClientFactory = (bootstrap: ConnectionBootstrap): Pick<ResearchRunClient, "journal" | "control"> => {
  let client: Promise<ResearchRunClient> | undefined;
  const load = () => client ??= import("../client/research-run.js").then(({ ResearchRunClient }) => new ResearchRunClient(bootstrap));
  return {
    journal: async (projectId, workItemId, after, signal) => (await load()).journal(projectId, workItemId, after, signal),
    control: async (projectId, workItemId, action, idempotencyKey, limits) => (await load()).control(projectId, workItemId, action, idempotencyKey, limits),
  };
};

/** Construct the service client for Preview observation and lifecycle requests. */
const defaultDeliveryPreviewClientFactory = (
  bootstrap: ConnectionBootstrap,
): DeliveryPreviewClientPort => new DeliveryPreviewClient(bootstrap);
const LIVE_UPDATES_DISCONNECTED_MESSAGE =
  "Live updates disconnected. The displayed project state may be stale.";

/**
 * Authenticated loopback composition for the project cockpit.
 *
 * A command never mutates the projection optimistically. The component reloads server
 * truth after the sidecar accepts it. Local outgoing previews are labeled separately and
 * reconcile with the service receipt; they never become committed projection entries.
 */
export function LiveProjectCockpit({
  openingDraft,
  bootstrap,
  notifications,
  diagnostics,
  deliveryPreviewWebview,
  designViewWebview,
  browserTabWebview,
  keychain,
  mcpBrowser,
  projectWorkspaceSelection,
  projectArchiveSelection,
  projectArchiveClientFactory = defaultProjectArchiveClientFactory,
  researchRunClientFactory = defaultResearchRunClientFactory,
  runtimeDependencies,
  agentDownloads,
  clientFactory = defaultClientFactory,
  projectRegistryClientFactory = defaultProjectRegistryClientFactory,
  outputFileClientFactory = defaultOutputFileClientFactory,
  workspaceFilesClientFactory = defaultWorkspaceFilesClientFactory,
  deliveryPreviewClientFactory = defaultDeliveryPreviewClientFactory,
  projectResumeStorage = window.localStorage,
  projectNavigation: navigationBackup,
  onServiceDisconnected,
  serviceRecovering = false,
}: LiveProjectCockpitProps) {
  const selectProjectWorkspace = useMemo(
    () => projectWorkspaceSelection === undefined ? undefined
      : (mode: import("../shell/ports.js").ProjectWorkspaceSelectionMode) => projectWorkspaceSelection.select(mode),
    [projectWorkspaceSelection],
  );
  const projectResumeStore = useMemo(
    () => new ProjectResumeStore(projectResumeStorage),
    [projectResumeStorage],
  );
  const client = useMemo(
    () => {
      const operationId = `cockpit-${crypto.randomUUID()}`;
      return clientFactory(
        bootstrap,
        diagnostics === undefined
          ? undefined
          : (observation) => {
              void recordPerformance(diagnostics, observation, operationId);
            },
      );
    },
    [bootstrap, clientFactory, diagnostics],
  );
  const outputFileClient = useMemo(
    () => outputFileClientFactory(bootstrap),
    [bootstrap, outputFileClientFactory],
  );
  const workspaceFilesClient = useMemo(
    () => workspaceFilesClientFactory?.(bootstrap),
    [bootstrap, workspaceFilesClientFactory],
  );
  const gitChangesClient = useMemo<ProjectGitChangesPort>(() => {
    let client: Promise<ProjectGitChangesPort> | undefined;

    /** Memoize the authenticated client import used by this adapter’s forwarded operations. */
    const load = () => client ??= import("../client/project-git-changes.js")
      .then(({ createProjectGitChangesClient }) => createProjectGitChangesClient(bootstrap))
      .catch((error: unknown) => { client = undefined; throw error; });
    return {
      readSummary: async (...args) => (await load()).readSummary(...args),
      readDiff: async (...args) => (await load()).readDiff(...args),
      readHistory: async (...args) => (await load()).readHistory!(...args),
      readHistoryDiff: async (...args) => (await load()).readHistoryDiff!(...args),
    };
  }, [bootstrap]);
  const codingAgentReadiness = useMemo(
    () => new CodingAgentReadinessClient(bootstrap),
    [bootstrap],
  );
  // Remote workers are managed from Settings, so their client loads on first use, as the workspace-files client does.
  const remoteWorkers = useMemo((): RemoteWorkerClientPort => {
    let client: Promise<RemoteWorkerClientPort> | undefined;
    const load = () => client ??= import("../client/remote-workers.js").then(({ RemoteWorkerClient }) => new RemoteWorkerClient(bootstrap));
    return {
      list: async (signal) => (await load()).list(signal),
      sharingProfiles: async (signal) => (await load()).sharingProfiles(signal),
      scanNearby: async (signal) => (await load()).scanNearby(signal),
      pairingCode: async (advertiseHost, signal) => (await load()).pairingCode(advertiseHost, signal),
      enroll: async (pairingCode, signal) => (await load()).enroll(pairingCode, signal),
      revoke: async (nodeId, signal) => (await load()).revoke(nodeId, signal),
      stopSharing: async (signal) => (await load()).stopSharing(signal),
    };
  }, [bootstrap]);
  const deliveryPreviewClient = useMemo(
    () => deliveryPreviewClientFactory(bootstrap),
    [bootstrap, deliveryPreviewClientFactory],
  );
  const projectRegistryClient = useMemo(
    () => projectRegistryClientFactory(bootstrap),
    [bootstrap, projectRegistryClientFactory],
  );
  const projectArchiveClient = useMemo(
    () => projectArchiveClientFactory(bootstrap),
    [bootstrap, projectArchiveClientFactory],
  );
  const researchRunClient = useMemo(() => researchRunClientFactory(bootstrap), [bootstrap, researchRunClientFactory]);
  const creationObservers = useRef(new Set<AbortController>());
  const folderOpening = useRef(false);
  const folderCreates = useRef(new Map<string, { readonly project: import("../client/project-registry.js").CreateProjectInput;
    readonly version: number; readonly key: string }>());
  const readProjectFolder = useMemo(() => projectRegistryClient.readFolder?.bind(projectRegistryClient), [projectRegistryClient]);
  useEffect(() => {
    const observers = creationObservers.current;
    return () => { for (const observer of observers) observer.abort(); observers.clear(); };
  }, [projectRegistryClient]);
  const registryLifecycleEnabled =
    clientFactory === defaultClientFactory ||
    projectRegistryClientFactory !== defaultProjectRegistryClientFactory;
  const restoredProjectId = useMemo(
    () => projectResumeStore.projectCandidates()[0],
    [projectResumeStore],
  );
  const initialRestorePending = useRef(true);
  // Session-only. Project resume storage must never contain unsent text or attachment references.
  const projectDrafts = useRef(new Map<string, HumanChatDraftSource>());
  const reviewCaches = useRef(new Map<string, ReviewCache>());
  const [{ projectId, source: openingSource }, setOpeningProject] = useState<{
    projectId?: string; source?: HumanChatDraftSource;
  }>(() => restoredProjectId === undefined ? {} : {
    projectId: restoredProjectId,
    source: openingDraft?.projectId === restoredProjectId ? openingDraft.source : createHumanChatDraft(),
  });
  const setProjectId = (id: string | undefined): void => {
    const source = id === undefined ? undefined : projectDrafts.current.get(id) ?? createHumanChatDraft();
    setOpeningProject(current => current.projectId === id ? current : id && source ? { projectId: id, source } : {});
  };
  const [resumeRequiredProjectId, setResumeRequiredProjectId] = useState<
    string | undefined
  >(() =>
    restoredProjectId !== undefined &&
      projectResumeStore.requiresExplicitResume(
        restoredProjectId,
        bootstrap.instanceId,
      )
      ? restoredProjectId
      : undefined,
  );
  const [resumingProject, setResumingProject] = useState(false);
  // UI-106/157: keep the picker visible across deletion of its loaded workspace.
  const [decisionTarget, setDecisionTarget] = useState<DecisionTarget>();
  const pendingDecision = useRef<DecisionTarget | undefined>(undefined);
  const [recentsOpen, setRecentsOpen] = useState(false);
  const [failurePickerOpen, setFailurePickerOpen] = useState(false);
  const resumeInFlight = useRef(0);
  const [reload, setReload] = useState(0);
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [outgoingMessages, setOutgoingMessages] = useState<readonly PendingOutgoingChatMessage[]>([]);
  // Drop reconciled or revoked previews; the canonical projection is never modified optimistically.
  useEffect(() => {
    if (state.status !== "ready") return;
    setOutgoingMessages(current => {
      const next = current.filter(message => outgoingMessageVisible(message, state.projection, bootstrap.instanceId));
      return next.length === current.length ? current : next;
    });
  }, [state, outgoingMessages, bootstrap.instanceId]);
  const navigationWrites = useRef(Promise.resolve());
  const backedUpProject = useRef<string | undefined>(undefined);
  const displayedProjectId = state.status === "ready" ? state.projection.loadedProjectId : undefined;
  useEffect(() => {
    if (navigationBackup === undefined || displayedProjectId === undefined || backedUpProject.current === displayedProjectId) return;
    // Serialize navigation writes so a slow preceding save cannot overwrite a later selection.
    backedUpProject.current = displayedProjectId;
    navigationWrites.current = navigationWrites.current
      .then(() => navigationBackup.write(displayedProjectId))
      .catch(() => { if (backedUpProject.current === displayedProjectId) backedUpProject.current = undefined; });
  }, [displayedProjectId, navigationBackup]);
  const [commandFailure, setCommandFailureState] = useState<string>();
  const commandFailureGeneration = useRef(0);
  /** Fence delayed diagnostic receipts when a notification is dismissed, replaced or retried. */
  const setCommandFailure = useCallback((value: SetStateAction<string | undefined>) => {
    commandFailureGeneration.current += 1;
    setCommandFailureState(value);
  }, []);
  const [commandDiagnosticId, setCommandDiagnosticId] = useState<string>();
  const [recoverableCommand, setRecoverableCommand] =
    useState<LiveCockpitCommand>();
  const [feedDisconnected, setFeedDisconnected] = useState(false);
  const [feedFailureVisible, setFeedFailureVisible] = useState(false);
  const [feedDiagnosticId, setFeedDiagnosticId] = useState<string>();
  const projectionRetrying = state.status === "ready" && state.readFailure?.retrying === true;
  const projectionRecoveryTimedOut = useConnectionRecoveryDelay(projectionRetrying && !serviceRecovering,
    state.status === "ready" ? `${state.projection.loadedProjectId}:${reload}` : undefined);
  const projectReadOnly = state.status === "failed" || state.status === "loading" ||
    state.status === "ready" && (state.readFailure !== undefined || feedDisconnected ||
      projectId !== undefined && state.projection.loadedProjectId !== projectId);
  const activeProjectReadOnly = useRef(projectReadOnly);
  activeProjectReadOnly.current = projectReadOnly;
  const activeSessionAuthorization = useRef(bootstrap.sessionAuthorization);
  activeSessionAuthorization.current = bootstrap.sessionAuthorization;
  const activeProjectScope = useRef<{ readonly projectId: string; readonly generation: string; readonly instanceId: string } | undefined>(undefined);
  activeProjectScope.current = state.status === "ready" && (projectId === undefined || state.projection.loadedProjectId === projectId)
    ? { projectId: state.projection.loadedProjectId, generation: state.projection.scope.authorizationGeneration, instanceId: bootstrap.instanceId }
    : undefined;
  const openingPage = state.status === "loading" && !state.retrying && !serviceRecovering &&
    state.conversation?.client === client && state.conversation.projectId === projectId ? state.conversation : undefined;
  const openingControls = openingPage?.controls;
  const chatScope = useRef<typeof activeProjectScope.current>(undefined);
  chatScope.current = activeProjectScope.current ?? (openingControls !== undefined && projectId !== undefined
    ? { projectId, generation: openingControls.authorizationGeneration, instanceId: bootstrap.instanceId } : undefined);
  const [feedReconnect, setFeedReconnect] = useState(0);
  const loadedProjectId = useRef<string | undefined>(undefined);
  const projectNavigation = useRef(0);
  const activeInstanceId = useRef(bootstrap.instanceId);
  const activeServiceRecovering = useRef(serviceRecovering);
  activeServiceRecovering.current = serviceRecovering;
  const workspacePresentations = useRef(
    new Map<string, WorkspacePresentationSnapshot>(),
  );
  const presentationGenerations = useRef(new Map<string, string>());
  const [readViews, setReadViews] = useState<{ projectId: string; views: readonly CockpitDetailView[] }>();
  const readViewsRef = useRef(readViews);
  readViewsRef.current = readViews;
  const projectionReadSequence = useRef(0);
  /** Canonicalize visible detail views and avoid reloading when the requested view set is unchanged. */
  const observeReadViews = useCallback((id: string, views: readonly CockpitDetailView[]) => {
    const selected = parseCockpitViews(views);
    setReadViews(previous => previous?.projectId === id && previous.views.join(",") === selected.join(",")
      ? previous : { projectId: id, views: selected });
  }, []);
  const selectedReadViews = readViews !== undefined && readViews.projectId === (projectId ?? loadedProjectId.current) ? readViews.views : [];
  const readViewsKey = selectedReadViews.join(",");

  useEffect(() => {
    activeServiceRecovering.current = serviceRecovering;
    if (activeInstanceId.current === bootstrap.instanceId) return;
    activeInstanceId.current = bootstrap.instanceId;
    const currentProjectId = loadedProjectId.current ?? projectId;
    if (currentProjectId !== undefined) {
      setResumeRequiredProjectId(
        projectResumeStore.requiresExplicitResume(
          currentProjectId,
          bootstrap.instanceId,
        )
          ? currentProjectId
          : undefined,
      );
    }
    if (feedDisconnected) {
      setFeedDisconnected(false);

      setCommandFailure((current) =>
        current === LIVE_UPDATES_DISCONNECTED_MESSAGE ? undefined : current,
      );
      setCommandDiagnosticId(undefined);
    }
  }, [
    bootstrap.instanceId,
    feedDisconnected,
    projectId,
    projectResumeStore,
    serviceRecovering,
  ]);
  type PendingRoomMessage = {
    readonly metadata?: import("../core/human-chat-command.js").HumanChatMetadata;
    readonly generation: string;
    readonly projectId: string;
    readonly channelId: string;
    readonly content: string;
    readonly attachmentIds: readonly string[];
    readonly idempotencyKey: string;
    readonly expectedVersion: number;
  };
  const roomAttempts = useRef(new Map<string, { pending: PendingRoomMessage | undefined; sending: AbortController | undefined }>());
  useEffect(() => {
    const attempts = roomAttempts.current;
    // Retire the transport when its session is replaced. The durable command stays with its project and grant.
    return () => { for (const attempt of attempts.values()) attempt.sending?.abort(); };
  }, [bootstrap.instanceId, bootstrap.sessionAuthorization, bootstrap.serviceBaseUrl]);
  const pendingRequirementReview = useRef<{
    readonly key: string;
    readonly idempotencyKey: string;
  } | undefined>(undefined);
  const pendingPlanReview = useRef<{
    readonly key: string;
    readonly idempotencyKey: string;
  } | undefined>(undefined);
  const pendingProjectPlanDecision = useRef<{
    readonly key: string;
    readonly idempotencyKey: string;
  } | undefined>(undefined);
  const pendingTaskTakeover = useRef<{
    readonly key: string;
    readonly idempotencyKey: string;
  } | undefined>(undefined);
  const pendingAgentQuestion = useRef<{
    readonly key: string;
    readonly idempotencyKey: string;
  } | undefined>(undefined);
  const pendingProjectReset = useRef<{
    readonly key: string;
    readonly idempotencyKey: string;
  } | undefined>(undefined);
  const pendingResearchControl = useRef<{
    readonly key: string;
    readonly idempotencyKey: string;
  } | undefined>(undefined);
  /**
   * ADR-354: a research card reads its journal and sends the human's controls; one key serves the same control until the
   * service confirms it. Stable per project, so a re-render never cancels a journal read in flight.
   */
  const researchProjectId = state.status === "ready" ? state.projection.loadedProjectId : "";
  const researchRuns = useMemo<ResearchRunControls>(() => ({
    journal: (workItemId, after, signal) => researchRunClient.journal(researchProjectId, workItemId, after, signal),
    async control(workItemId, action, limits) {
      if (activeProjectReadOnly.current) throw new Error("COCKPIT_VIEW_STALE");
      const key = JSON.stringify([researchProjectId, workItemId, action, limits ?? null]);
      const idempotencyKey = pendingResearchControl.current?.key === key ? pendingResearchControl.current.idempotencyKey : crypto.randomUUID();
      pendingResearchControl.current = { key, idempotencyKey };
      try {
        const receipt = await researchRunClient.control(researchProjectId, workItemId, action, idempotencyKey, limits);
        pendingResearchControl.current = undefined;
        setReload((value) => value + 1);
        return receipt;
      } catch (error: unknown) {
        await recordFailure(diagnostics, "APP_PROJECT_COMMAND_FAILED", error, idempotencyKey);
        throw error;
      }
    },
  }), [researchRunClient, researchProjectId, diagnostics]);
  const extendedHistoryChannels = useRef(new Set<string>());

  /** A different project or grant cannot reuse a pending draft's command identity. */
  const clearPendingProjectCommands = (): void => {
    setOutgoingMessages([]);
    pendingRequirementReview.current = undefined;
    pendingPlanReview.current = undefined;
    pendingProjectPlanDecision.current = undefined;
    pendingTaskTakeover.current = undefined;
    pendingAgentQuestion.current = undefined;
    pendingProjectReset.current = undefined;
    pendingResearchControl.current = undefined;
    setRecoverableCommand(undefined);
    setCommandFailure(undefined);
    setCommandDiagnosticId(undefined);
  };

  /** Purge presentation caches before mounting a newly authorized snapshot. */
  const discardProjectPresentation = (id: string): void => {
    if (pendingDecision.current?.projectId === id) pendingDecision.current = undefined;
    setDecisionTarget(current => current?.projectId === id ? undefined : current);
    const draft = projectDrafts.current.get(id) ?? (projectId === id ? openingSource : undefined);
    draft?.reset();
    projectDrafts.current.delete(id);
    const prior = reviewCaches.current.get(id);
    reviewCaches.current.delete(id);
    void prior?.archive?.clear().catch(() => { /* Revocation is immediate even if local storage is unavailable. */ });
    roomAttempts.current.get(id)?.sending?.abort();
    roomAttempts.current.delete(id);
    setOpeningProject(current => current.projectId === id ? { projectId: id } : current);
    workspacePresentations.current.delete(id);
    presentationGenerations.current.delete(id);
    for (const key of extendedHistoryChannels.current) {
      if (key.startsWith(`${id}\0`)) extendedHistoryChannels.current.delete(key);
    }
  };

  const discardLostAccess = (id: string | undefined, error: unknown): void => {
    if (id !== undefined) discardProjectPresentation(id);
    if (error instanceof ServiceRequestError && error.status === 401) {
      for (const otherId of projectDrafts.current.keys()) discardProjectPresentation(otherId);
    }
  };

  const discardPriorGeneration = (projection: ProjectCockpitProjection): void => {
    const prior = activeProjectScope.current;
    const generation = presentationGenerations.current.get(projection.loadedProjectId) ??
      (prior?.projectId === projection.loadedProjectId ? prior.generation : undefined);
    const changed = generation !== undefined && generation !== projection.scope.authorizationGeneration;
    if (changed) {
      discardProjectPresentation(projection.loadedProjectId);
      clearPendingProjectCommands();
    }
    if (!projectDrafts.current.has(projection.loadedProjectId)) {
      const opening = !changed && projectId === projection.loadedProjectId ? openingSource : undefined;
      projectDrafts.current.set(projection.loadedProjectId, opening ?? createHumanChatDraft());
    }
    if (!reviewCaches.current.has(projection.loadedProjectId)) {
      reviewCaches.current.set(projection.loadedProjectId, { drafts: new Map(), archive: new ReviewArchive(projection.scope) });
    }
    presentationGenerations.current.set(projection.loadedProjectId, projection.scope.authorizationGeneration);
    if (pendingDecision.current?.projectId === projection.loadedProjectId) {
      setDecisionTarget(pendingDecision.current);
      pendingDecision.current = undefined;
    }
  };

  /** Record project navigation and derive its resume requirement without activating the project. */
  const selectProjectForInspection = (targetProjectId: string, name?: string): void => {
    pendingDecision.current = undefined;
    setDecisionTarget(undefined);
    projectNavigation.current += 1;
    activeProjectReadOnly.current = true;
    if (targetProjectId !== chatScope.current?.projectId) chatScope.current = undefined;
    if (targetProjectId !== loadedProjectId.current) activeProjectScope.current = undefined;
    if (targetProjectId !== loadedProjectId.current) clearPendingProjectCommands();
    setFailurePickerOpen(false);
    const projects = state.status === "ready" ? state.projection.projects : state.registry?.projects;
    projectResumeStore.selectProject(targetProjectId, name ?? projects?.find(({ id }) => id === targetProjectId)?.name);
    if (targetProjectId !== (projectId ?? loadedProjectId.current)) {
      // Retire outstanding reads as soon as the human navigates, before the effect cleans them up.
      projectionReadSequence.current += 1;
      setState({ status: "loading" });
    }
    setResumeRequiredProjectId(
      projectResumeStore.requiresExplicitResume(
        targetProjectId,
        bootstrap.instanceId,
      )
        ? targetProjectId
        : undefined,
    );
    setProjectId(targetProjectId);
  };

  const decisionNavigation = {
    bootstrap,
    target: decisionTarget,
    clear: () => setDecisionTarget(undefined),
    open: (target: DecisionTarget) => {
      // Read the selected project again even when we are already there. Never answer from an index row.
      if (target.projectId !== loadedProjectId.current || state.status !== "ready") selectProjectForInspection(target.projectId);
      else setReload(value => value + 1);
      pendingDecision.current = target;
    },
  };

  useEffect(() => {
    if (serviceRecovering) return;
    const abort = new AbortController();
    const readSequence = ++projectionReadSequence.current;
    let registryForFailure: ProjectRegistryProjection | undefined;
    let openingChat: AbortController | undefined;
    // A scope switch never leaves the old project's frame presented as the new project.
    // A same-project invalidation keeps the mounted presentation and its Tier-D draft.
    if (
      loadedProjectId.current === undefined ||
      (projectId !== undefined && projectId !== loadedProjectId.current)
    ) {
      setState({ status: "loading" });
    }

    /** Check the registry selection before loading a cockpit projection; absent projects return the catalog view. */
    const loadSelected = async (): Promise<ProjectCockpitProjection | undefined> => {
      if (registryLifecycleEnabled && projectRegistryClient.load !== undefined) {
        const registry = await projectRegistryClient.load(abort.signal);
        if (abort.signal.aborted || readSequence !== projectionReadSequence.current) return undefined;
        registryForFailure = registry;
        const available = new Set(registry.projects.map(project => project.id));
        for (const id of projectDrafts.current.keys()) {
          if (id !== projectId && !available.has(id)) discardProjectPresentation(id);
        }
        const selected =
          projectId === undefined
            ? undefined
            : registry.projects.find(({ id }) => id === projectId);
        if (selected === undefined) {
          if (projectId !== undefined) {
            discardProjectPresentation(projectId);
            if (loadedProjectId.current === projectId) loadedProjectId.current = undefined;
          }
          let recent = initialRestorePending.current ? projectResumeStore.projectCandidates().find(id =>
            id !== projectId && registry.projects.some(project => project.id === id)) : undefined;
          if (recent === undefined && initialRestorePending.current && navigationBackup !== undefined) {
            const saved = await navigationBackup.read().catch(() => undefined);
            if (abort.signal.aborted || readSequence !== projectionReadSequence.current) return undefined;
            if (saved !== undefined && registry.projects.some(project => project.id === saved)) recent = saved;
          }
          if (recent !== undefined) {
            if (projectId !== undefined) projectResumeStore.forgetProject(projectId);
            projectResumeStore.selectProject(recent, registry.projects.find(({ id }) => id === recent)?.name);
            setResumeRequiredProjectId(projectResumeStore.requiresExplicitResume(recent, bootstrap.instanceId) ? recent : undefined);
            setProjectId(recent);
            return undefined;
          }
          if (projectId !== undefined) {
            projectResumeStore.forgetProject(projectId);
            setResumeRequiredProjectId(undefined);
            setProjectId(undefined);
          }
          initialRestorePending.current = false;
          if (!abort.signal.aborted) setState({ status: "empty", registry });
          return undefined;
        }
        setState(current => current.status === "loading" ? { ...current, registry } : current);
        if (loadedProjectId.current !== selected.id && client.loadOpeningChat !== undefined) {
          openingChat = new AbortController();
          const signal = openingChat.signal;
          void client.loadOpeningChat(selected.id, signal).then(({ messages, controls }) => {
            if (signal.aborted || abort.signal.aborted || readSequence !== projectionReadSequence.current) return;
            if (controls && openingSource && !projectDrafts.current.has(selected.id)) {
              projectDrafts.current.set(selected.id, openingSource);
              presentationGenerations.current.set(selected.id, controls.authorizationGeneration);
            }
            setState(current => current.status === "loading"
              ? { ...current, conversation: { client, projectId: selected.id, messages, controls } } : current);
          }).catch(() => { /* The full cockpit read owns recovery. */ });
        }
      }
      initialRestorePending.current = false;
      try {
        const projection = await client.load(projectId, abort.signal, selectedReadViews);
        if (projectId !== undefined && projection.loadedProjectId !== projectId) throw new Error("COCKPIT_PROJECTION_INVALID");
        return projection;
      } finally {
        openingChat?.abort();
      }
    };
    /** Retry only the read; loading a project never activates work or resends a command. */
    const loadWithRecovery = async (): Promise<ProjectCockpitProjection | undefined> => {
      let retryDelay = 1_000;
      let failureReported = false;
      for (;;) {
        abort.signal.throwIfAborted();
        try { return await loadSelected(); }
        catch (error) {
          if (abort.signal.aborted || !isRetryableServiceReadFailure(error)) throw error;
          if (readSequence !== projectionReadSequence.current) return undefined;
          activeProjectReadOnly.current = true;
          setState(current => current.status === "ready" && (projectId === undefined || current.projection.loadedProjectId === projectId)
            ? { ...current, readFailure: { ...current.readFailure, retrying: true } }
            : { status: "loading", retrying: true, ...(registryForFailure === undefined ? {} : { registry: registryForFailure }) });
          if (!failureReported) {
            failureReported = true;
            void recordFailure(diagnostics, "APP_PROJECT_LOAD_FAILED", error);
          }
          await waitForProjectionRetry(Math.max(retryDelay, error.retryAfterMs ?? 0), abort.signal);
          retryDelay = Math.min(retryDelay * 2, 10_000);
        }
      }
    };
    void loadWithRecovery()
      .then((projection) => {
        if (!abort.signal.aborted && projection !== undefined && readSequence === projectionReadSequence.current) {
          const editingOpeningDraft = loadedProjectId.current !== projection.loadedProjectId &&
            projectId === projection.loadedProjectId && Boolean(openingSource?.getSnapshot().draft);
          discardPriorGeneration(projection);
          loadedProjectId.current = projection.loadedProjectId;
          projectResumeStore.selectProject(projection.loadedProjectId, projection.scope.projectName);
          if (projection.workspaceTeam !== undefined) {
            const restored = projectResumeStore.restorePresentation(
              {
                id: projection.loadedProjectId,
                revision: projection.projectRevision,
                team: projection.workspaceTeam,
              },
              projection.scope.authorizationGeneration,
            );
            if (restored !== undefined) {
              workspacePresentations.current.set(
                projection.loadedProjectId,
                editingOpeningDraft && projection.workspaceTeam.manager !== undefined
                  ? { ...restored, screen: "workspace", workspaceLaunched: true, sidebarTab: "chat", activeChannel: { kind: "command" } }
                  : restored,
              );
            } else workspacePresentations.current.delete(projection.loadedProjectId);
          }

          setState((current) => ({
            status: "ready",
            confirmedAt: Date.now(),
            client,
            projection: current.status === "ready"
              ? preserveLoadedHistory(
                  current.projection,
                  projection,
                  extendedHistoryChannels.current,
                )
              : projection,
          }));
        }
      })
      .catch(async (error: unknown) => {
        if (abort.signal.aborted || readSequence !== projectionReadSequence.current) return;
        const accessLost = isProjectAccessLost(error);
        activeProjectReadOnly.current = true;
        if (accessLost) {
          discardLostAccess(projectId ?? loadedProjectId.current, error);
          loadedProjectId.current = undefined;
          clearPendingProjectCommands();
          setState({ status: "failed", reason: "The project view is no longer available.",
            ...(error instanceof ServiceRequestError && error.status !== 401 && registryForFailure !== undefined ? { registry: registryForFailure } : {}) });
        } else {
          setState(current => current.status === "ready" && (projectId === undefined || current.projection.loadedProjectId === projectId)
            ? { ...current, readFailure: {} }
            : { status: "failed", reason: "The project view could not be loaded from the local service.",
              ...(registryForFailure === undefined ? {} : { registry: registryForFailure }) });
        }
        if (onServiceDisconnected !== undefined && isServiceConnectionFailure(error)) {
          activeServiceRecovering.current = true;
          onServiceDisconnected();
          void recordFailure(diagnostics, "APP_PROJECT_LOAD_FAILED", error);
          return;
        }
        const diagnosticId = await recordFailure(
          diagnostics,
          "APP_PROJECT_LOAD_FAILED",
          error,
        );
        if (!abort.signal.aborted && readSequence === projectionReadSequence.current) {
          setState(current => !accessLost && current.status === "ready" &&
            (projectId === undefined || current.projection.loadedProjectId === projectId)
            ? { ...current, readFailure: { ...(diagnosticId === undefined ? {} : { diagnosticId }) } }
            : {
              status: "failed",
              reason: "The project view could not be loaded from the local service.",
              ...(diagnosticId === undefined ? {} : { diagnosticId }),
              ...(error instanceof ServiceRequestError && error.status === 401 || registryForFailure === undefined ? {} : { registry: registryForFailure }),
            });
        }
      });

    return () => { abort.abort(); openingChat?.abort(); };
  }, [
    client,
    projectId,
    projectRegistryClient,
    projectResumeStore,
    navigationBackup,
    registryLifecycleEnabled,
    reload,
    readViewsKey,
    serviceRecovering,
    onServiceDisconnected,
  ]);

  // A retained view keeps chat and drafts visible, but its stream cursor belongs to the client that loaded it.
  const feedProjectId = state.status === "ready" && state.client === client ? state.projection.loadedProjectId : undefined;
  useEffect(() => {
    if (feedProjectId === undefined || serviceRecovering) return;
    const abort = new AbortController();
    const currentProjectId = feedProjectId;
    let failureReported = false;
    /** Publish stale state immediately; diagnostic persistence is independent of retries and controls. */
    const markUnavailable = (error: ServiceRequestError): void => {
      if (abort.signal.aborted) return;
      const readSequence = projectionReadSequence.current;
      activeProjectReadOnly.current = true;
      setState(current => current.status === "ready" && current.projection.loadedProjectId === currentProjectId
        ? { ...current, readFailure: { ...current.readFailure, retrying: true } } : current);
      if (failureReported) return;
      failureReported = true;
      void recordFailure(diagnostics, "APP_PROJECT_LOAD_FAILED", error).then(diagnosticId => {
        if (abort.signal.aborted || readSequence !== projectionReadSequence.current || diagnosticId === undefined) return;
        setState(current => current.status === "ready" && current.readFailure?.retrying
          ? { ...current, readFailure: { ...current.readFailure, diagnosticId } } : current);
      });
    };
    setFeedDisconnected(false);
    setFeedFailureVisible(false);
    setFeedDiagnosticId(undefined);
    void client
      .watch(
        currentProjectId,

        async (views) => {
          if (abort.signal.aborted) return false;
          const visibleViews = readViewsRef.current?.projectId === currentProjectId ? readViewsRef.current.views : [];
          if (views !== undefined && !views.includes("summary") && !visibleViews.some(view => views.includes(view))) return false;
          let retryDelay = 1_000;
          // A failed read does not disconnect SSE or acknowledge its invalidations. Retry this read only;
          // access loss, transport loss and invalid wire data retain their existing recovery boundaries.
          for (;;) {
            abort.signal.throwIfAborted();
            const readSequence = ++projectionReadSequence.current;
            try {
              const projection = await client.load(
                currentProjectId,
                abort.signal,
                readViewsRef.current?.projectId === currentProjectId ? readViewsRef.current.views : [],
              );
              if (!abort.signal.aborted && readSequence === projectionReadSequence.current) {
                discardPriorGeneration(projection);
                setState((current) => ({
                  status: "ready",
                  confirmedAt: Date.now(),
                  client,
                  projection: current.status === "ready"
                    ? preserveLoadedHistory(current.projection, projection, extendedHistoryChannels.current)
                    : projection,
                }));
              } else {
                return false;
              }
              failureReported = false;
              return;
            } catch (error) {
              if (abort.signal.aborted || !isRetryableServiceReadFailure(error)) throw error;
              if (readSequence === projectionReadSequence.current) {
                markUnavailable(error);
              }
              await waitForProjectionRetry(Math.max(retryDelay, error.retryAfterMs ?? 0), abort.signal);
              retryDelay = Math.min(retryDelay * 2, 10_000);
            }
          }
        },
        abort.signal,
        markUnavailable,
      )
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        activeProjectReadOnly.current = true;
        if (isProjectAccessLost(error)) {
          discardLostAccess(currentProjectId, error);
          loadedProjectId.current = undefined;
          clearPendingProjectCommands();
          setState({ status: "failed", reason: "The project view is no longer available." });
        } else {
          setState(current => current.status === "ready" ? { ...current, readFailure: {} } : current);
        }
        // Freeze commands immediately; diagnostic persistence cannot delay recovery.
        if (onServiceDisconnected !== undefined && isServiceConnectionFailure(error)) {
          activeServiceRecovering.current = true;
          onServiceDisconnected();
        }
        setFeedDisconnected(true);
        setFeedFailureVisible(true);
        void recordFailure(diagnostics, "APP_LIVE_UPDATES_DISCONNECTED", error).then(diagnosticId => {
          if (!abort.signal.aborted) setFeedDiagnosticId(diagnosticId);
        });
      });

    return () => abort.abort();
  }, [
    client,
    feedReconnect,
    onServiceDisconnected,
    serviceRecovering,
    feedProjectId,
  ]);

  useEffect(() => {
    if (state.status !== "ready") return;
    for (const entry of state.projection.dashboard.queue) {
      void deliverAttention(
        {
          attentionId: entry.attentionId,
          generation: entry.generation,
          // Native notifications accept only opaque coordinates and construct their own
          // privacy-safe copy. Human-readable queue text never crosses this boundary.
          subject: entry.attentionId,
          category: entry.category,
          severity: entry.severity,
          route: entry.route,
          status: "active",
          deliveryEligible: true,
        },
        {
          notifications,
          focusedRoute: window.location.pathname,
        },
      ).catch(() => undefined);
    }
  }, [notifications, state]);

  /** Refresh project revisions, stop its Preview and issue deletion; remove local presentation only after confirmed absence. */
  const deleteProject = async (summary: ProjectSummary): Promise<boolean> => {
    if (activeProjectReadOnly.current) return false;
    if (
      projectRegistryClient.load === undefined ||
      projectRegistryClient.delete === undefined
    ) return false;
    setRecoverableCommand(undefined);

    /** Forget the deleted project’s local presentation and refresh the catalog or remaining workspace. */
    const settleRemoval = (registry: ProjectRegistryProjection): void => {
      projectResumeStore.forgetProject(summary.id);
      discardProjectPresentation(summary.id);
      if (summary.id === loadedProjectId.current) {
        loadedProjectId.current = undefined;
        setResumeRequiredProjectId(undefined);
        setProjectId(undefined);
        setState({ status: "empty", registry });
      } else if (state.status === "empty") {
        setState({ status: "empty", registry });
      } else {

        setReload((value) => value + 1);
      }
    };
    try {
      const registry = await projectRegistryClient.load();
      const candidate = registry.projects.find(({ id }) => id === summary.id);
      if (candidate === undefined) {
        settleRemoval(registry);
        return true;
      }
      await deliveryPreviewClient.stop(candidate.id);
      await deliveryPreviewWebview?.close(candidate.id);
      const next = await projectRegistryClient.delete(
        candidate.id,
        candidate.revision,
        registry.version,
        crypto.randomUUID(),
      );
      settleRemoval(next);
      return true;
    } catch (error: unknown) {
      setCommandDiagnosticId(
        await recordFailure(diagnostics, "APP_PROJECT_DELETE_FAILED", error),
      );
      setCommandFailure(
        "The project could not be deleted. Stop any active agent work before trying again.",
      );
      try {
        const registry = await projectRegistryClient.load();
        if (state.status === "empty") {
          setState({ status: "empty", registry });
        } else {

          setReload((value) => value + 1);
        }
      } catch {
        // Preserve the last usable project or catalog while the refresh also fails.
      }
      return false;
    }
  };

  // ADR-139/161: only explicit Resume or an exact fresh-create receipt reaches this helper.
  // The create receipt need not already appear in the previous render's project list.
  /** Activate an explicitly resumed or freshly created project, fencing completion to the same service instance. */
  const activateProjectForIntent = async (target: string, instanceId: string, name?: string, opening = false): Promise<boolean> => {
    if ((activeProjectReadOnly.current && target === loadedProjectId.current) || activeInstanceId.current !== instanceId || activeServiceRecovering.current) return false;
    if (!opening) selectProjectForInspection(target, name);
    // Explicit Resume must reach the service even after this presentation has
    // resumed before: changing the team can deactivate the project again.
    if (projectRegistryClient.activate === undefined) return false;
    resumeInFlight.current += 1;
    setResumingProject(true);
    setCommandFailure(undefined);
    setCommandDiagnosticId(undefined);
    setRecoverableCommand(undefined);
    try {
      await projectRegistryClient.activate(target);
      if (activeInstanceId.current !== instanceId || activeServiceRecovering.current) return false;
      projectResumeStore.markProjectResumed(target, instanceId);

      setResumeRequiredProjectId((current) => current === target ? undefined : current);
      if (opening && loadedProjectId.current !== target && client.loadOpeningChat !== undefined) {
        const read = projectionReadSequence.current;
        void client.loadOpeningChat(target).then(page => {
          if (read !== projectionReadSequence.current || activeInstanceId.current !== instanceId || chatScope.current?.projectId !== target) return;
          setState(current => current.status === "loading" && current.conversation?.projectId === target && current.conversation.client === client
            ? { ...current, conversation: { ...current.conversation, messages: page.messages, controls: page.controls } } : current);
        }).catch(() => { /* The ongoing workspace read also refreshes these controls. */ });
      } else setReload(value => value + 1);
      return true;
    } catch (error: unknown) {
      const diagnosticId = await recordFailure(diagnostics, "APP_PROJECT_COMMAND_FAILED", error, `project-resume:${target}`);
      if (activeInstanceId.current === instanceId && projectResumeStore.selectedProjectId() === target) {
        setCommandDiagnosticId(diagnosticId);
        setCommandFailure("The project could not be resumed. Its restored work remains paused.");
      }
      return false;
    } finally {
      resumeInFlight.current -= 1;
      setResumingProject(resumeInFlight.current > 0);
    }
  };

  /** Activate only a currently listed project when another resume is not already in flight. */
  const resumeProject = async (targetProjectId?: string): Promise<boolean> => {
    const target = targetProjectId ?? (state.status === "ready" ? state.projection.loadedProjectId : undefined);
    const projects = state.status === "ready" ? state.projection.projects : state.status === "empty" ? state.registry.projects
      : openingControls !== undefined && state.status === "loading" ? state.registry?.projects ?? [] : [];
    if (target === undefined || !projects.some(({ id }) => id === target) ||
        resumeInFlight.current > 0) return false;
    return activateProjectForIntent(target, bootstrap.instanceId, undefined, state.status === "loading");
  };

  /** Navigation uses only the authenticated registry or the last validated projection. */
  const failureProjectPicker = (projects: readonly { readonly id: string; readonly name: string }[]) => (
    <nav className="foundation__actions" aria-label="Choose a project">
      {projects.map(project => <button key={project.id} type="button"
        onClick={() => selectProjectForInspection(project.id, project.name)}>Open {project.name}</button>)}
    </nav>
  );

  /** Both composers use the same idempotent send so hydrating the workspace cannot duplicate a message. */
  const sendRoomMessage = async (room: { projectId: string; channelId: string; version: number; generation: string },
    content: string, attachmentIds: readonly string[] = [], metadata?: import("../core/human-chat-command.js").HumanChatMetadata): Promise<boolean> => {
    if (activeServiceRecovering.current || activeInstanceId.current !== bootstrap.instanceId ||
      activeSessionAuthorization.current !== bootstrap.sessionAuthorization || chatScope.current?.projectId !== room.projectId ||
      chatScope.current.generation !== room.generation) return false;
    setRecoverableCommand(undefined);
    setCommandFailure(undefined);
    const roomAttempt = roomAttempts.current.get(room.projectId) ?? { pending: undefined, sending: undefined };
    if (roomAttempt.sending !== undefined) return false;
    roomAttempts.current.set(room.projectId, roomAttempt);
    const pending = roomAttempt.pending;
    // The opening composer cannot see the active attempt. A normal Send after hydration can acquire
    // automatic steering, but retrying a lost receipt must send the original command byte for byte.
    // Only automatic steering can change as turns come and go. An explicit redirect is a different command.
    const intent = (value: PendingRoomMessage["metadata"]) => JSON.stringify(
      value?.agentInput?.mode === "steer" ? { ...value, agentInput: undefined } : value ?? {},
    );
    const retry =
      pending?.projectId === room.projectId &&
      pending.channelId === room.channelId &&
      pending.generation === room.generation &&
      pending.content === content &&
      JSON.stringify(pending.attachmentIds) === JSON.stringify(attachmentIds) &&
      intent(pending.metadata) === intent(metadata);
    const attempt = retry ? pending : {
      expectedVersion: room.version,
      ...(metadata === undefined ? {} : { metadata }),
      generation: room.generation,
      projectId: room.projectId,
      channelId: room.channelId,
      content,
      attachmentIds,
      idempotencyKey: crypto.randomUUID(),
    };
    const { idempotencyKey, expectedVersion } = attempt;
    roomAttempt.pending = attempt;
    const delivery = new AbortController();
    roomAttempt.sending = delivery;
    const currentSendScope = () => !activeServiceRecovering.current && activeInstanceId.current === bootstrap.instanceId &&
      activeSessionAuthorization.current === bootstrap.sessionAuthorization &&
      roomAttempts.current.get(room.projectId) === roomAttempt && chatScope.current?.projectId === room.projectId &&
      chatScope.current.generation === room.generation;
    setOutgoingMessages(current => [...current.filter(message => message.idempotencyKey !== idempotencyKey), {
      idempotencyKey, projectId: room.projectId, channelId: room.channelId, content,
      attachmentCount: attachmentIds.length, state: "sending", serviceInstanceId: bootstrap.instanceId,
      authorizationGeneration: room.generation,
    }]);
    try {
      const command = {
        ...attempt.metadata,
        projectId: attempt.projectId,
        channelId: attempt.channelId,
        expectedVersion,
        content: attempt.content,
        ...(attempt.attachmentIds.length === 0 ? {} : { attachmentIds: attempt.attachmentIds }),
        idempotencyKey,
      };
      // A lost response can follow a committed write. Check its exact identity
      // before offering a retry, and again if the user retries after reconnect.
      const confirm = () => client.confirmMessageReceipt?.(command, room.generation);
      const receipt = await waitForMessageReceipt(delivery, async signal => {
        if (retry && client.confirmMessageReceipt) {
          const committed = await confirm();
          if (committed) return committed;
          signal.throwIfAborted();
          if (!currentSendScope()) throw new Error("COCKPIT_MESSAGE_SCOPE_CHANGED");
        }
        return client.postMessageReceipt === undefined
          ? { version: await client.postMessage(command, signal) }
          : client.postMessageReceipt(command, signal);
      }).catch(async (error: unknown) => {
        if (!currentSendScope() || (error instanceof ServiceRequestError && error.status !== undefined && error.status < 500)) throw error;
        const committed = await confirm();
        if (!committed) throw error;
        return committed;
      });
      if (roomAttempt.pending?.idempotencyKey === idempotencyKey) roomAttempt.pending = undefined;
      if (!currentSendScope()) {
        setOutgoingMessages(current => current.filter(message => message.idempotencyKey !== idempotencyKey));
        return true;
      }
      setOutgoingMessages(current => current.map(message => message.idempotencyKey === idempotencyKey
        ? { ...message, state: "sent", channelVersion: receipt.version, ...(receipt.messageId === undefined ? {} : { messageId: receipt.messageId }) }
        : message));
      if (loadedProjectId.current === room.projectId) setReload(value => value + 1);
      else setState(current => current.status === "loading" && current.conversation?.projectId === room.projectId && current.conversation.controls
        ? { ...current, conversation: { ...current.conversation, controls: { ...current.conversation.controls,
          channelVersion: Math.max(current.conversation.controls.channelVersion, receipt.version) } } } : current);
      return true;
    } catch (error: unknown) {
      setOutgoingMessages(current => current.filter(message => message.idempotencyKey !== idempotencyKey));
      if (!currentSendScope()) return false;
      // A definite version refusal needs a fresh room version; a lost acknowledgement keeps its original request.
      if (error instanceof ServiceRequestError && error.status === 409 && roomAttempt.pending?.idempotencyKey === idempotencyKey) {
        roomAttempt.pending = undefined;
        setReload(value => value + 1);
      }
      setCommandDiagnosticId(undefined);
      setCommandFailure(
        error instanceof Error && error.message === "PROJECT_ACTIVATION_PENDING"
          ? "Your project is finishing team setup. Once its agents are ready, send this draft again."
          : error instanceof Error && error.message === "PROJECT_PAUSED_RESUME_REQUIRED"
            ? "Resume this project before sending a work instruction. Your draft is still available."
            : delivery.signal.aborted ? "Delivery is unconfirmed. Check Chat before retrying this draft."
              : "That message could not be sent. Your draft is still available.",
      );
      // A diagnostics outage must never keep the composer locked after a lost receipt.
      const generation = commandFailureGeneration.current;
      void recordFailure(diagnostics, "APP_MESSAGE_SEND_FAILED", error, idempotencyKey).then(id => {
        if (currentSendScope() && commandFailureGeneration.current === generation) setCommandDiagnosticId(id);
      });
      return false;
    } finally {
      if (roomAttempt.sending === delivery) roomAttempt.sending = undefined;
    }
  };

  if (state.status === "loading") {
    const prior = projectId === undefined ? undefined : presentationGenerations.current.get(projectId);
    // The quick opening surface only knows how to send plain project messages.
    const verifiedDraft = prior === undefined || prior === openingControls?.authorizationGeneration ? openingSource : undefined;
    const plainDraft = verifiedDraft && !needsFullComposer(verifiedDraft) &&
      (!projectId || !roomAttempts.current.get(projectId)?.pending?.metadata);
    const resumeNeeded = projectId !== undefined && (openingControls?.state === "resume" || resumeRequiredProjectId === projectId ||
      projectResumeStore.requiresExplicitResume(projectId, bootstrap.instanceId));
    return (
      <ProjectOpeningShell
        projectName={state.registry?.projects.find(({ id }) => id === projectId)?.name ??
          (projectId === undefined ? undefined : projectResumeStore.projectName(projectId))}
        draftSource={verifiedDraft}
        messages={openingPage?.messages}
        onResume={projectId && openingControls && resumeNeeded && projectRegistryClient.activate !== undefined
          ? () => void resumeProject(projectId) : undefined} resuming={resumingProject}
        onSend={plainDraft && openingControls?.state === "ready" && !resumeNeeded && projectId !== undefined && !resumingProject
          ? async content => {
            const snapshot = verifiedDraft.getSnapshot();
            const sent = await sendRoomMessage({ projectId, channelId: openingControls.channelId, version: openingControls.channelVersion,
              generation: openingControls.authorizationGeneration }, content);
            if (sent && verifiedDraft.getSnapshot() === snapshot) verifiedDraft.change("");
          } : undefined}
        outgoing={outgoingMessages.filter(message => openingControls && message.projectId === projectId && message.channelId === openingControls.channelId &&
          message.serviceInstanceId === bootstrap.instanceId && message.authorizationGeneration === openingControls.authorizationGeneration &&
          !openingPage?.messages.some(entry => entry.kind === "message" && entry.messageId === message.messageId))}
        failure={commandFailure}
      >
        {state.retrying ? <>
          <div className="foundation__actions" role="status">
            <span>The project view is temporarily unavailable. Retrying automatically…</span>
            <button type="button" onClick={() => setReload(value => value + 1)}>Try again</button>
            {state.registry !== undefined && <button type="button" onClick={() => setFailurePickerOpen(value => !value)}>Choose project</button>}
          </div>
          {failurePickerOpen && state.registry !== undefined && failureProjectPicker(state.registry.projects)}
        </> : undefined}
      </ProjectOpeningShell>
    );
  }
  if (state.status === "failed") {
    const feedback = (
      <section className="foundation__card" role="alert">
        <h1>Project unavailable</h1>
        <p>{state.reason}</p>
        <p className="foundation__diagnostic">
          Error code: <code>APP_PROJECT_LOAD_FAILED</code>
        </p>
        {state.diagnosticId !== undefined && (
          <p className="foundation__diagnostic">
            Diagnostic ID: <code>{state.diagnosticId}</code>
          </p>
        )}
        <div className="foundation__actions">
          <button type="button" onClick={() => setReload((value) => value + 1)}>
            Try again
          </button>
          {state.diagnosticId !== undefined && diagnostics !== undefined && (
            <button type="button" onClick={() => void diagnostics.reveal()}>
              Open diagnostics folder
            </button>
          )}
          {state.registry !== undefined && <button type="button" onClick={() => setFailurePickerOpen(value => !value)}>
            Choose project
          </button>}
        </div>
        {failurePickerOpen && state.registry !== undefined && failureProjectPicker(state.registry.projects)}
      </section>
    );
    return openingSource && projectId
      ? <ProjectOpeningShell projectName={projectResumeStore.projectName(projectId)}
          draftSource={presentationGenerations.current.has(projectId) || needsFullComposer(openingSource) ? undefined : openingSource}>{feedback}</ProjectOpeningShell>
      : <ApplicationMenuBar><main className="foundation">{feedback}</main></ApplicationMenuBar>;
  }

  /** ADR-328: a new project copies the open project's team, else the newest project's (last in the service's order). */
  const newProjectTeam = (): ProjectWorkspaceTeam => {
    const source = state.status === "ready" ? state.projection.workspaceTeam
      : state.status === "empty" ? state.registry.projects.at(-1)?.team : undefined;
    return source === undefined ? createDefaultTeam(() => crypto.randomUUID()) : copyTeam(source, () => crypto.randomUUID());
  };

  /** Create or reopen from an exact folder receipt, reuse pending folder commands and activate only a new project whose navigation is still current. */
  const createProject = async (
    name: string,
    workspace?: import("../client/project-registry.js").CreateProjectWorkspaceInput,
    onProgress?: (progress: import("../core/project-creation-progress.js").ProjectCreationProgress | null) => void,
  ): Promise<RegisteredProject | undefined> => {
    setRecoverableCommand(undefined);
    const id = crypto.randomUUID();
    const instanceId = bootstrap.instanceId;
    const navigation = projectNavigation.current;
    const basis = state.status === "ready" ? state.projection.scope : state.registry.projects[0];
    const progressAbort = new AbortController();
    creationObservers.current.add(progressAbort);
    try {
      const input = {
          id,
          name: name.trim(),
          organization: basis?.organization ?? "Local",
          environment: basis?.environment ?? "Development",
          dataClassification: basis?.dataClassification ?? "local",
          definitionSchemaVersion: 1,
          team: newProjectTeam(),
        };
      const version = state.status === "ready" ? state.projection.registryVersion : state.registry.version;
      let created: RegisteredProject | undefined;
      let isNew = true;
      if (workspace !== undefined && projectRegistryClient.openFolder !== undefined) {
        let command = folderCreates.current.get(workspace.selectionId);
        if (command === undefined) {
          command = { project: input, version, key: crypto.randomUUID() };
          if (folderCreates.current.size >= 16) folderCreates.current.delete(folderCreates.current.keys().next().value!);
          folderCreates.current.set(workspace.selectionId, command);
        }
        const opened = await projectRegistryClient.openFolder(command.project, workspace, command.version, command.key, onProgress, progressAbort.signal);
        created = opened.project; isNew = opened.created;
        folderCreates.current.delete(workspace.selectionId);
      } else {
        const registry = await projectRegistryClient.create(input, version, crypto.randomUUID(), undefined, workspace, onProgress, progressAbort.signal);
        created = registry.projects.find((candidate) => candidate.id === id);
      }
      if (created === undefined) throw new Error("PROJECT_CREATE_MISSING");
      if (!progressAbort.signal.aborted) onProgress?.({ stage: "opening" });
      // Activation failure leaves a committed project selected and paused, not uncreated.
      if (projectNavigation.current === navigation && activeInstanceId.current === instanceId) {
        // ADR-492: a new project opens on the guided journey's first step.
        if (isNew) beginJourney(created.id, { land: true });
        if (isNew) await activateProjectForIntent(created.id, instanceId, created.name);
        else if (loadedProjectId.current !== created.id) selectProjectForInspection(created.id, created.name);
      }
      return created;
    } catch (error: unknown) {
      if (activeInstanceId.current !== instanceId) return undefined;
      const diagnosticId = await recordFailure(diagnostics, "APP_PROJECT_CREATE_FAILED", error);
      if (state.status === "ready") {
        setCommandDiagnosticId(diagnosticId);
        setCommandFailure(projectCreationFailureMessage(error));
      }
      // Both creation entry points catch this and render the same closed reason.
      throw error;
    } finally {
      progressAbort.abort();
      creationObservers.current.delete(progressAbort);
    }
  };

  /** Serialize native folder selection and ignore its receipt if navigation or service identity changed. */
  const openProjectFolder = async (
    onProgress?: (progress: import("../core/project-creation-progress.js").ProjectCreationProgress | null) => void,
  ): Promise<void> => {
    if (selectProjectWorkspace === undefined || folderOpening.current) return;
    const navigation = projectNavigation.current;
    const instanceId = bootstrap.instanceId;
    folderOpening.current = true;
    try {
      const selection = await selectProjectWorkspace("useFolder");
      if (selection.status !== "selected" || projectNavigation.current !== navigation || activeInstanceId.current !== instanceId) return;
      await createProject(selection.label, { selectionId: selection.selectionId }, onProgress);
    } finally { folderOpening.current = false; }
  };

  /** ADR-353: export and import whole projects through native dialogs; the code comes from the human's clone, and an import opens the project. */
  const projectArchive: ProjectArchiveControls | undefined = projectArchiveSelection === undefined || selectProjectWorkspace === undefined ? undefined : {
    readiness: (projectId) => projectArchiveClient.readiness(projectId),
    async exportProject(project) {
      try {
        const selection = await projectArchiveSelection.select("exportArchive", project.name);
        return selection.status === "selected" ? await projectArchiveClient.exportProject(project.id, selection.selectionId) : undefined;
      } catch (error: unknown) {
        await recordFailure(diagnostics, "APP_PROJECT_COMMAND_FAILED", error);
        throw error;
      }
    },
    async stageImport() {
      try {
        const selection = await projectArchiveSelection.select("importArchive");
        return selection.status === "selected" ? await projectArchiveClient.stageImport(selection.selectionId) : undefined;
      } catch (error: unknown) {
        await recordFailure(diagnostics, "APP_PROJECT_IMPORT_FAILED", error);
        throw error;
      }
    },
    async chooseCodeFolder() {
      const selection = await selectProjectWorkspace("useFolder");
      return selection.status === "selected" ? { selectionId: selection.selectionId, label: selection.label } : undefined;
    },
    async commitImport(preview, folder) {
      try {
        const { project } = await projectArchiveClient.commitImport(preview, folder.selectionId);
        // ADR-492: an imported project file opens paused on its first step without work.
        beginJourney(project.id, { land: true });
        selectProjectForInspection(project.id, project.name);
        setReload((value) => value + 1);
      } catch (error: unknown) {
        await recordFailure(diagnostics, "APP_PROJECT_IMPORT_FAILED", error);
        throw error;
      }
    },
    discardImport: (importId) => projectArchiveClient.discardImport(importId),
  };

  /** ADR-491: a reviewed definition opens like a new project: it copies the current team, then activates exactly the import while navigation is unchanged. */
  const importProject = async (definition: string): Promise<RegisteredProject | undefined> => {
    setRecoverableCommand(undefined);
    const id = crypto.randomUUID();
    const instanceId = bootstrap.instanceId;
    const navigation = projectNavigation.current;
    try {
      const registry = await projectRegistryClient.importDefinition(
        id,
        definition,
        state.status === "ready" ? state.projection.registryVersion : state.registry.version,
        crypto.randomUUID(),
        undefined,
        newProjectTeam(),
      );
      const imported = registry.projects.find((candidate) => candidate.id === id);
      if (imported === undefined) throw new Error("PROJECT_IMPORT_MISSING");
      // ADR-161 §2/§4: a newer navigation keeps the import unopened; a failed activation leaves it selected and paused.
      if (projectNavigation.current === navigation && activeInstanceId.current === instanceId) {
        // ADR-492: an imported definition takes the guided journey's steps like a new project.
        beginJourney(imported.id, { land: true });
        await activateProjectForIntent(imported.id, instanceId, imported.name);
      }
      return imported;
    } catch (error: unknown) {
      if (activeInstanceId.current !== instanceId) return undefined;
      const diagnosticId = await recordFailure(diagnostics, "APP_PROJECT_IMPORT_FAILED", error);
      if (state.status === "ready") {
        setCommandDiagnosticId(diagnosticId);
        setCommandFailure("The project definition could not be imported.");
      }
      return undefined;
    }
  };

  if (state.status === "empty") {
    return (
      <div
        className="cockpit__service-boundary"
        aria-busy={serviceRecovering}
        inert={serviceRecovering}
      >
        <DecisionNavigation.Provider value={decisionNavigation}>
        <EmptyProjectWorkspace
          registry={state.registry}
          recentsOpen={recentsOpen}
          onRecentsOpenChange={setRecentsOpen}
          onSelectProject={selectProjectForInspection}
          onResumeProject={(id) => void resumeProject(id)}
          projectResuming={resumingProject}
          {...(commandFailure === undefined ? {} : { commandFailure })}
          onCreateProject={createProject}
          {...(selectProjectWorkspace === undefined || projectRegistryClient.openFolder === undefined ? {} : { onOpenProjectFolder: openProjectFolder })}
          onImportProject={importProject}
          onDeleteProject={deleteProject}
          {...(projectArchive === undefined ? {} : { projectArchive })}
          remoteWorkers={remoteWorkers}
          providerAccountBootstrap={bootstrap}
          {...(runtimeDependencies === undefined ? {} : { runtimeDependencies })}
          {...(agentDownloads === undefined ? {} : { agentDownloads })}
          {...(keychain === undefined ? {} : { keychain })}
          {...(mcpBrowser === undefined ? {} : { mcpBrowser })}
          {...(diagnostics === undefined ? {} : { diagnostics })}
        />
        </DecisionNavigation.Provider>
      </div>
    );
  }

  const projection = state.projection;
  const lastConfirmed = projectReadOnly && <small>Last confirmed {new Date(state.confirmedAt).toLocaleString()}.</small>;
  const projectResumeRequired =
    resumeRequiredProjectId === projection.loadedProjectId ||
    projectResumeStore.requiresExplicitResume(
      projection.loadedProjectId,
      bootstrap.instanceId,
    );

  /** Dispatch the supplied command with bounded diagnostics, retaining that exact command for reconciliation after uncertainty. */
  const issue = async (command: LiveCockpitCommand): Promise<boolean> => {
    if (activeProjectReadOnly.current || activeServiceRecovering.current || activeInstanceId.current !== bootstrap.instanceId) return false;
    setCommandFailure(undefined);
    setCommandDiagnosticId(undefined);
    setRecoverableCommand(undefined);
    await recordCommandTrace(
      diagnostics,
      "APP_PROJECT_COMMAND_STARTED",
      command.idempotencyKey,
    );
    if (activeProjectReadOnly.current || activeServiceRecovering.current || activeInstanceId.current !== bootstrap.instanceId) return false;
    try {
      await client.dispatch(command);
      await recordCommandTrace(
        diagnostics,
        "APP_PROJECT_COMMAND_COMPLETED",
        command.idempotencyKey,
      );

      setReload((value) => value + 1);
      return true;
    } catch (error: unknown) {
      setCommandDiagnosticId(
        await recordFailure(
          diagnostics,
          "APP_PROJECT_COMMAND_FAILED",
          error,
          command.idempotencyKey,
        ),
      );
      setCommandFailure(
        "Orchestra couldn't confirm that action. Retry checks whether it already happened before trying again.",
      );
      setRecoverableCommand(command);
      return false;
    }
  };

  /**
   * One human decision through its lazily loaded client (UI-157): the same idempotency key is
   * reused for the same decision until the service confirms it, then the projection reloads.
   */
  const decide = async (
    pending: typeof pendingPlanReview,
    key: string,
    code: "APP_REQUIREMENT_REVIEW_FAILED" | "APP_PLAN_REVIEW_FAILED" | "APP_PROJECT_COMMAND_FAILED",
    failure: string,
    send: (idempotencyKey: string) => Promise<unknown>,
  ): Promise<boolean> => {
    if (activeProjectReadOnly.current) return false;
    const prior = pending.current;
    const idempotencyKey = prior?.key === key ? prior.idempotencyKey : crypto.randomUUID();
    pending.current = { key, idempotencyKey };
    setCommandFailure(undefined);
    setCommandDiagnosticId(undefined);
    try {
      await send(idempotencyKey);
      pending.current = undefined;
      setReload((value) => value + 1);
      return true;
    } catch (error: unknown) {
      setCommandDiagnosticId(await recordFailure(diagnostics, code, error, idempotencyKey));
      setCommandFailure(failure);
      return false;
    }
  };

  /** Reuse an idempotency key for the same project, Requirement Set version, decision and reason until confirmed. */
  const issueRequirementReview = (action: "accept" | "requestChanges", review: RequirementReviewProjection, reason = "") => decide(
    pendingRequirementReview, `${projection.loadedProjectId}\0${review.version.id}\0${action}\0${reason}`, "APP_REQUIREMENT_REVIEW_FAILED",
    "Orchestra could not commit that Requirement Set decision. Retry will reconcile the same command.",
    async (idempotencyKey) => new (await import("../client/human-decisions.js")).RequirementReviewClient(bootstrap)
      .decide(action, projection.loadedProjectId, review, reason, idempotencyKey));

  /** Reuse an idempotency key for the same project, Plan version, decision and reason until confirmed. */
  const issuePlanReview = (action: "accept" | "requestChanges", review: PlanReviewProjection, reason = "") => decide(
    pendingPlanReview, `${projection.loadedProjectId}\0${review.version.id}\0${action}\0${reason}`, "APP_PLAN_REVIEW_FAILED",
    "Orchestra could not commit that Plan Version decision. Retry will reconcile the same command.",
    async (idempotencyKey) => new (await import("../client/human-decisions.js")).PlanReviewClient(bootstrap)
      .decide(action, projection.loadedProjectId, review, reason, idempotencyKey));

  /** ADR-311/312: reuse an idempotency key for the same project, plan version and decision until the service confirms it. */
  const issueProjectPlanDecision = (decision: import("../core/project-plan.js").ProjectPlanDecision) => decide(
    pendingProjectPlanDecision, JSON.stringify([projection.loadedProjectId, decision]), "APP_PROJECT_COMMAND_FAILED",
    "Orchestra could not record that plan decision. Retry will reconcile the same decision.",
    async (idempotencyKey) => {
      await recordCommandTrace(diagnostics, "APP_PROJECT_COMMAND_STARTED", idempotencyKey);
      await new (await import("../client/human-decisions.js")).ProjectPlanClient(bootstrap).decide(projection.loadedProjectId, decision, idempotencyKey);
      await recordCommandTrace(diagnostics, "APP_PROJECT_COMMAND_COMPLETED", idempotencyKey);
    });

  /** ADR-319: the human's answer to a takeover request, reusing one key for the same answer until it is confirmed. */
  const issueTaskTakeover = (decision: import("../core/task-takeover.js").TaskTakeoverDecision) => decide(
    pendingTaskTakeover, JSON.stringify([projection.loadedProjectId, decision]), "APP_PROJECT_COMMAND_FAILED",
    "Orchestra could not record that answer. Retry will reconcile the same answer.",
    async (idempotencyKey) => {
      await recordCommandTrace(diagnostics, "APP_PROJECT_COMMAND_STARTED", idempotencyKey);
      await new (await import("../client/human-decisions.js")).TaskTakeoverClient(bootstrap).decide(projection.loadedProjectId, decision, idempotencyKey);
      await recordCommandTrace(diagnostics, "APP_PROJECT_COMMAND_COMPLETED", idempotencyKey);
    });

  /** ADR-323: the human's answer to one of the Agent's questions, reusing one key for the same answer until it is confirmed. */
  const issueAgentQuestionAnswer = (reply: import("../core/agent-question.js").AgentQuestionReply) => decide(
    pendingAgentQuestion, JSON.stringify([projection.loadedProjectId, reply]), "APP_PROJECT_COMMAND_FAILED",
    "Orchestra could not send that answer. Retry will reconcile the same answer.",
    async (idempotencyKey) => {
      await recordCommandTrace(diagnostics, "APP_PROJECT_COMMAND_STARTED", idempotencyKey);
      await new (await import("../client/human-decisions.js")).AgentQuestionClient(bootstrap).answer(projection.loadedProjectId, reply, idempotencyKey);
      await recordCommandTrace(diagnostics, "APP_PROJECT_COMMAND_COMPLETED", idempotencyKey);
    });

  /** ADR-373: the human's Reset and retry, reusing one key for the same reset until it is confirmed. */
  const issueProjectReset = async (request: import("../core/project-reset.js").ProjectResetRequest) => {
    // Even a refused Task can return a recorded reset receipt. Reconcile that
    // receipt normally, but keep the failed Task's recovery choices available.
    let accepted = false;
    const confirmed = await decide(
      pendingProjectReset, JSON.stringify([projection.loadedProjectId, request]), "APP_PROJECT_COMMAND_FAILED",
      "Orchestra could not reset the work. Retry will reconcile the same reset.",
      async (idempotencyKey) => {
        await recordCommandTrace(diagnostics, "APP_PROJECT_COMMAND_STARTED", idempotencyKey);
        const result = await new (await import("../client/human-decisions.js")).ProjectResetClient(bootstrap).reset(projection.loadedProjectId, request, idempotencyKey);
        accepted = !request.taskIds || (result.failed === 0 && result.restarted === request.taskIds.length);
        await recordCommandTrace(diagnostics, "APP_PROJECT_COMMAND_COMPLETED", idempotencyKey);
      });
    return confirmed && accepted;
  };

  /** Update browser history only for a route admitted by the shared route parser. */
  const navigate = (route: string): void => {
    if (!parseRoute(route).ok) {
      setRecoverableCommand(undefined);
      setCommandFailure("The requested project destination is no longer valid.");
      return;
    }
    window.history.pushState(null, "", route);
  };
  const commands: ProjectCockpitCommands = {
    observeReadViews,
    b: bootstrap,
    gitChanges: gitChangesClient,
    researchRuns,
    humanProjectCommands: {

      /** Read the current human-command projection through the lazily imported authenticated client. */
      async load(projectId) { const { HumanProjectCommandsClient } = await import("../client/human-project-commands.js"); return new HumanProjectCommandsClient(bootstrap).load(projectId); },

      /** Send the supplied human decision only while the captured service instance remains active. */
      async submit(projectId, projectRevision, decision, idempotencyKey, replyToMessageId) {
        const { HumanProjectCommandsClient } = await import("../client/human-project-commands.js");
        if (activeProjectReadOnly.current || activeServiceRecovering.current || activeInstanceId.current !== bootstrap.instanceId) throw new Error("ORCHESTRA_SERVICE_RECONNECTING");
        if (activeProjectScope.current?.projectId !== projectId || activeProjectScope.current.generation !== projection.scope.authorizationGeneration ||
          activeSessionAuthorization.current !== bootstrap.sessionAuthorization) throw new Error("COCKPIT_VIEW_STALE");
        return new HumanProjectCommandsClient(bootstrap).submit(projectId, projectRevision, decision, idempotencyKey, replyToMessageId);
      },
    },

    /** Select a project for inspection without implicitly resuming execution. */
    selectProject(targetProjectId) {
      selectProjectForInspection(targetProjectId);
    },

    /** Navigate to a channel within the loaded project using encoded route coordinates. */
    selectChannel(channelId) {
      navigate(
        `/project/${encodeURIComponent(projection.loadedProjectId)}/channel/${encodeURIComponent(channelId)}`,
      );
    },

    /** Navigate to a named section within the loaded project. */
    openSection(section) {
      navigate(
        `/project/${encodeURIComponent(projection.loadedProjectId)}/section/${encodeURIComponent(section)}`,
      );
    },
    openRoute: navigate,

    /** Publish a local evidence-navigation event carrying the coordinate and current project ID. */
    openEvidence(coordinate) {
      window.dispatchEvent(
        new CustomEvent("orchestra-open-evidence", {
          detail: { coordinate, projectId: projection.loadedProjectId },
        }),
      );
    },

    /** Load the requested Task’s bounded continuity audit through its dedicated HTTP client. */
    async loadTaskWorkingSetAudit(targetProjectId, taskId) {
      const { TaskWorkingSetAuditClient } = await import("../client/task-working-set-audit.js");
      return new TaskWorkingSetAuditClient(bootstrap).load(targetProjectId, taskId);
    },

    /** Fetch one older page and apply it only if the loaded project still matches the originating projection. */
    async loadEarlierMessages(channelId, before) {
      if (client.loadHistory === undefined) return false;
      const currentScope = () => activeProjectScope.current?.projectId === projection.loadedProjectId &&
        activeProjectScope.current.generation === projection.scope.authorizationGeneration &&
        activeProjectScope.current.instanceId === bootstrap.instanceId;
      try {
        const page = await client.loadHistory(
          projection.loadedProjectId,
          channelId,
          before,
        );
        if (!currentScope()) return false;
        setState(current => {
          if (current.status !== "ready" || current.projection.loadedProjectId !== projection.loadedProjectId ||
              current.projection.scope.authorizationGeneration !== projection.scope.authorizationGeneration ||
              activeInstanceId.current !== bootstrap.instanceId) return current;
          extendedHistoryChannels.current.add(`${projection.loadedProjectId}\0${channelId}`);
          return { ...current, projection: prependHistoryPage(current.projection, channelId, page) };
        });
        return true;
      } catch (error: unknown) {
        if (!currentScope()) return false;
        const diagnosticId = await recordFailure(diagnostics, "APP_PROJECT_LOAD_FAILED", error);
        if (!currentScope()) return false;
        setCommandDiagnosticId(diagnosticId);
        setCommandFailure("Earlier messages could not be loaded. Try again.");
        return false;
      }
    },

    async sendMessage(content, attachmentIds, metadata) {
      if (!projection.channels.some(channel => channel.id === projection.selectedChannelId && channel.kind === "projectRoom")) {
        setCommandFailure("This team discussion is read-only. Message the Agent from Project Chat.");
        return false;
      }
      return sendRoomMessage({ projectId: projection.loadedProjectId, channelId: projection.selectedChannelId,
        version: projection.selectedChannelVersion, generation: projection.scope.authorizationGeneration }, content, attachmentIds, metadata);
    },

    /** Admit a file through the project attachment endpoint and return no reference when upload fails. */
    async uploadAttachment(file) {
      if (activeServiceRecovering.current || activeInstanceId.current !== bootstrap.instanceId ||
        activeSessionAuthorization.current !== bootstrap.sessionAuthorization ||
        loadedProjectId.current !== projection.loadedProjectId ||
        activeProjectScope.current?.projectId !== projection.loadedProjectId ||
        activeProjectScope.current.generation !== projection.scope.authorizationGeneration) return undefined;
      setCommandFailure(undefined);
      setCommandDiagnosticId(undefined);
      try {
        if (client.uploadChatAttachment === undefined) {
          throw new Error("COCKPIT_ATTACHMENTS_UNAVAILABLE");
        }
        return await client.uploadChatAttachment(
          projection.loadedProjectId,
          file,
          crypto.randomUUID(),
          undefined,
          projection.attachmentMaxBytes,
        );
      } catch (error: unknown) {
        const diagnosticId = await recordFailure(diagnostics, "APP_ATTACHMENT_UPLOAD_FAILED", error);
        if (activeProjectScope.current?.projectId !== projection.loadedProjectId ||
          activeProjectScope.current.generation !== projection.scope.authorizationGeneration ||
          activeInstanceId.current !== bootstrap.instanceId || activeSessionAuthorization.current !== bootstrap.sessionAuthorization) return undefined;
        setCommandDiagnosticId(diagnosticId);
        setCommandFailure(
          "That file could not be attached. It was not shared with the project team.",
        );
        return undefined;
      }
    },

    /** Fetch optional admitted preview bytes; failures leave attachment metadata available. */
    async loadAttachmentPreview(attachment, signal) {
      if (client.loadChatAttachmentPreview === undefined) return undefined;
      try {
        return await client.loadChatAttachmentPreview(
          projection.loadedProjectId,
          attachment,
          signal,
        );
      } catch {
        // Preview is supplementary presentation. The admitted attachment and its
        // metadata remain visible when bytes cannot be loaded or decoded.
        return undefined;
      }
    },

    /** Preview failures keep generated-image metadata visible for a later read. */
    async loadChatImage(image, signal) {
      if (client.loadChatImage === undefined) return undefined;
      try {
        return await client.loadChatImage(projection.loadedProjectId, image, signal);
      } catch {
        return undefined;
      }
    },

    /** ADR-350: a kept browser-test screenshot; a failure leaves the check's own words. */
    async loadEvidenceImage(sha256, signal) {
      try { return await client.loadEvidenceImage?.(projection.loadedProjectId, sha256, signal); } catch { return undefined; }
    },

    /** Submit explicit promotion of the supplied event/message coordinates with a new command identity. */
    promote(command) {
      void issue({
        kind: "promotion",
        sourceEventId: command.sourceEventId,
        sourceMessageId: command.sourceMessageId,
        promotionKind: command.kind,
        idempotencyKey: crypto.randomUUID(),
      });
    },

    /** Submit acceptance of the exact supplied Requirement Set review. */
    acceptRequirementSet(review) {
      return issueRequirementReview("accept", review);
    },

    /** Submit the human’s change request against the supplied Requirement Set review. */
    requestRequirementChanges(review, reason) {
      return issueRequirementReview("requestChanges", review, reason);
    },

    /** Submit acceptance of the exact supplied Plan review. */
    acceptPlanVersion(review) {
      return issuePlanReview("accept", review);
    },

    /** Submit the human’s change request against the supplied Plan review. */
    requestPlanChanges(review, reason) {
      return issuePlanReview("requestChanges", review, reason);
    },

    /** Submit the human's typed decision on a submitted phase or a proposed plan change. */
    decideProjectPlan(decision) {
      return issueProjectPlanDecision(decision);
    },

    /** Submit the human's answer to the Agent's request to hand a stalled Task to a fresh subagent. */
    decideTaskTakeover(decision) {
      return issueTaskTakeover(decision);
    },

    /** Submit the human's answer to one of the Agent's questions. */
    answerAgentQuestion(reply) {
      return issueAgentQuestionAnswer(reply);
    },

    /** ADR-373: restart the project's stuck Tasks, or the ones named, with fresh subagents. */
    resetProject(request) {
      return issueProjectReset(request);
    },

    /** Map the UI change-request spelling to the command contract and submit the explicit approval decision. */
    decideApproval(command) {
      void issue({
        kind: "approvalDecision",
        ...command,
        decision: command.decision === "requestChanges"
          ? "request_changes"
          : command.decision,
        idempotencyKey: crypto.randomUUID(),
      });
    },
    /** Submit an explicit desktop-stop command through the shared reconciliation path. */
    async stopDesktopControl() {
      return issue({
        kind: "desktopStop",
        idempotencyKey: crypto.randomUUID(),
      });
    },

    /** Submit an allowed intervention against the projected target/version and current authorization generation. */
    intervene(verb) {
      const target = projection.interventionTarget;
      if (
        target === undefined ||
        verb === "approve" ||
        verb === "reject"
      ) {
        setRecoverableCommand(undefined);
        setCommandFailure("That action isn't available right now.");
        return;
      }
      void issue({
        kind: "intervention",
        verb,
        targetId: target.targetId,
        expectedVersion: target.expectedVersion,
        idempotencyKey: crypto.randomUUID(),
        projectId: projection.scope.projectId,
        authorizationGeneration: projection.scope.authorizationGeneration,
      });
    },
    memory: {

      /** Request a curation preview for the exact delivered memory record and its projected version. */
      preview(recordId, verb) {
        const item = projection.memoryInspector?.delivered.find(
          (candidate) => candidate.recordId === recordId,
        );
        if (item === undefined) return;
        void issue({
          kind: "memoryPreview",
          recordId,
          expectedVersion: item.version,
          verb,
          projectId: projection.loadedProjectId,
          authorizationGeneration: projection.scope.authorizationGeneration,
          idempotencyKey: crypto.randomUUID(),
        });
      },

      /** Commit curation using the confirmed preview’s record, action hash, event position and policy version. */
      commit(preview) {
        void issue({
          kind: "memoryCuration",
          recordId: preview.recordId,
          expectedVersion: preview.recordVersion,
          verb: preview.verb,
          actionHash: preview.actionHash,
          eventPosition: preview.eventPosition,
          policyVersion: preview.policyVersion,
          projectId: projection.loadedProjectId,
          authorizationGeneration: projection.scope.authorizationGeneration,
          idempotencyKey: crypto.randomUUID(),
        });
      },
    },

    /** Resolve the exact action in the current canvas projection before opening its route or evidence coordinate. */
    invokeCanvasAction(action) {
      const canvases = projection.canvases ?? [];
      const canvas = canvases.find(({ envelope }) =>
        envelope.actions.some((candidate) =>
          candidate.actionId === action.actionId &&
          candidate.targetId === action.targetId &&
          candidate.expectedVersion === action.expectedVersion &&
          candidate.sourceCoordinate === action.sourceCoordinate
        )
      )?.envelope;
      if (canvas === undefined || !canvas.sourceCoordinates.includes(action.sourceCoordinate)) {
        setRecoverableCommand(undefined);
        setCommandFailure("The canvas is no longer available.");
        return;
      }
      if (
        action.actionId === "openRequirement" ||
        action.actionId === "reviewChangeImpact" ||
        action.actionId === "openWorkItem" ||
        action.actionId === "decideApproval"
      ) {
        navigate(
          `/project/${encodeURIComponent(projection.loadedProjectId)}/canvas/${encodeURIComponent(action.actionId)}/${encodeURIComponent(action.targetId)}`,
        );
      } else if (action.actionId === "inspectEvidence") {
        commands.openEvidence(action.sourceCoordinate);
      }
    },
    ...(selectProjectWorkspace === undefined ? {} : { selectProjectWorkspace }),
    ...(selectProjectWorkspace === undefined || projectRegistryClient.openFolder === undefined ? {} : { openProjectFolder }),
    ...(readProjectFolder === undefined ? {} : { readProjectFolder }),
    createProject,
    importProjectDefinition: importProject,
    deleteProject,
    ...(projectArchive === undefined ? {} : { projectArchive }),
    ...(projectRegistryClient.rename === undefined ? {} : {
      /** ADR-328: rename the open project at the current registry version; a failure keeps the old name and says so. */
      async renameProject(name: string): Promise<boolean> {
        if (activeProjectReadOnly.current) return false;
        setRecoverableCommand(undefined);
        setCommandFailure(undefined);
        setCommandDiagnosticId(undefined);
        try {
          await projectRegistryClient.rename!(projection.loadedProjectId, name.trim(), projection.registryVersion, crypto.randomUUID());
          setReload((value) => value + 1);
          return true;
        } catch (error: unknown) {
          setCommandDiagnosticId(await recordFailure(diagnostics, "APP_PROJECT_COMMAND_FAILED", error));
          setCommandFailure("The project could not be renamed. Its name is unchanged.");
          return false;
        }
      },
    }),
    /** Save the supplied roster against current project/registry versions and return only the committed team. */
    async replaceWorkspaceTeam(
      team: ProjectWorkspaceTeam,
    ): Promise<ProjectWorkspaceTeam | undefined> {
      if (activeProjectReadOnly.current) return undefined;
      setRecoverableCommand(undefined);
      setCommandFailure(undefined);
      setCommandDiagnosticId(undefined);
      try {
        const registry = await projectRegistryClient.replaceTeam(
          projection.loadedProjectId,
          team,
          projection.projectRevision,
          projection.registryVersion,
          crypto.randomUUID(),
        );
        const project = registry.projects.find(
          ({ id }) => id === projection.loadedProjectId,
        );
        if (project === undefined) throw new Error("PROJECT_TEAM_MISSING");

        setReload((value) => value + 1);
        return project.team;
      } catch (error: unknown) {
        setCommandDiagnosticId(
          await recordFailure(diagnostics, "APP_PROJECT_TEAM_FAILED", error),
        );
        setCommandFailure(error instanceof Error && error.message === "PROJECT_TEAM_WORK_ACTIVE"
          ? "Complete or cancel open tasks before changing team responsibilities. Agent model settings can still be edited."
          : "The project team could not be saved.");
        throw error;
      }
    },
  };

  return (
    <>
      <div className="cockpit__notifications">
      {projectReadOnly && !serviceRecovering && !feedFailureVisible && <div
        className={projectionRetrying && !projectionRecoveryTimedOut ? "cockpit__connection-progress" : "cockpit__command-failure"}
        role={projectionRetrying && !projectionRecoveryTimedOut ? "status" : "alert"}>
        <div><p>{state.readFailure?.retrying
          ? projectionRecoveryTimedOut ? "Updating the project is taking longer than usual. Retrying automatically." : "Updating project…"
          : "Project view could not refresh. Your draft and messages remain available; refresh for current work controls."}</p>
          {(!projectionRetrying || projectionRecoveryTimedOut) && lastConfirmed}
          {!projectionRetrying && state.readFailure?.diagnosticId !== undefined && <small>Diagnostic ID: <code>{state.readFailure.diagnosticId}</code></small>}
        </div>
        {(!projectionRetrying || projectionRecoveryTimedOut) && <div className="cockpit__command-failure-actions">
          <button type="button" onClick={() => {
            setReload(value => value + 1);
            if (feedDisconnected || projectionRetrying) setFeedReconnect(value => value + 1);
          }}>{projectionRetrying ? "Retry connection" : "Refresh project view"}</button>
          {!projectionRetrying && <button type="button" onClick={() => setFailurePickerOpen(value => !value)}>Choose project</button>}
        </div>}
      </div>}
      {feedFailureVisible && !serviceRecovering && <div className="cockpit__command-failure" role="alert">
        <div><p>{LIVE_UPDATES_DISCONNECTED_MESSAGE}</p>{lastConfirmed}
          {feedDiagnosticId !== undefined && <small>Diagnostic ID: <code>{feedDiagnosticId}</code></small>}
        </div>
        <div className="cockpit__command-failure-actions">
          <button type="button" onClick={() => {
            setFeedFailureVisible(false); setFeedDiagnosticId(undefined);
            setReload(value => value + 1); setFeedReconnect(value => value + 1);
          }}>Reconnect live updates</button>
          <button type="button" onClick={() => setFailurePickerOpen(value => !value)}>Choose project</button>
          {feedDiagnosticId !== undefined && <button type="button" onClick={() => void diagnostics?.reveal()}>Open diagnostics</button>}
          <button type="button" aria-label="Dismiss notification" onClick={() => setFeedFailureVisible(false)}>Dismiss</button>
        </div>
      </div>}
      {commandFailure !== undefined && (
        <div className="cockpit__command-failure" role="alert">
          <div>
            <p>{commandFailure}</p>
            {commandDiagnosticId !== undefined && (
              <small>
                Diagnostic ID: <code>{commandDiagnosticId}</code>
              </small>
            )}
          </div>
          <div className="cockpit__command-failure-actions">
            {recoverableCommand !== undefined && (
              <button
                type="button"
                onClick={() => void issue(recoverableCommand)}
              >
                Retry same action
              </button>
            )}
            {commandDiagnosticId !== undefined && (
              <button
                type="button"
                onClick={() => void diagnostics?.reveal()}
              >
                Open diagnostics
              </button>
            )}
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => {
                setCommandFailure(undefined);
                setCommandDiagnosticId(undefined);
                setRecoverableCommand(undefined);
              }}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      </div>
      {projectReadOnly && failurePickerOpen && failureProjectPicker(projection.projects)}
      {commandFailure === undefined && commandDiagnosticId !== undefined && (
        <p className="cockpit__diagnostic">
          Diagnostic ID: <code>{commandDiagnosticId}</code>{" "}
          <button
            type="button"
            onClick={() => void diagnostics?.reveal()}
          >
            Open diagnostics folder
          </button>
        </p>
      )}
      <div
        className="cockpit__service-boundary"
        aria-busy={serviceRecovering}
        inert={serviceRecovering}
      >
        <DecisionNavigation.Provider value={decisionNavigation}>
        <ReviewCacheContext.Provider value={reviewCaches.current.get(projection.loadedProjectId)}>
        <ProjectCockpit
          projection={projection}
          openingDraft={projectDrafts.current.get(projection.loadedProjectId)}
          outgoingMessages={outgoingMessages.filter(message => outgoingMessageVisible(message, projection, bootstrap.instanceId))}
          projectControlsUnavailable={projectReadOnly}
          imagePreviewsDisabled={serviceRecovering || feedDisconnected}
          commands={commands}
          recentsOpen={recentsOpen}
          onRecentsOpenChange={setRecentsOpen}
          projectSuspended={projectResumeRequired}
          projectResuming={resumingProject}
          onResumeProject={(id) => void resumeProject(id)}
          {...(workspacePresentations.current.get(
            projection.loadedProjectId,
          ) === undefined
            ? {}
            : {
                initialWorkspacePresentation:
                  workspacePresentations.current.get(
                    projection.loadedProjectId,
                  ),
              })}
          onWorkspacePresentationChange={(snapshot) => {
            if (activeProjectScope.current?.projectId !== projection.loadedProjectId ||
                activeProjectScope.current.generation !== projection.scope.authorizationGeneration ||
                activeProjectScope.current.instanceId !== bootstrap.instanceId) return;
            workspacePresentations.current.set(
              projection.loadedProjectId,
              snapshot,
            );
            if (projection.workspaceTeam !== undefined) {
              projectResumeStore.savePresentation(
                {
                  id: projection.loadedProjectId,
                  revision: projection.projectRevision,
                  team: projection.workspaceTeam,
                },
                projection.scope.authorizationGeneration,
                snapshot,
                // A departing workspace may flush its reading position after the
                // user selected another project. Saving layout must not undo that choice.
                { preserveSelectedProject: true },
              );
            }
          }}
          codingAgentReadiness={codingAgentReadiness}
          remoteWorkers={remoteWorkers}
          providerAccountBootstrap={bootstrap}
          {...(keychain === undefined ? {} : { keychain })}
          {...(mcpBrowser === undefined ? {} : { mcpBrowser })}
          {...(runtimeDependencies === undefined
            ? {}
            : { runtimeDependencies })}
          {...(diagnostics === undefined ? {} : { diagnostics })}
          outputFiles={outputFileClient}
          {...(workspaceFilesClient === undefined ? {} : { workspaceFiles: workspaceFilesClient })}
          {...(browserTabWebview === undefined
            ? {}
            : { browserTabs: browserTabWebview })}
          {...(designViewWebview === undefined ? {} : { designView: designViewWebview })}
          {...(deliveryPreviewWebview === undefined
            ? {}
            : {
                deliveryPreview: {
                  client: deliveryPreviewClient,
                  webview: deliveryPreviewWebview,
                  ...(diagnostics === undefined ? {} : { diagnostics }),
                },
              })}
        />
        </ReviewCacheContext.Provider>
        </DecisionNavigation.Provider>
      </div>
    </>
  );
}

/** Prepend a history page together with its Changes cards. */
function prependHistoryPage(
  projection: ProjectCockpitProjection,
  channelId: string,
  page: ChatHistoryPage,
): ProjectCockpitProjection {
  if (page.gitChanges !== undefined && page.gitChanges.length > 0) {
    projection = { ...projection, gitChanges: mergeChatGitChanges(projection.gitChanges ?? [], page.gitChanges) };
  }
  if (projection.channels.some(({ id, kind }) =>
    id === channelId && kind === "projectRoom"
  )) {
    return {
      ...projection,
      committed: uniqueEntries([...page.messages, ...projection.committed]),
      committedHistory: page.history,
    };
  }
  return {
    ...projection,
    teamConversations: projection.teamConversations?.map((conversation) =>
      conversation.conversationId !== channelId
        ? conversation
        : {
            ...conversation,
            messages: uniqueEntries([
              ...page.messages,
              ...conversation.messages,
            ]) as TeamConversationProjection["messages"],
            history: page.history,
          }
    ),
  };
}

/** Reconcile the same card across history and live reads using the service's observation time. */
function mergeChatGitChanges(
  previous: NonNullable<ProjectCockpitProjection["gitChanges"]>,
  incoming: NonNullable<ProjectCockpitProjection["gitChanges"]>,
): NonNullable<ProjectCockpitProjection["gitChanges"]> {
  const key = (change: (typeof incoming)[number]) => JSON.stringify([change.sourceMessageId, change.candidateId]);
  const changes = new Map(previous.map(change => [key(change), change]));
  for (const change of incoming) {
    const id = key(change), prior = changes.get(id);
    if (prior === undefined || Date.parse(change.statusRecordedAt) >= Date.parse(prior.statusRecordedAt)) changes.set(id, change);
  }
  return [...changes.values()];
}

/** Retain explicitly loaded older messages across same-project refreshes without carrying history into another project. */
function preserveLoadedHistory(
  previous: ProjectCockpitProjection,
  current: ProjectCockpitProjection,
  extended: ReadonlySet<string>,
): ProjectCockpitProjection {
  if (extended.size === 0) return current;
  if (previous.loadedProjectId !== current.loadedProjectId) return current;
  if (previous.scope.authorizationGeneration !== current.scope.authorizationGeneration) return current;
  const projectKey = `${current.loadedProjectId}\0`;
  const projectRoomId = current.channels.find(({ kind }) => kind === "projectRoom")?.id;
  const preserveProjectRoom = projectRoomId !== undefined
    && extended.has(`${projectKey}${projectRoomId}`);
  const previousConversations = new Map(
    (previous.teamConversations ?? []).map((conversation) => [
      conversation.conversationId,
      conversation,
    ]),
  );
  const historicalMessageIds = new Set<string>();
  const rememberEarlier = (prior: readonly CommittedChatEntry[], live: readonly CommittedChatEntry[]): void => {
    const liveIds = new Set(live.flatMap(entry => entry.kind === "message" ? [entry.messageId] : []));
    for (const entry of prior) {
      if (entry.kind === "message" && !liveIds.has(entry.messageId)) historicalMessageIds.add(entry.messageId);
    }
  };
  if (preserveProjectRoom) rememberEarlier(previous.committed, current.committed);
  const teamConversations = current.teamConversations?.map((conversation) => {
    const prior = previousConversations.get(conversation.conversationId);
    if (prior === undefined || !extended.has(`${projectKey}${conversation.conversationId}`)) return conversation;
    rememberEarlier(prior.messages, conversation.messages);
    return {
      ...conversation,
      messages: uniqueEntries([...prior.messages, ...conversation.messages]),
      ...(prior.history === undefined ? {} : { history: prior.history }),
    };
  });
  const historicalChanges = previous.gitChanges?.filter(change => historicalMessageIds.has(change.sourceMessageId)) ?? [];
  return {
    ...current,
    ...(historicalChanges.length === 0 ? {} : { gitChanges: mergeChatGitChanges(historicalChanges, current.gitChanges ?? []) }),
    ...(preserveProjectRoom
      ? {
          committed: uniqueEntries([...previous.committed, ...current.committed]),
          ...(previous.committedHistory === undefined
            ? {}
            : { committedHistory: previous.committedHistory }),
        }
      : {}),
    teamConversations,
  };
}

/** Preserve history order while letting the current authoritative window replace duplicate payloads. */
function uniqueEntries<T extends CommittedChatEntry>(values: readonly T[]): readonly T[] {
  const seen = new Set<string>();
  const current = new Map(values.map(value => [value.eventId, value]));
  return values.filter(({ eventId }) => {
    if (seen.has(eventId)) return false;
    seen.add(eventId);
    return true;
  }).map(value => current.get(value.eventId)!);
}

/** Bound both the request and receipt body, even if a retired transport ignores cancellation. Never replay a write. */
async function waitForMessageReceipt(delivery: AbortController,
  send: (signal: AbortSignal) => Promise<{ readonly version: number; readonly messageId?: string }>) {
  const { signal } = delivery;
  let rejectReceipt!: (reason: unknown) => void;
  const retired = new Promise<never>((_, reject) => { rejectReceipt = reject; });
  const cancel = () => rejectReceipt(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => delivery.abort(new Error("COCKPIT_MESSAGE_RECEIPT_TIMEOUT")), 30_000);
  try {
    return await Promise.race([retired, send(signal)]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
  }
}

/** Let cancellation end a backoff immediately; the next read checks abort before the feed can acknowledge anything. */
async function waitForProjectionRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(finish, Math.min(30_000, milliseconds));
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Access loss never retains a formerly readable project snapshot or draft. */
function isProjectAccessLost(error: unknown): boolean {
  return error instanceof ServiceRequestError && [401, 403, 404].includes(error.status ?? 0);
}

/** Record the stable failure code and admitted correlation context, returning no ID if diagnostics are unavailable. */
async function recordFailure(
  diagnostics: DiagnosticsPort | undefined,
  code:
    | "APP_PROJECT_LOAD_FAILED"
    | "APP_AUTONOMOUS_STATE_LOAD_FAILED"
    | "APP_LIVE_UPDATES_DISCONNECTED"
    | "APP_PROJECT_COMMAND_FAILED"
    | "APP_MESSAGE_SEND_FAILED"
    | "APP_ATTACHMENT_UPLOAD_FAILED"
    | "APP_AUTONOMOUS_COMMAND_FAILED"
    | "APP_PROJECT_CREATE_FAILED"
    | "APP_PROJECT_IMPORT_FAILED"
    | "APP_PROJECT_DELETE_FAILED"
    | "APP_PROJECT_TEAM_FAILED"
    | "APP_REQUIREMENT_REVIEW_FAILED"
    | "APP_PLAN_REVIEW_FAILED",
  error: unknown,
  operationId?: string,
): Promise<string | undefined> {
  if (diagnostics === undefined) return undefined;
  try {
    const context = diagnosticContext(error);
    const receipt = await diagnostics.record({
      code,
      severity: "error",
      ...(operationId === undefined ? {} : { operationId }),
      ...context,
    });
    return receipt.diagnosticId;
  } catch {
    return undefined;
  }
}

/** Record command start/completion by operation ID without including its payload or changing its result. */
async function recordCommandTrace(
  diagnostics: DiagnosticsPort | undefined,
  code: "APP_PROJECT_COMMAND_STARTED" | "APP_PROJECT_COMMAND_COMPLETED",
  operationId: string,
): Promise<void> {
  if (diagnostics === undefined) return;
  try {
    await diagnostics.record({
      code,
      severity: "info",
      operationId,
    });
  } catch {
    // Diagnostics are deliberately best-effort and never change command semantics.
  }
}

/** Record bounded projection/feed timing and counts without retaining project or provider content. */
async function recordPerformance(
  diagnostics: DiagnosticsPort,
  observation: CockpitPerformanceObservation,
  operationId: string,
): Promise<void> {
  try {
    if (observation.kind === "readTimeout") {
      const reasonCode = { projection: "APP_READ_PROJECTION_DEADLINE", feedConnect: "APP_READ_FEED_CONNECT_DEADLINE", feedHeartbeat: "APP_READ_FEED_HEARTBEAT_DEADLINE" }[observation.stage];
      await diagnostics.record({ code: "APP_SERVICE_READ_TIMEOUT", severity: "warning", reasonCode, durationMs: 30_000, operationId });
      return;
    }
    if (observation.kind === "feedCatchup") {
      await diagnostics.record({ code: "APP_LIVE_UPDATES_CATCHUP", severity: "info", invalidationCount: observation.invalidationCount, operationId });
      return;
    }
    if ("responseBytes" in observation) {
      await diagnostics.record({
        code: observation.kind === "openingChatLoaded" ? "APP_PROJECT_OPENING_CHAT_MEASURED" : "APP_PROJECT_PROJECTION_MEASURED",
        severity: "info",
        durationMs: observation.durationMs,
        responseBytes: observation.responseBytes,
        operationId,
      });
      return;
    }
    if (observation.kind === "feedConnection") {
      const code =
        observation.state === "initial"
          ? "APP_LIVE_UPDATES_CONNECTED"
          : observation.state === "resumed"
            ? "APP_LIVE_UPDATES_RESUMED"
            : "APP_LIVE_UPDATES_RECONNECTED";
      await diagnostics.record({ code, severity: "info", operationId });
      return;
    }
    await diagnostics.record({
      code: "APP_PROJECT_INVALIDATION_BATCH_MEASURED",
      severity: "info",
      invalidationCount: observation.invalidationCount,
      reloadCount: observation.reloadCount,
      operationId,
    });
  } catch {
    // Performance evidence must never block or alter the user-visible project path.
  }
}
