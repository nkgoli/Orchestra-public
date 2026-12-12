/** Define the presentation command boundary and mount an isolated team workspace for the selected project. */

import { PreviewInViewProvider } from "./point-context.js";
import type { OutgoingChatMessage } from "./outgoing-chat-message.js";
import type { ProjectCockpitProjection } from '@orchestra/schemas/wire';
import type { CanvasAction } from "../core/canvas.js";
import type {
ApprovalDecisionCommand,
ChatAttachmentReference,
PromoteCommand
} from "../core/chat-activity.js";
import type { AutonomousCodingAgentReadinessPort } from "../core/coding-agent-readiness.js";
import type {
InterventionVerb
} from "../core/intervention.js";
import type {
MemoryCurationPreview,
MemoryCurationVerb
} from "../core/memory-inspector.js";
import type { PlanReviewProjection } from "../core/plan-review.js";
import type { ProjectGitChangesPort } from "../core/project-git-changes.js";
import type {
ProjectWorkspaceTeam,
RegisteredProject,
} from "../core/project-registry.js";
import type {
ProjectSummary
} from "../core/project-summary.js";
import type { RequirementReviewProjection } from "../core/requirement-review.js";
import type { TaskWorkingSetAuditView } from "../core/task-working-set-audit.js";
import type {
ConnectionBootstrap,
DiagnosticsPort,
} from "../shell/ports.js";
import {
AgentTeamWorkspace,
type AgentTeamWorkspaceProps,
type WorkspacePresentationSnapshot,
} from "./AgentTeamWorkspace.js";

export interface ProjectCockpitCommands {
  readonly observeReadViews?: (projectId: string, views: readonly import("@orchestra/schemas/wire/views").CockpitDetailView[]) => void;
  readonly gitChanges?: ProjectGitChangesPort;
  /** Authenticated bootstrap forwarded only to lazy clients: the active-turn control, Task usage and Plan mode's diagrams. */
  readonly b?: ConnectionBootstrap;
  readonly selectProject: (projectId: string) => void;
  readonly selectChannel: (channelId: string) => void;
  readonly openSection: (section: string) => void;
  readonly openRoute: (route: string) => void;
  readonly openEvidence: (coordinate: string) => void;
  /** Human-authorized, content-minimized ADR-115 continuity lineage. */
  readonly loadTaskWorkingSetAudit?: (
    projectId: string,
    taskId: string,
  ) => Promise<TaskWorkingSetAuditView | null>;
  readonly loadEarlierMessages?: (
    channelId: string,
    before?: string,
  ) => Promise<boolean>;
  readonly humanProjectCommands?: import("../core/human-project-commands.js").HumanProjectCommandsPort;
  readonly sendMessage: (
    content: string,
    attachmentIds?: readonly string[],
    metadata?: import("../core/human-chat-command.js").HumanChatMetadata,
  ) => Promise<boolean>;
  /** Cancel only the displayed queued input, retaining its exact version and mutation identity. */
  readonly cancelAgentInput?: (projectId: string, messageId: string, input: NonNullable<import("@orchestra/schemas/wire").MessageEntry["agentInput"]>, idempotencyKey: string) => Promise<boolean>;
  readonly uploadAttachment?: (
    file: File,
  ) => Promise<ChatAttachmentReference | undefined>;
  /** Authenticated, project-scoped bytes for a bounded admitted image preview. */
  readonly loadAttachmentPreview?: (
    attachment: ChatAttachmentReference,
    signal?: AbortSignal,
  ) => Promise<Blob | undefined>;
  /** Authenticated, digest-verified bytes for a locally generated chat image. */
  readonly loadChatImage?: (
    image: import("@orchestra/schemas/wire").ChatImageGalleryEntry,
    signal?: AbortSignal,
  ) => Promise<Blob | undefined>;
  /** ADR-350: authenticated bytes of a screenshot kept from an agent's browser test. */
  readonly loadEvidenceImage?: (sha256: string, signal?: AbortSignal) => Promise<Blob | undefined>;
  readonly promote: (command: PromoteCommand) => void;
  readonly acceptRequirementSet?: (
    review: RequirementReviewProjection,
  ) => Promise<boolean>;
  readonly requestRequirementChanges?: (
    review: RequirementReviewProjection,
    reason: string,
  ) => Promise<boolean>;
  readonly acceptPlanVersion?: (
    review: PlanReviewProjection,
  ) => Promise<boolean>;
  readonly requestPlanChanges?: (
    review: PlanReviewProjection,
    reason: string,
  ) => Promise<boolean>;
  readonly decideApproval: (command: ApprovalDecisionCommand) => void;
  /** ADR-311/312: approve a submitted phase or ask for another round, or decide a proposed plan change. */
  readonly decideProjectPlan?: (
    decision: import("../core/project-plan.js").ProjectPlanDecision,
  ) => Promise<boolean>;
  /** ADR-319: allow or decline the Agent's request to hand a stalled Task to a fresh subagent. */
  readonly decideTaskTakeover?: (
    decision: import("../core/task-takeover.js").TaskTakeoverDecision,
  ) => Promise<boolean>;
  /** ADR-373: Reset and retry: restart the project's stuck Tasks, or the ones named, with fresh subagents. */
  readonly resetProject?: (
    request: import("../core/project-reset.js").ProjectResetRequest,
  ) => Promise<boolean>;
  /** ADR-354: read a research run's journal and pause, resume, finish or stop it. */
  readonly researchRuns?: import("../core/research-run.js").ResearchRunControls;
  /** ADR-323: answer one of the Agent's questions. */
  readonly answerAgentQuestion?: (
    reply: import("../core/agent-question.js").AgentQuestionReply,
  ) => Promise<boolean>;
  /** Single-controller desktop lease stop; absent on older services. */
  readonly stopDesktopControl?: () => Promise<boolean>;
  readonly intervene: (verb: InterventionVerb) => void;
  readonly memory?: {
    readonly preview: (
      recordId: string,
      verb: MemoryCurationVerb,
    ) => void;
    readonly commit: (preview: MemoryCurationPreview) => void;
  };
  readonly invokeCanvasAction: (action: CanvasAction) => void;
  readonly createProject?: (name: string, workspace?: import("../client/project-registry.js").CreateProjectWorkspaceInput,
    onProgress?: (progress: import("../core/project-creation-progress.js").ProjectCreationProgress | null) => void) => Promise<RegisteredProject | undefined>;
  readonly selectProjectWorkspace?: import("../shell/ports.js").ProjectWorkspaceSelectionPort["select"];
  /** Opens a chosen folder as its project; ADR-178 stages report while a new project is prepared. */
  readonly openProjectFolder?: (
    onProgress?: (progress: import("../core/project-creation-progress.js").ProjectCreationProgress | null) => void,
  ) => Promise<void>;
  /** ADR-328: rename the open project in place. */
  readonly renameProject?: (name: string) => Promise<boolean>;
  readonly readProjectFolder?: (projectId: string, signal?: AbortSignal) => Promise<{ readonly label: string }>;
  readonly importProjectDefinition?: (
    definition: string,
  ) => Promise<RegisteredProject | undefined>;
  readonly deleteProject?: (project: ProjectSummary) => Promise<boolean>;
  /** ADR-353: export a settled project to a file, or import one after a checked preview. */
  readonly projectArchive?: import("../core/project-archive.js").ProjectArchiveControls;
  readonly replaceWorkspaceTeam?: (
    team: ProjectWorkspaceTeam,
  ) => Promise<ProjectWorkspaceTeam | undefined>;
}

export interface ProjectCockpitProps {
  readonly openingDraft?: AgentTeamWorkspaceProps["openingDraft"];
  readonly outgoingMessages?: readonly OutgoingChatMessage[];
  readonly projection: ProjectCockpitProjection;
  readonly commands: ProjectCockpitCommands;
  /** A restored project remains presentation-only until the human resumes it. */
  readonly projectSuspended?: boolean;
  /** A failed read keeps chat available while decisions requiring current work are unavailable. */
  readonly projectControlsUnavailable?: boolean;
  readonly imagePreviewsDisabled?: boolean;
  readonly projectResuming?: boolean;
  readonly onResumeProject?: (projectId?: string) => void;
  readonly recentsOpen?: boolean;
  readonly onRecentsOpenChange?: (open: boolean) => void;
  readonly codingAgentReadiness?: AutonomousCodingAgentReadinessPort;
  readonly diagnostics?: DiagnosticsPort;
  readonly deliveryPreview?: AgentTeamWorkspaceProps["deliveryPreview"];
  readonly outputFiles?: AgentTeamWorkspaceProps["outputFiles"];
  readonly workspaceFiles?: AgentTeamWorkspaceProps["workspaceFiles"];
  readonly browserTabs?: AgentTeamWorkspaceProps["browserTabs"];
  readonly remoteWorkers?: AgentTeamWorkspaceProps["remoteWorkers"];
  readonly providerAccountBootstrap?: AgentTeamWorkspaceProps["providerAccountBootstrap"];
  readonly keychain?: AgentTeamWorkspaceProps["keychain"];
  readonly mcpBrowser?: import("../shell/ports.js").ShellPorts["mcpBrowser"];
  readonly runtimeDependencies?: AgentTeamWorkspaceProps["runtimeDependencies"];
  readonly initialWorkspacePresentation?: WorkspacePresentationSnapshot;
  readonly onWorkspacePresentationChange?: (
    snapshot: WorkspacePresentationSnapshot,
  ) => void;
  readonly onAppSettingsVisibilityChange?: (visible: boolean) => void;
}

/**
 * The desktop presentation root mirrors the approved Agent Team Workspace mock.
 *
 * Domain facts remain server projections and project actions still cross the existing
 * command ports. Agent identity and team membership come from the service-owned project
 * registry; only screen and dialog arrangement remain local.
 */
export function ProjectCockpit({
  openingDraft,
  outgoingMessages,
  projection,
  commands,
  projectSuspended = false,
  projectControlsUnavailable = false,
  imagePreviewsDisabled = false,
  projectResuming = false,
  onResumeProject,
  recentsOpen,
  onRecentsOpenChange,
  codingAgentReadiness,
  diagnostics,
  deliveryPreview,
  outputFiles,
  workspaceFiles,
  browserTabs,
  remoteWorkers,
  providerAccountBootstrap,
  keychain,
  mcpBrowser,
  runtimeDependencies,
  initialWorkspacePresentation,
  onWorkspacePresentationChange,
  onAppSettingsVisibilityChange,
}: ProjectCockpitProps) {
  return (
    // ADR-498: the running app's element pointed at in the Preview, for the message box.
    <PreviewInViewProvider key={JSON.stringify([projection.loadedProjectId, projection.scope.authorizationGeneration])}
      bootstrap={commands.b} projectId={projection.loadedProjectId}
      designs={projection.workHierarchy?.designs} attach={commands.uploadAttachment !== undefined}>
    <AgentTeamWorkspace
      key={JSON.stringify([projection.loadedProjectId, projection.scope.authorizationGeneration])}
      projection={projection}
      openingDraft={openingDraft}
      {...(outgoingMessages === undefined ? {} : { outgoingMessages })}
      commands={commands}
      projectSuspended={projectSuspended}
      projectControlsUnavailable={projectControlsUnavailable}
      imagePreviewsDisabled={imagePreviewsDisabled}
      projectResuming={projectResuming}
      {...(onResumeProject === undefined ? {} : { onResumeProject })}
      {...(recentsOpen === undefined ? {} : { recentsOpen })}
      {...(onRecentsOpenChange === undefined ? {} : { onRecentsOpenChange })}
      {...(initialWorkspacePresentation === undefined
        ? {}
        : { initialPresentation: initialWorkspacePresentation })}
      {...(onWorkspacePresentationChange === undefined
        ? {}
        : { onPresentationChange: onWorkspacePresentationChange })}
      {...(onAppSettingsVisibilityChange === undefined
        ? {}
        : { onAppSettingsVisibilityChange })}
      {...(codingAgentReadiness === undefined
        ? {}
        : { autonomousReadiness: codingAgentReadiness })}
      {...(diagnostics === undefined ? {} : { diagnostics })}
      {...(deliveryPreview === undefined ? {} : { deliveryPreview })}
      {...(outputFiles === undefined ? {} : { outputFiles })}
      {...(workspaceFiles === undefined ? {} : { workspaceFiles })}
      {...(browserTabs === undefined ? {} : { browserTabs })}
      {...(remoteWorkers === undefined ? {} : { remoteWorkers })}
      {...(providerAccountBootstrap === undefined ? {} : { providerAccountBootstrap })}
      {...(keychain === undefined ? {} : { keychain })}
      {...(mcpBrowser === undefined ? {} : { mcpBrowser })}
      {...(runtimeDependencies === undefined ? {} : { runtimeDependencies })}
    />
    </PreviewInViewProvider>
  );
}
