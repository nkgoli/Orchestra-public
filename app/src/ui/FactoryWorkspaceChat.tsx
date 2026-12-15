/** Render committed conversation, separately labeled provisional activity and message-bound delivery cards around the human composer. */

import { pointedElementLabel } from "../core/pointing.js";
import { findTeamAgent } from "../core/subagent.js";
import { latestUnansweredHumanMessageId, isConversationContinuation, workspaceAgentForMessage, conversationalProjectBody } from "./factory-chat-projection.js";
export { latestUnansweredHumanMessageId, isConversationContinuation, entriesForWorkspaceChannel, projectNarrativeBody, projectNarrativeConsultant } from "./factory-chat-projection.js";
import { Fragment, lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type {
  ChatAttachmentReference,
  CommittedChatEntry,
  MessageEntry,
  PromoteCommand,
  PromotionKind,
  ProvisionalActivity,
  TeamConversationProjection,
} from "../core/chat-activity.js";
import type { ProjectArtifactCitation } from "../core/workspace-tabs.js";
import type { OutgoingChatMessage } from "./outgoing-chat-message.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import type { ManagerCommunicationProjection } from "@orchestra/schemas/wire";
import {
  AgentFace,
  FactoryIcon,
  PROMOTION_OPTIONS,
  runtimeModelLabel,
  type WorkspaceAgent,
} from "./FactoryWorkspaceShared.js";
import { ConversationMarkdown } from "./ConversationMarkdown.js";
import { CopyTextButton } from "./CopyTextButton.js";
import { AgentMentionText } from "./AgentMentionText.js";
import { AgentMentionComposer } from "./AgentMentionComposer.js";
import { useHumanChatDraft, useOpeningDraftFocus, type HumanChatDraftSource } from "./human-chat-draft.js";
const ProjectFolderSelector = lazy(() => import("./ProjectFolderSelector.js"));

import type { AgentMention, HumanTaskReply } from "../core/human-chat-command.js";
import type { ResearchRunCardView } from "../core/research-run.js";
import { isEmptyPlan } from "../core/project-plan.js";
import { ChatAttachmentPreview } from "./ChatAttachmentPreview.js";
const ChatImageGallery = lazy(async () => ({ default: (await import("./ChatImageGallery.js")).ChatImageGallery }));
import { ChatReplyPreview } from "./ChatReplyPreview.js";
import type { RequirementReviewProjection } from "../core/requirement-review.js";
import type { PlanReviewProjection } from "../core/plan-review.js";
import type { CanvasProjection, CanvasViewKind } from "../core/canvas.js";
import type { ProjectDeliverySummaryProjection } from "../core/delivery-summary.js";
import type { GitChangeReference } from "../core/project-git-changes.js";
import type { AgentActivityProjection } from "../core/agent-activity.js";
import { useAgentExecutionControl } from "./AgentExecutionControls.js";
import { permissionTool } from "./tool-permission-activity.js";
import { AgentHoldLine, AgentProgressLine, currentManagerExecution, type AgentProgressHold } from "./AgentProgressLine.js";
import { formatCommittedInstant } from "./committed-instant.js";
import type { ProjectPreviewLaunchProps } from "./ProjectPreviewLaunch.js";
import { useChatScrollRestoration, type ChatScrollRestoration } from "./use-chat-scroll-restoration.js";
import { useDecisionNavigation } from "./decision-navigation.js";
import { useDesignLoader } from "./use-design-loader.js";

const WorkspaceConversationControls = lazy(() => import("./WorkspaceConversationControls.js"));
const RequirementReviewPanel = lazy(async () => {
  const module = await import("./RequirementReviewPanel.js");
  return { default: module.RequirementReviewPanel };
});
const ChatroomStatus = lazy(async () => {
  const module = await import("./ChatroomStatus.js");
  return { default: module.ChatroomStatus };
});
const PlanReviewPanel = lazy(async () => {
  const module = await import("./PlanReviewPanel.js");
  return { default: module.PlanReviewPanel };
});
const ChatActionFlyout = lazy(async () => {
  const module = await import("./ChatActionFlyout.js");
  return { default: module.ChatActionFlyout };
});
const NativeToolPermissionPrompt = lazy(() => import("./NativeToolPermissionPrompt.js"));
const PlanWelcome = lazy(async () => {
  const module = await import("./PlanWelcome.js");
  return { default: module.PlanWelcome };
});
const ConnectAgentWelcome = lazy(async () => {
  const module = await import("./PlanWelcome.js");
  return { default: module.ConnectAgentWelcome };
});
const DeliveredFilesCard = lazy(async () => {
  const module = await import("./DeliveredFilesCard.js");
  return { default: module.DeliveredFilesCard };
});
const GitChangesCard = lazy(async () => {
  const module = await import("./GitChangesCard.js");
  return { default: module.GitChangesCard };
});
const ManagerCommunicationStatus = lazy(async () => {
  const module = await import("./ManagerCommunicationStatus.js");
  return { default: module.ManagerCommunicationStatus };
});
const ConsultationProgressBanner = lazy(async () => {
  const module = await import("./ConsultationProgressBanner.js");
  return { default: module.ConsultationProgressBanner };
});
const TaskUpdateMessage = lazy(async () => {
  const module = await import("./TaskUpdateMessage.js");
  return { default: module.TaskUpdateMessage };
});
const TeamActivityStatus = lazy(async () => {
  const module = await import("./TeamActivityStatus.js");
  return { default: module.TeamActivityStatus };
});
const AgentInputDelivery = lazy(async () => ({ default: (await import("./AgentInputDelivery.js")).AgentInputDelivery }));
const ResearchRunCard = lazy(async () => ({ default: (await import("./ResearchRunCard.js")).ResearchRunCard }));
const ChatAgentWork = lazy(async () => ({ default: (await import("./ChatAgentWork.js")).ChatAgentWork }));

/** Stable empty default so memoized transcript reads do not change on every render. */
const NO_CARD_ONLY_MESSAGES: ReadonlySet<string> = new Set();
const NO_OUTGOING_MESSAGES: readonly OutgoingChatMessage[] = [];

export interface FactoryWorkspaceChatProps {
  readonly outgoingMessages?: readonly OutgoingChatMessage[];
  readonly projects?: readonly import("../core/project-summary.js").ProjectSummary[];
  readonly projectId?: string;
  readonly gitChanges?: readonly GitChangeReference[];
  /** ADR-296: messages shown only through their changes and delivered-files cards. */
  readonly cardOnlyMessageIds?: ReadonlySet<string>;
  readonly onReviewChanges?: (change: GitChangeReference, path?: string) => void;
  readonly messageTarget?: { id: string } | undefined;
  readonly onMessageLocated?: (target: undefined) => void;
  readonly scrollRestoration?: ChatScrollRestoration;
  readonly chatrooms?: readonly import("../core/chatroom.js").ChatroomView[];
  readonly onOpenChatroom?: (roomId: string) => void;
  readonly channelTitle: string;
  readonly projectName?: string;
  readonly showHeader?: boolean;
  readonly selectedAgent: WorkspaceAgent | undefined;
  readonly manager: WorkspaceAgent | undefined;
  readonly consultants: readonly WorkspaceAgent[];
  readonly canSend: boolean;
  readonly projectSuspended?: boolean;
  readonly projectControlsUnavailable?: boolean;
  /** Resume the paused project from the banner above the message box. */
  readonly onResumeProject?: () => void;
  readonly projectResuming?: boolean;
  readonly managerCommunication?: ManagerCommunicationProjection;
  readonly chatImageGallery?: import("@orchestra/schemas/wire").ChatImageGalleryProjection | undefined;
  readonly imagePreviewsDisabled?: boolean;
  readonly agentActivity?: AgentActivityProjection;
  readonly liveActivity?: {
    readonly projectId: string;
    readonly enabled: boolean;
    readonly visible: boolean;
    readonly onEnabledChange: (enabled: boolean) => void;
  };
  readonly visibleEntries: readonly CommittedChatEntry[];
  readonly teamConversations: readonly TeamConversationProjection[];
  readonly visibleProvisional: readonly ProvisionalActivity[];
  readonly requirementReview?: RequirementReviewProjection;
  readonly planReview?: PlanReviewProjection;
  /** ADR-311/312: the shared plan; a submitted phase, a proposed change or the human's open tasks show as a decision card. */
  readonly projectPlan?: import("../core/project-plan.js").WorkPlanProjection | undefined;
  /** ADR-319: the project's Tasks; one waiting on the human's takeover answer is asked in the flyout. */
  readonly workItems?: readonly import("../core/work-hierarchy.js").WorkHierarchyItem[] | undefined;
  /** ADR-323: the Agent's questions the human has not answered, asked in the flyout. */
  readonly agentQuestions?: readonly import("../core/agent-question.js").AgentQuestion[] | undefined;
  /** ADR-337: when each request waiting on the human goes ahead by default. */
  readonly humanWaitDefaults?: readonly import("../core/agent-question.js").HumanWaitDefault[] | undefined;
  readonly onOpenPlan?: () => void;
  readonly onOpenTask?: ((item: import("../core/work-hierarchy.js").WorkHierarchyItem) => void) | undefined;
  /** A new project's starter: shows the mind map in Plan mode, entering it when needed. */
  readonly onStartPlan?: (view?: import("./plan-tabs.js").PlanView) => void;
  /** ADR-491: opens the Connect dialog for the Agent, which the welcome offers while the Agent has no model. */
  readonly onConnectAgent?: (() => void) | undefined;
  /** ADR-492: starts the guided journey again, which the welcome offers while the project has no work. */
  readonly onGuidedStart?: (() => void) | undefined;
  /** ADR-492: the guided journey is on, so the welcome's starters stay away; the Connect card still shows. */
  readonly journeyActive?: boolean | undefined;
  /** ADR-355: the project's folder already held code when it was opened; its welcome offers Map this code. */
  readonly codeOrigin?: "existingFolder" | undefined;
  readonly canvases?: readonly CanvasProjection[];
  readonly showProvisional: boolean;
  readonly draft: string;
  /** Local input subscription: keystrokes do not update the workspace or transcript. */
  readonly draftSource?: HumanChatDraftSource;
  readonly draftMentions?: readonly AgentMention[];
  /** ADR-354: saved research runs remain inspectable under their original messages. */
  readonly researchRuns?: readonly ResearchRunCardView[] | undefined;
  readonly composerFailure?: string;
  readonly replyTo?: HumanTaskReply;
  readonly onReplyToTask?: (target: HumanTaskReply) => void;
  readonly onCancelReply?: () => void;
  /** ADR-360 step 2: the design in view in Design mode, which the next message names unless the human leaves it out. */
  readonly designInView?: { readonly label: string; readonly included: boolean; readonly onToggle: () => void;
    /** ADR-498: what the message is about when it is not a design, such as the part of the app pointed at in the Preview. */
    readonly subject?: string; readonly privateImage?: true } | undefined;
  /** ADR-360 step 2: the project's designs, to name a message's design and open Designs/<name> in Design mode. */
  readonly designs?: readonly import("@orchestra/schemas/wire").ProjectDesignSummary[] | undefined;
  readonly onOpenDesign?: (name: string, screenId?: string) => void;
  readonly sending: boolean;
  readonly pendingAttachments?: readonly ChatAttachmentReference[];
  readonly uploadingAttachments?: boolean;
  readonly attachmentFailure?: string;
  readonly attachmentsInvalid?: boolean;
  readonly deliverySummary?: ProjectDeliverySummaryProjection;
  readonly taskOutputSummaries?: readonly ProjectDeliverySummaryProjection[];
  readonly previewLaunch?: ProjectPreviewLaunchProps;
  readonly commands: Pick<
    ProjectCockpitCommands,
    "promote"
    | "acceptRequirementSet"
    | "requestRequirementChanges"
    | "acceptPlanVersion"
    | "requestPlanChanges"
  > & Partial<
    Pick<ProjectCockpitCommands, "openEvidence" | "loadAttachmentPreview" | "loadChatImage" | "loadEvidenceImage" | "gitChanges" | "humanProjectCommands" | "openProjectFolder" | "readProjectFolder" | "selectProject" | "decideProjectPlan"
      | "decideTaskTakeover" | "answerAgentQuestion" | "cancelAgentInput" | "b" | "researchRuns" | "resetProject">
  >;
  readonly onShowProvisional: (show: boolean) => void;
  readonly onWorkflows?: (() => void) | undefined;
  readonly onDraftChange: (draft: string, mentions?: readonly AgentMention[]) => void;
  readonly onSelectFiles?: (files: readonly File[]) => void;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly onSubmit: () => void;
  readonly onStopAndRedirect?: () => void;
  readonly onSelectManager: () => void;
  readonly onSelectAgent?: (agentId: string) => void;
  readonly onOpenOutput: () => void;
  readonly onOpenFile?: (path: string, agentAttemptId?: string, output?: import("../core/project-output.js").SubmittedOutputReference) => void;
  readonly onOpenLink?: (href: string) => void;
  readonly onOpenArtifact?: (artifact: ProjectArtifactCitation) => void;
  readonly onOpenSavedFile?: (reference: string) => void;
  readonly onOpenCanvas?: (viewKind: CanvasViewKind) => void;
  readonly onLoadEarlier?: () => Promise<boolean>;
}

/** Compose projected chat and review surfaces, attachment input and ordinary chat drafts; command callbacks own dispatch and persistence. */
export function FactoryWorkspaceChat({
  outgoingMessages = NO_OUTGOING_MESSAGES,
  projectId,
  projects = [],
  gitChanges = [],
  cardOnlyMessageIds = NO_CARD_ONLY_MESSAGES,
  onReviewChanges,
  messageTarget, onMessageLocated, scrollRestoration,
  chatrooms = [],
  onOpenChatroom,
  channelTitle,
  projectName = channelTitle,
  showHeader = true,
  selectedAgent,
  manager,
  consultants,
  canSend,
  projectSuspended = false,
  projectControlsUnavailable = false,
  onResumeProject,
  projectResuming = false,
  managerCommunication,
  chatImageGallery,
  imagePreviewsDisabled = false,
  agentActivity,
  liveActivity,
  visibleEntries,
  teamConversations,
  visibleProvisional,
  requirementReview,
  planReview,
  projectPlan,
  workItems,
  agentQuestions,
  humanWaitDefaults,
  onOpenPlan,
  onOpenTask,
  onStartPlan,
  onConnectAgent,
  onGuidedStart,
  journeyActive = false,
  codeOrigin,
  canvases = [],
  showProvisional,
  draft,
  draftSource,
  draftMentions = [],
  researchRuns,
  composerFailure,
  replyTo,
  onReplyToTask,
  onCancelReply,
  designInView,
  designs,
  onOpenDesign,
  sending,
  pendingAttachments = [],
  uploadingAttachments = false,
  attachmentFailure, attachmentsInvalid,
  deliverySummary,
  taskOutputSummaries,
  previewLaunch,
  commands,
  onShowProvisional,
  onWorkflows,
  onDraftChange,
  onSelectFiles = () => undefined,
  onRemoveAttachment = () => undefined,
  onSubmit,
  onStopAndRedirect,
  onSelectManager,
  onSelectAgent,
  onOpenOutput,
  onOpenFile = () => undefined,
  onOpenLink = () => undefined,
  onOpenArtifact,
  onOpenSavedFile,
  onOpenCanvas = () => undefined,
  onLoadEarlier,
}: FactoryWorkspaceChatProps) {
  const { timeline, awayFromLatest, jumpToLatest, jumpToMessage } = useChatScrollRestoration(scrollRestoration);
  useEffect(() => {
    if (!messageTarget || !timeline.current) return;
    const row = Array.from(timeline.current.querySelectorAll<HTMLElement>("[data-scroll-anchor]"))
      .find(item => item.dataset.scrollAnchor === messageTarget.id);
    if (row) {
      row.tabIndex = -1;
      row.focus({ preventScroll: true });
      jumpToMessage(row);
      row.addEventListener("blur", () => row.removeAttribute("tabindex"), { once: true });
    }
    onMessageLocated?.(undefined);
  }, [messageTarget, timeline, jumpToMessage, onMessageLocated]);
  // ADR-360 step 4: a phase review reads the designs it shows at their revisions.
  const navigation = useDecisionNavigation(projectId);
  const loadDesign = useDesignLoader(commands.b, projectId);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const [approvalSlot, setApprovalSlot] = useState<HTMLDivElement | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const readOnlyGitChanges = useMemo(() => {
    const client = commands.gitChanges;
    if (client === undefined) return undefined;
    return {
      readSummary: client.readSummary.bind(client),
      readDiff: client.readDiff.bind(client),
      ...(client.readChecks === undefined ? {} : { readChecks: client.readChecks.bind(client) }),
      ...(client.readHistory === undefined ? {} : { readHistory: client.readHistory.bind(client) }),
      ...(client.readHistoryDiff === undefined ? {} : { readHistoryDiff: client.readHistoryDiff.bind(client) }),
    };
  }, [commands.gitChanges]);
  const directRecipient = selectedAgent !== undefined && selectedAgent.id !== manager?.id;
  const focusedDecision = canSend && !directRecipient ? navigation?.target : undefined;
  const focusBar = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (focusedDecision) focusBar.current?.focus(); }, [focusedDecision]);
  const visibleOutgoing = canSend && !directRecipient ? outgoingMessages : NO_OUTGOING_MESSAGES;
  const replyAgent = findTeamAgent(consultants, replyTo?.agentId);
  // Approvals are decisions, not conversation content. Their contextual canvas and
  // attention surfaces retain the authoritative actions while the chat stays focused
  // on human and agent communication.
  //
  // Projection indexes change only with service data. Local draft subscriptions
  // live below this transcript in FactoryChatComposer.
  const conversationEntries = useMemo(
    () =>
      visibleEntries
        .filter((entry) => entry.kind !== "approval")
        .map((entry) =>
          entry.kind === "message"
            ? { ...entry, body: conversationalProjectBody(entry.body) }
            : entry,
        ),
    [visibleEntries],
  );
  const conversationByEventId = useMemo(() => {
    const index = new Map<string, TeamConversationProjection>();
    for (const conversation of teamConversations) {
      for (const message of conversation.messages) {
        if (!index.has(message.eventId)) index.set(message.eventId, conversation);
      }
    }
    return index;
  }, [teamConversations]);
  const gitChangesByMessage = useMemo(() => {
    const index = new Map<string, GitChangeReference[]>();
    for (const change of gitChanges) {
      const changes = index.get(change.sourceMessageId);
      if (changes === undefined) index.set(change.sourceMessageId, [change]);
      else changes.push(change);
    }
    return index;
  }, [gitChanges]);
  // A closed Task can leave the compact Work list while its thread still names a changes card.
  const changeTaskLabels = useMemo(() => {
    const labels = new Map<string, { key: string | undefined; title: string | undefined }>();
    if (gitChanges.length === 0) return labels;
    for (const thread of teamConversations) labels.set(thread.workItemId, { key: thread.workItemKey, title: thread.workItemTitle });
    for (const item of workItems ?? []) labels.set(item.id, item);
    return labels;
  }, [gitChanges.length, teamConversations, workItems]);
  // ADR-354: each research run's card follows the human message that started it.
  const researchRunsByMessage = useMemo(() => {
    const index = new Map<string, ResearchRunCardView[]>();
    for (const run of researchRuns ?? []) {
      if (run.sourceMessageId !== undefined) index.set(run.sourceMessageId, [...(index.get(run.sourceMessageId) ?? []), run]);
    }
    return index;
  }, [researchRuns]);
  /** True for an entry kept only as the anchor of its outcome cards. */
  const isCardOnly = (entry: CommittedChatEntry | undefined) =>
    entry?.kind === "message" && cardOnlyMessageIds.has(entry.messageId);
  const pendingResponseEventId = useMemo(
    () =>
      canSend
        ? latestUnansweredHumanMessageId(
            // A card-only report is not the Agent's reply to the human.
            conversationEntries.filter((entry) => !(entry.kind === "message" && cardOnlyMessageIds.has(entry.messageId))),
            manager,
            consultants,
          )
        : undefined,
    [canSend, conversationEntries, cardOnlyMessageIds, manager, consultants],
  );
  // Until you first write to the Agent, the conversation invites you to design the project with it in Plan
  // mode before building it. It shows only when the whole conversation is loaded.
  const welcome = !journeyActive && canSend && !directRecipient && visibleOutgoing.length === 0 && onLoadEarlier === undefined &&
    !conversationEntries.some((entry) => entry.kind === "message" && entry.author.kind === "human");
  // ADR-491: while the resumed project's Agent has no model, the welcome asks for one first, and its runtime line yields to it.
  const connectAgent = onConnectAgent !== undefined && manager !== undefined && manager.runtimeKind === undefined &&
    canSend && !directRecipient && !projectSuspended && !projectControlsUnavailable;
  const managerActivity = agentActivity?.agents.find((entry) =>
    entry.responsibility === "manager" && (manager === undefined || entry.agent.id === manager.id),
  );
  const managerExecution = canSend && !directRecipient && !projectSuspended
    ? currentManagerExecution(managerActivity, managerCommunication)
    : [];
  const managerTaskActive = canSend && !directRecipient && !projectSuspended &&
    ((managerActivity?.control?.workItemId !== undefined &&
      (managerActivity.status === "working" || managerActivity.status === "checking")) ||
      managerActivity?.status === "recovering");
  const managerWaiting = managerTaskActive && managerActivity?.tasks.some(task =>
    task.id === managerActivity.control?.workItemId && permissionTool(task));
  const managerExecutionVisible = managerExecution.length > 0 || managerTaskActive;
  const managerPending = canSend && !directRecipient && !projectSuspended &&
    !sending && !managerExecutionVisible &&
    managerCommunication?.state === "responding";
  const managerTaskTitle = managerTaskActive
    ? managerActivity?.tasks.find((task) => task.id === managerActivity.control?.workItemId)?.title ?? managerActivity?.tasks[0]?.title
    : undefined;
  // ADR-408: the Agent's hold, as the service reports it. Pause ends the Agent's progress line, and a paused Agent says so.
  const hold = useAgentExecutionControl({ bootstrap: commands.b, projectId,
    agentId: canSend && !projectSuspended && !projectControlsUnavailable ? manager?.id : undefined });
  const holdState = hold.control?.state;
  const holdBusy = hold.pending || hold.control?.heldByProfile === true;
  const lineHold = holdState === undefined || holdState === "paused" ? undefined : {
    state: holdState === "pausing" ? "pausing" : "running", busy: holdBusy, failure: hold.failure, onChange: () => void hold.change(),
  } satisfies AgentProgressHold;
  // ADR-408: a paused Agent's line takes the progress line's place; so does a pause taking effect with no step showing.
  const agentHeld = !sending && (holdState === "paused" || (holdState === "pausing" && !managerExecutionVisible));
  // ADR-408: let the team line track the full activity window even while the Agent has its own line.
  const agentWithOwnLine = managerExecutionVisible || agentHeld ? manager?.id : undefined;
  return (
    <section className="factory-chat" aria-label={channelTitle}>
      <h1 className="sr-only">{channelTitle}</h1>
      {showHeader && <header className="factory-chat__project-header factory-chat__project-header--workspace">
        <div className="factory-chat__project-identity">
          <FactoryIcon name="folder" size={17} />
          <strong>{directRecipient ? `${projectName} / ${selectedAgent.name}` : projectName}</strong>
          <Suspense fallback={null}><WorkspaceConversationControls previewLaunch={previewLaunch} liveActivity={liveActivity}
            showProvisional={showProvisional} onShowProvisional={onShowProvisional}
            canvases={canvases} onOpenCanvas={onOpenCanvas} /></Suspense>
        </div>
      </header>}
      {canvases.length > 0 && (
        <Suspense fallback={null}>
          <ConsultationProgressBanner
            canvases={canvases}
            onOpenVision={() => onOpenCanvas("vision")}
          />
        </Suspense>
      )}
      {planReview !== undefined && (
        <Suspense fallback={<div className="requirement-review" role="status">Opening Plan Version review…</div>}>
          <PlanReviewPanel
            review={planReview}
            {...(projectControlsUnavailable || commands.acceptPlanVersion === undefined
              ? {}
              : { onAccept: commands.acceptPlanVersion })}
            {...(projectControlsUnavailable || commands.requestPlanChanges === undefined
              ? {}
              : { onRequestChanges: commands.requestPlanChanges })}
          />
        </Suspense>
      )}
      <ol
        ref={timeline}
        className="factory-chat__timeline"
        aria-label={`${channelTitle} activity`}
      >
            {onLoadEarlier !== undefined && (
              <li className="factory-chat__history-control">
                <button
                  type="button"
                  disabled={loadingEarlier}
                  onClick={() => {
                    setLoadingEarlier(true);
                    void onLoadEarlier().finally(() => setLoadingEarlier(false));
                  }}
                >
                  {loadingEarlier ? "Loading earlier messages…" : "Load earlier messages"}
                </button>
              </li>
            )}
            {conversationEntries.map((entry, index) => {
              const cardOnly = isCardOnly(entry);
              // Cards are not a message, so the next message starts its own group.
              const continuation = !cardOnly && !isCardOnly(conversationEntries[index - 1]) &&
                isConversationContinuation(conversationEntries[index - 1], entry);
              const ownsDeliverySummary =
                taskOutputSummaries === undefined &&
                canSend &&
                deliverySummary?.sourceMessageId !== undefined &&
                entry.kind === "message" &&
                entry.messageId === deliverySummary.sourceMessageId;
              return (
                <Fragment key={entry.eventId}>
                {!cardOnly && <li
                  data-scroll-anchor={entry.eventId}
                  className={
                    [
                      entry.kind === "message" && entry.author.kind === "human"
                        ? "factory-chat__timeline-item--human"
                        : "",
                      continuation
                        ? "factory-chat__timeline-item--continuation"
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                >
                  <WorkspaceEntry
                    entry={entry}
                    conversation={conversationByEventId.get(entry.eventId)}
                    manager={manager}
                    consultants={consultants}
                    onPromote={commands.promote}
                    showDetails={showProvisional}
                    continuation={continuation}
                    onOpenLink={onOpenLink}
                    {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
                    {...(onOpenSavedFile === undefined ? {} : { onOpenSavedFile })}
                    onReplyToTask={onReplyToTask}
                    {...(onOpenDesign === undefined ? {} : { onOpenDesign, designs })}
                    {...(commands.loadAttachmentPreview === undefined
                      ? {}
                      : { loadAttachmentPreview: commands.loadAttachmentPreview })}
                  />
                  {entry.kind === "message" && entry.author.kind === "human" && entry.agentInput !== undefined && <Suspense fallback={null}>
                    <AgentInputDelivery key={`${entry.messageId}:${entry.agentInput.version}`} projectId={projectId} messageId={entry.messageId}
                      input={entry.agentInput} onCancel={projectSuspended || projectControlsUnavailable ? undefined : commands.cancelAgentInput} bootstrap={projectSuspended || projectControlsUnavailable ? undefined : commands.b} />
                  </Suspense>}
                </li>}
                {ownsDeliverySummary && (
                  <li className="factory-chat__timeline-item--delivery">
                    <Suspense fallback={null}>
                      <DeliveredFilesCard
                        delivery={deliverySummary}
                        onOpenPreview={onOpenOutput}
                        onOpenFile={onOpenFile}
                      />
                    </Suspense>
                  </li>
                )}
                {entry.kind === "message" && taskOutputSummaries?.filter((delivery) => delivery.sourceMessageId === entry.messageId).map((delivery) => (
                  <li className="factory-chat__timeline-item--delivery" key={`output:${delivery.output!.submissionId}:${delivery.output!.outputRevision}`}>
                    <Suspense fallback={null}><DeliveredFilesCard delivery={delivery}
                      onOpenFile={(path) => onOpenFile(path, undefined, delivery.output)} /></Suspense>
                  </li>
                ))}
                {entry.kind === "message" && entry.author.kind === "human" && researchRunsByMessage.get(entry.messageId)?.map((run) =>
                  <li className="factory-chat__timeline-item--delivery" key={`research:${run.workItemId}`}>
                    <Suspense fallback={null}><ResearchRunCard run={run} controls={commands.researchRuns} disabled={projectSuspended || projectControlsUnavailable} /></Suspense>
                  </li>)}
                {projectId !== undefined && entry.kind === "message" && entry.author.kind === "agent" &&
                  gitChangesByMessage.get(entry.messageId)?.map((change) => {
                    const task = changeTaskLabels.get(change.workItemId);
                    const taskTitle = task?.title ?? (entry.taskUpdate?.workItemId === change.workItemId
                      ? entry.taskUpdate.workItemTitle : undefined);
                    return <li className="factory-chat__timeline-item--delivery" key={`changes:${change.candidateId}`}>
                      <Suspense fallback={null}><GitChangesCard key={`${projectId}:${change.candidateId}`} projectId={projectId}
                        change={change} authorName={entry.author.displayName} taskKey={task?.key} taskTitle={taskTitle}
                        client={projectControlsUnavailable ? readOnlyGitChanges : commands.gitChanges} onReview={onReviewChanges} /></Suspense>
                    </li>;
                  })}
                </Fragment>
              );
            })}
            {visibleOutgoing.map((message) => (
              <li key={message.idempotencyKey} className="factory-chat__timeline-item--human">
                <article className="factory-message factory-message--human factory-message--outgoing"
                  data-outgoing-message={message.idempotencyKey} aria-label="Your outgoing message">
                  <div>
                    <span className="sr-only">You</span>
                    {message.content.length > 0 && <p className="factory-message__outgoing-text">{message.content}</p>}
                    {message.attachmentCount > 0 && <small className="factory-message__outgoing-attachments">
                      {message.attachmentCount} {message.attachmentCount === 1 ? "attachment" : "attachments"}
                    </small>}
                    <small className="factory-message__outgoing-status" role="status">{message.state === "sending" ? "Sending…" : "Sent"}</small>
                  </div>
                </article>
              </li>
            ))}
            {canSend && !directRecipient && chatImageGallery !== undefined && chatImageGallery.totalCount > 0 && commands.loadChatImage !== undefined && (
              <li className="factory-chat__timeline-item--delivery">
                <Suspense fallback={<p role="status">Opening generated images…</p>}>
                  <ChatImageGallery key={chatImageGallery.galleryId} gallery={chatImageGallery} loadImage={commands.loadChatImage} disabled={imagePreviewsDisabled} />
                </Suspense>
              </li>
            )}
            {canSend && requirementReview !== undefined && (
              <li className="factory-chat__timeline-item--decision">
                <Suspense fallback={<div className="requirement-review requirement-review--chat" role="status">Opening decision controls…</div>}>
                  <RequirementReviewPanel
                    review={requirementReview}
                    presentation="chat"
                    {...(projectControlsUnavailable || commands.acceptRequirementSet === undefined
                      ? {}
                      : { onAccept: commands.acceptRequirementSet })}
                    {...(projectControlsUnavailable || commands.requestRequirementChanges === undefined
                      ? {}
                      : { onRequestChanges: commands.requestRequirementChanges })}
                    onOpenSource={commands.openEvidence}
                  />
                </Suspense>
              </li>
            )}
            {showProvisional &&
              visibleProvisional.map((entry) => (
                <li key={entry.provisionalId}>
                  <WorkspaceProvisional entry={entry} />
                </li>
              ))}
            {conversationEntries.length === 0 && visibleOutgoing.length === 0 && !welcome && !managerExecutionVisible && !managerPending &&
              (!showProvisional || visibleProvisional.length === 0) && (
                <li className="factory-chat__empty">
                  No messages yet.
                </li>
              )}
      </ol>
      {/* Show Jump to latest when newer messages are below the visible conversation. */}
      {awayFromLatest && <div className="factory-chat__latest">
        <button type="button" className="factory-chat__jump-latest" aria-label="Jump to the latest message" onClick={(event) => {
          jumpToLatest();
          // The button leaves once it has done its work; a keyboard press hands focus to the message box rather than the page.
          if (event.detail === 0) composerInput.current?.focus();
        }}>
          <span aria-hidden="true">↓</span>Jump to latest
        </button>
      </div>}
      {canSend && chatrooms.length > 0 && onOpenChatroom && <Suspense fallback={null}>
        <ChatroomStatus rooms={chatrooms} onOpen={onOpenChatroom}
          visible={(liveActivity?.enabled ?? true) && (liveActivity?.visible ?? true) && !projectSuspended} />
      </Suspense>}
      {liveActivity !== undefined && !(canSend && !directRecipient && agentActivity?.agents.some((entry) => entry.responsibility === "consultant" && entry.tasks.length > 0)) && <Suspense fallback={null}>
        <TeamActivityStatus key={liveActivity.projectId} projectId={liveActivity.projectId}
          projection={agentActivity?.teamActivity} agentWithOwnLine={agentWithOwnLine} enabled={liveActivity.enabled}
          visible={liveActivity.visible} suspended={projectSuspended || projectControlsUnavailable}
          {...(onSelectAgent === undefined ? {} : { onSelectAgent })} />
      </Suspense>}
      {focusedDecision && <div className="decision-focus">
        <span>{projectControlsUnavailable ? "Updating request…" : focusedDecision.kind === "permission" && projectSuspended
          ? "Project paused. Resume to check tool permissions." : "Needs you · Selected request"}</span>
        <button type="button" ref={focusBar} onClick={navigation?.clear}>Show all requests</button>
      </div>}
      {commands.b !== undefined && projectId !== undefined && !projectSuspended && !projectControlsUnavailable && (
          <Suspense fallback={null}>
            <NativeToolPermissionPrompt key={`${commands.b.instanceId}:${projectId}`} bootstrap={commands.b} projectId={projectId}
              focusRequest={focusedDecision}
              approvalSlot={canSend ? approvalSlot : null} projectName={projectName === channelTitle ? undefined : projectName}
              agents={[...(manager === undefined ? [] : [manager]), ...consultants]} tasks={workItems} />
          </Suspense>
        )}
      {canSend ? (
        <>
          {projectSuspended ? (
            <div id="manager-communication-status" className="factory-chat__paused" role="status">
              <p><strong>Project paused.</strong> Its agents don&apos;t run until you resume it.</p>
              {onResumeProject !== undefined && <button type="button" className="factory-chat__resume" disabled={projectResuming}
                onClick={onResumeProject}>{projectResuming ? "Resuming…" : "Resume project"}</button>}
            </div>
          ) : agentHeld && (holdState === "paused" || holdState === "pausing") ? (
            // ADR-408: a paused Agent says so where its progress line was, with Resume at the end.
            <AgentHoldLine agentName={manager?.name ?? "Agent"} state={holdState} busy={holdBusy} failure={hold.failure}
              onChange={() => void hold.change()} />
          ) : managerExecutionVisible && !sending ? (
            // ADR-348: one quiet line above the message box while the Agent works.
            <AgentProgressLine
              agentName={manager?.name ?? "Agent"}
              entries={managerExecution}
              waitingForApproval={managerWaiting}
              fallback={managerActivity?.status === "recovering"
                ? managerTaskTitle === undefined ? "Recovering automatically" : `Recovering ${managerTaskTitle}`
                : managerTaskTitle === undefined ? "Working on your request" : `Working on ${managerTaskTitle}`}
              recovering={managerActivity?.status === "recovering"}
              {...(managerCommunication?.state === "responding" && managerCommunication.activity !== undefined
                ? { activity: managerCommunication.activity } : {})}
              {...(managerTaskTitle === undefined ? {} : { taskTitle: managerTaskTitle })}
              {...(managerCommunication?.state === "responding" ? { since: managerCommunication.observedAt } : {})}
              {...(onSelectAgent === undefined || managerActivity === undefined
                ? {}
                : { onOpenActivity: () => onSelectAgent(managerActivity.agent.id) })}
              {...(lineHold === undefined ? {} : { hold: lineHold })}
            />
          ) : connectAgent && !sending ? null : (
            <Suspense fallback={null}>
              <ManagerCommunicationStatus
                actorName={manager?.name ?? "Agent"}
                {...(replyTo === undefined ? {} : { sendingRecipientName: replyAgent?.name ?? "the original agent" })}
                communication={managerCommunication}
                sending={sending}
                waitingForResponse={pendingResponseEventId !== undefined}
                activities={visibleProvisional}
                {...(lineHold === undefined ? {} : { hold: lineHold })}
              />
            </Suspense>
          )}
          {/* What waits on the human is a flyout on the message box, like Codex and Claude. */}
          {(focusedDecision || welcome || connectAgent || (projectPlan?.assetApprovalCount ?? 0) > 0 || projectPlan?.review !== undefined || projectPlan?.proposal !== undefined || projectPlan?.yourTasks !== undefined ||
            workItems?.some((item) => item.takeover !== undefined || item.recovery === "needsYou") === true || (agentQuestions?.length ?? 0) > 0) && (
            <Suspense fallback={null}>
              <ChatActionFlyout focusRequest={focusedDecision} plan={projectPlan} workItems={workItems} questions={agentQuestions} defaults={humanWaitDefaults} paused={projectSuspended}
                decisionsDisabled={projectControlsUnavailable}
                agents={[...(manager === undefined ? [] : [manager]), ...consultants]} agentId={manager?.id}
                onPlanDecision={commands.decideProjectPlan} onTakeoverDecision={commands.decideTaskTakeover} onReset={commands.resetProject}
                onQuestionAnswer={commands.answerAgentQuestion} onOpenPlan={onOpenPlan} onOpenTask={onOpenTask}
                onOpenPreview={previewLaunch?.onOpen} onLoadScreenshot={commands.loadEvidenceImage} onLoadDesign={loadDesign} onOpenDesign={onOpenDesign}
                welcome={connectAgent ? <Suspense fallback={null}>
                  <ConnectAgentWelcome agentName={manager.name} onConnect={onConnectAgent} />
                </Suspense> : welcome ? <Suspense fallback={null}>
                  <PlanWelcome draft={draft} draftSource={draftSource} onDraft={(prompt) => onDraftChange(prompt)} onOpenPlan={onOpenPlan}
                    onGuidedStart={onGuidedStart}
                    onRequestChange={codeOrigin === "existingFolder" && (projectPlan === undefined || isEmptyPlan(projectPlan))
                      ? () => composerInput.current?.focus() : undefined}
                    onStart={() => { onStartPlan?.(); composerInput.current?.focus(); }}
                    onMapCode={codeOrigin === "existingFolder" && commands.decideProjectPlan !== undefined && !projectSuspended && !projectControlsUnavailable &&
                      (projectPlan === undefined || isEmptyPlan(projectPlan)) ? async (ops) => {
                        // The human's plan edit; the new plan's phases show while the Agent maps the code.
                        const recorded = await commands.decideProjectPlan!({ kind: "edit", expectedVersion: projectPlan?.version ?? 0, ops });
                        if (recorded) onStartPlan?.("flow");
                        return recorded;
                      } : undefined} />
                </Suspense> : undefined} />
            </Suspense>
          )}
          <FactoryChatComposer onWorkflows={onWorkflows}
            composerInput={composerInput} approvalSlotRef={setApprovalSlot} draft={draft} draftMentions={draftMentions} draftSource={draftSource}
            projectId={projectId} projects={projects} channelTitle={channelTitle} selectedAgent={selectedAgent}
            manager={manager} consultants={consultants} projectSuspended={projectSuspended}
            managerCommunication={managerCommunication} sending={sending} pendingAttachments={pendingAttachments}
            uploadingAttachments={uploadingAttachments} attachmentFailure={attachmentFailure} attachmentsInvalid={attachmentsInvalid}
            composerFailure={composerFailure} replyTo={replyTo} onCancelReply={onCancelReply} designInView={designInView}
            commands={commands} onDraftChange={onDraftChange} onSelectFiles={onSelectFiles}
            onRemoveAttachment={onRemoveAttachment} onSubmit={onSubmit} onStopAndRedirect={onStopAndRedirect}
          >
          {/* P10COMPOSER-01: who is working is the box's top line; the whole list opens above the box. */}
          {!directRecipient && !projectSuspended && agentActivity !== undefined &&
            (liveActivity?.enabled ?? true) && (liveActivity?.visible ?? true) && <Suspense fallback={null}>
              <ChatAgentWork key={projectId} projection={agentActivity} bootstrap={commands.b} projectId={projectId}
                {...(onSelectAgent === undefined ? {} : { onSelectAgent })}
                onReset={commands.resetProject}
                agentTakeover={commands.decideTaskTakeover === undefined ? undefined : (taskId) => {
                  // ADR-356: the service says which Tasks the human can hand to the Agent now.
                  const item = workItems?.find((candidate) => candidate.id === taskId);
                  return item?.agentTakeover !== true ? undefined
                    : () => commands.decideTaskTakeover!({ taskId, expectedVersion: item.version, decision: "agent" });
                }} />
            </Suspense>}
          </FactoryChatComposer>
        </>
      ) : (
        <footer className="factory-chat__readonly">
          <span>{directRecipient ? "Agent history" : "Task history"}. Send requests in Project Chat. Use Reply to contact a Task's owner.</span>
          {manager !== undefined && (
            <button type="button" onClick={onSelectManager}>
              <FactoryIcon name="messages" />
              Open Project Chat
            </button>
          )}
        </footer>
      )}
    </section>
  );
}


type FactoryChatComposerProps = Pick<FactoryWorkspaceChatProps,
  "draft" | "draftMentions" | "draftSource" | "projectId" | "projects" | "channelTitle" |
  "selectedAgent" | "manager" | "consultants" | "projectSuspended" | "managerCommunication" |
  "sending" | "pendingAttachments" | "uploadingAttachments" | "attachmentFailure" | "attachmentsInvalid" |
  "composerFailure" | "replyTo" | "onCancelReply" | "designInView" | "commands" | "onDraftChange" |
  "onWorkflows" | "onSelectFiles" | "onRemoveAttachment" | "onSubmit" | "onStopAndRedirect"> & {
    readonly composerInput: RefObject<HTMLTextAreaElement | null>;
    readonly approvalSlotRef: (slot: HTMLDivElement | null) => void;
    readonly children: ReactNode;
  };

/** Only the input observes each character; service activity and history remain sibling surfaces. */
function FactoryChatComposer({ onWorkflows, draft: controlledDraft, draftMentions: controlledMentions, draftSource,
  projectId, projects = [], channelTitle, selectedAgent, manager, consultants, projectSuspended = false,
  managerCommunication, sending, pendingAttachments = [], uploadingAttachments = false,
  attachmentFailure, attachmentsInvalid, composerFailure, replyTo, onCancelReply, designInView, commands, onDraftChange,
  onSelectFiles = () => undefined, onRemoveAttachment = () => undefined, onSubmit, onStopAndRedirect,
  composerInput, approvalSlotRef, children }: FactoryChatComposerProps) {
  const { draft, draftMentions } = useHumanChatDraft(draftSource, controlledDraft, controlledMentions);
  useOpeningDraftFocus(draftSource, composerInput);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const replyAgent = findTeamAgent(consultants, replyTo?.agentId);
  const directRecipient = selectedAgent !== undefined && selectedAgent.id !== manager?.id;
  // Only an explicit reply goes directly to the existing Task owner.
  const directCommand = replyTo !== undefined;
  const communicationReady =
    !projectSuspended &&
    (directCommand || managerCommunication === undefined ||
      managerCommunication.state === "ready" ||
      managerCommunication.state === "responding");
  const hasDraft = draft.trim().length > 0 || pendingAttachments.length > 0;
  const canAttach = communicationReady && !sending && !uploadingAttachments && !directCommand;
  const staleMention = !directCommand && draftMentions.find(mention =>
    !consultants.some(agent => agent.id === mention.agentId && agent.name === mention.label));
  const toManager = manager?.name ?? "the Agent";
  const blockedReply = directCommand && (!replyAgent || pendingAttachments.length > 0);
  const canSubmit = communicationReady && !sending && !uploadingAttachments && !attachmentsInvalid &&
    !blockedReply && !staleMention && hasDraft;

  // Native field sizing grows and shrinks during normal layout, including when the panel changes width.
  // Resetting height and reading scrollHeight would force layout on every keystroke.
  const [nativeSizing] = useState(() => globalThis.CSS?.supports?.("field-sizing", "content") === true);
  const fallbackDraft = nativeSizing ? undefined : draft;
  useEffect(() => {
    const input = composerInput.current;
    if (input === null || fallbackDraft === undefined) return;
    input.style.height = "0px";
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  }, [composerInput, fallbackDraft]);
  return (
          <form
          className={
            draggingFiles
              ? "factory-chat__composer factory-chat__composer--dragging-files"
              : "factory-chat__composer"
          }
          onPaste={(event) => {
            const files = filesFromTransfer(event.clipboardData, "clipboard");
            if (files.length === 0) return;
            event.preventDefault();
            if (canAttach) {
              onSelectFiles(files);
            }
          }}
          onDragEnter={(event) => {
            if (!transferContainsFiles(event.dataTransfer)) return;
            event.preventDefault();
            if (canAttach) {
              setDraggingFiles(true);
            }
          }}
          onDragOver={(event) => {
            if (!transferContainsFiles(event.dataTransfer)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect =
              !canAttach
                ? "none"
                : "copy";
          }}
          onDragLeave={(event) => {
            if (
              event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget)
            ) {
              return;
            }
            setDraggingFiles(false);
          }}
          onDrop={(event) => {
            const files = filesFromTransfer(event.dataTransfer, "drop");
            if (files.length === 0) return;
            event.preventDefault();
            setDraggingFiles(false);
            if (canAttach) {
              onSelectFiles(files);
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) onSubmit();
          }}
        >
          {children}
          {draggingFiles && canAttach && (
            <span className="factory-chat__drop-hint" role="status">
              Drop files to attach
            </span>
          )}
          <input
            ref={attachmentInput}
            className="sr-only"
            type="file"
            tabIndex={-1}
            multiple
            aria-label="Attach files"
            disabled={!canAttach}
            onChange={(event) => {
              if (!canAttach) return;
              onSelectFiles([...event.currentTarget.files ?? []]);
              event.currentTarget.value = "";
              composerInput.current?.focus();
            }}
          />
          <label htmlFor="manager-message" className="sr-only">
            Message {directCommand ? replyAgent?.name ?? "Task owner" : manager?.name ?? selectedAgent?.name}
          </label>
          <div className="factory-chat__context">
            {!directCommand && hasDraft && <div className="factory-chat__destination">
              To <strong>{toManager}</strong> · Project Chat{draftMentions.length > 0 && " · Mentions go through the Agent"}
            </div>}
            {staleMention && <p role="alert" className="human-command-error">
              The team changed. Remove or reselect @{staleMention.label}.
            </p>}
            {replyTo !== undefined && <div className="human-task-reply" role="status">
              <span className="factory-chat__destination">
                To <strong>{replyAgent?.name ?? "the Task owner"}</strong> · {replyTo.title} · Text only
                {!replyAgent ? " · This owner is no longer on the team." :
                  pendingAttachments.length > 0 ? " · Remove the files or move this draft to Project Chat." : ""}
              </span>
              <button type="button" disabled={sending} onClick={onCancelReply}>
                {hasDraft ? `Move draft to ${toManager}` : "Cancel reply"}
              </button>
              {replyTo.preview && <ChatReplyPreview preview={replyTo.preview} composing loadAttachmentPreview={commands.loadAttachmentPreview} />}
            </div>}
            {(pendingAttachments.length > 0 || uploadingAttachments || attachmentFailure !== undefined) && (
              <div className="factory-chat__pending-attachments" aria-live="polite">
                {pendingAttachments.length > 0 && (
                  <ul aria-label="Files ready to send">
                    {pendingAttachments.map((attachment) => (
                      <ChatAttachmentPreview
                        key={attachment.attachmentId}
                        attachment={attachment}
                        {...(commands.loadAttachmentPreview === undefined
                          ? {}
                          : { loadPreview: commands.loadAttachmentPreview })}
                        onRemove={() => onRemoveAttachment(attachment.attachmentId)}
                      />
                    ))}
                  </ul>
                )}
                {uploadingAttachments && <small>Uploading securely…</small>}
                {attachmentFailure !== undefined && (
                  <small role="alert">{attachmentFailure}</small>
                )}
              </div>
            )}
            {designInView !== undefined && (designInView.included
              ? <div className="design-in-view" role="status">
                <span>{designInView.privateImage ? "Attach" : "About"} <strong>{designInView.label}</strong></span>
                <button type="button" disabled={sending} aria-label={`Leave ${designInView.subject ?? "the design"} out of this message`}
                  title={`Leave ${designInView.subject ?? "the design"} out of this message`} onClick={designInView.onToggle}>×</button>
              </div>
              : <div className="design-in-view design-in-view--off" role="status">
                <span>{designInView.privateImage ? "The reviewed image is" : designInView.subject === undefined ? "The design is" : "The part of the app you pointed at is"} left out of this message.</span>
                <button type="button" disabled={sending} onClick={designInView.onToggle}>Include it</button>
              </div>)}
          </div>
          {composerFailure && <p className="human-command-error" role="alert">{composerFailure}</p>}
          <span id="manager-message-attachment-hint" className="sr-only">
            {directCommand ? "Task replies take text only." : "Paste or drop images, documents, or files to attach them."}
          </span>
          <div className="factory-chat__composer-row">
            <AgentMentionComposer inputRef={composerInput} draft={draft} mentions={draftMentions} agents={consultants}
              placeholder={replyTo === undefined ? `Message ${selectedAgent?.name ?? manager?.name ?? channelTitle}` : "Reply with a question or instructions for this Task"} onChange={onDraftChange}
              onSubmit={() => { if (canSubmit) onSubmit(); }} disabled={sending} />
            <button
              className="factory-chat__attach-button"
              type="button"
              aria-label="Attach files"
              title={directCommand ? "Task replies take text only" : "Attach files. You can also paste or drop them here."}
              disabled={!canAttach}
              onClick={() => attachmentInput.current?.click()}
            >
              <FactoryIcon name="plus" size={22} />
            </button>
            <div className="factory-chat__tools">
              {onWorkflows && !directCommand && !directRecipient && <button type="button" className="factory-chat__workflows"
                aria-label="Saved workflows" title="Saved workflows" aria-haspopup="dialog" disabled={sending}
                onClick={onWorkflows}><FactoryIcon name="mindmap" size={17} /></button>}
              <div className="factory-chat__approval-slot" ref={approvalSlotRef} />
              {projectId !== undefined && commands.openProjectFolder !== undefined && <Suspense fallback={null}>
                <ProjectFolderSelector key={projectId} projectId={projectId} projects={projects} commands={commands} />
              </Suspense>}
            </div>
            {onStopAndRedirect !== undefined && !directCommand && !directRecipient &&
              (draft.trim().length > 0 || pendingAttachments.length > 0) && <div className="factory-chat__redirect">
                <button type="button" disabled={!canSubmit} onClick={onStopAndRedirect}
                  title="Stop the current turn and send this message instead">Stop and redirect</button>
              </div>}
            <button
              className="factory-chat__send-button"
              type="submit"
              aria-label="Send"
              aria-busy={sending}
              title={sending ? "Sending…" : uploadingAttachments ? "Waiting for attachments" : !communicationReady
                ? "Waiting for chat to be ready" : blockedReply || staleMention || attachmentsInvalid ? "Review your draft before sending"
                : !canSubmit ? directCommand ? "Write a reply" : "Write a message or attach a file"
                : `Send to ${replyAgent?.name ?? toManager} (Enter)`}
              disabled={!canSubmit}
            >
              {sending ? (
                <FactoryIcon name="clock" size={18} />
              ) : (
                <FactoryIcon name="arrowRight" size={18} />
              )}
            </button>
          </div>
          </form>
  );
}

type AttachmentTransferSource = "clipboard" | "drop";

/** Prefer the transfer’s file list, fall back to file items and assign names only to unnamed clipboard files. */
export function filesFromTransfer(
  transfer: DataTransfer,
  source: AttachmentTransferSource,
): readonly File[] {
  const directFiles = Array.from(transfer.files ?? []);
  const files =
    directFiles.length > 0
      ? directFiles
      : Array.from(transfer.items ?? [])
          .filter((item) => item.kind === "file")
          .map((item) => item.getAsFile())
          .filter((file): file is File => file !== null);

  return source === "clipboard"
    ? files.map((file, index) => namedClipboardFile(file, index))
    : files;
}

/** Detect file-bearing drag data before allowing the composer to consume the gesture. */
function transferContainsFiles(transfer: DataTransfer): boolean {
  return (
    Array.from(transfer.types ?? []).includes("Files") ||
    (transfer.files?.length ?? 0) > 0 ||
    Array.from(transfer.items ?? []).some((item) => item.kind === "file")
  );
}

/** Preserve named files and create a metadata-preserving wrapper only when a pasted file needs a display name. */
function namedClipboardFile(file: File, index: number): File {
  if (file.name.trim().length > 0) return file;
  const extension = clipboardImageExtension(file.type);
  const safeName = extension === undefined
    ? `pasted-file-${index + 1}`
    : `pasted-image-${index + 1}.${extension}`;
  return new File([file], safeName, {
    type: file.type,
    lastModified: file.lastModified,
  });
}

/** Map the supported image media types to filename extensions without inspecting or validating file bytes. */
function clipboardImageExtension(mediaType: string): string | undefined {
  switch (mediaType.toLowerCase()) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
      return "bmp";
    default:
      return undefined;
  }
}

/** Route committed messages and tool groups to their views while leaving approvals to decision surfaces. */
function WorkspaceEntry({
  entry,
  conversation,
  manager,
  consultants,
  onPromote,
  showDetails,
  continuation,
  onOpenLink,
  onOpenArtifact,
  onOpenSavedFile,
  loadAttachmentPreview,
  onReplyToTask,
  onOpenDesign,
  designs,
}: {
  readonly entry: CommittedChatEntry;
  readonly conversation: TeamConversationProjection | undefined;
  readonly manager: WorkspaceAgent | undefined;
  readonly consultants: readonly WorkspaceAgent[];
  readonly onPromote: (command: PromoteCommand) => void;
  readonly showDetails: boolean;
  readonly continuation: boolean;
  readonly onOpenLink: (href: string) => void;
  readonly onOpenArtifact?: (artifact: ProjectArtifactCitation) => void;
  readonly onOpenSavedFile?: (reference: string) => void;
  readonly loadAttachmentPreview?: ProjectCockpitCommands["loadAttachmentPreview"];
  readonly onReplyToTask?: (target: HumanTaskReply) => void;
  readonly onOpenDesign?: (name: string, screenId?: string) => void;
  readonly designs?: readonly import("@orchestra/schemas/wire").ProjectDesignSummary[] | undefined;
}) {
  if (entry.kind === "approval") return null;
  if (entry.kind === "message") {
    return (
      <WorkspaceMessage
        entry={entry}
        conversation={conversation}
        manager={manager}
        consultants={consultants}
        onPromote={onPromote}
        showDetails={showDetails}
        continuation={continuation}
        onOpenLink={onOpenLink}
        {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
        {...(onOpenSavedFile === undefined ? {} : { onOpenSavedFile })}
        onReplyToTask={onReplyToTask}
        {...(onOpenDesign === undefined ? {} : { onOpenDesign, designs })}
        {...(loadAttachmentPreview === undefined
          ? {}
          : { loadAttachmentPreview })}
      />
    );
  }
  if (entry.kind === "toolGroup") {
    return (
      <details className="factory-event factory-event--tools">
        <summary>{entry.label}</summary>
        <ol>
          {entry.calls.map((call) => (
            <li key={call.callId}>
              <strong>{call.toolName}</strong>
              <small>Untrusted {call.provenance} content</small>
              <p>Input: {call.inputSummary}</p>
              <p>Result: {call.resultSummary}</p>
            </li>
          ))}
        </ol>
      </details>
    );
  }
  const label =
    entry.kind === "speechAct"
      ? `Typed ${entry.speechAct}: ${entry.summary}`
      : entry.kind === "stateTransition"
        ? `${entry.subjectLabel}: ${entry.transitionLabel}`
        : entry.kind === "error"
          ? `Error ${entry.stableCode}: ${entry.summary}`
          : `Final: ${entry.summary}`;
  return <article className="factory-event">{label}</article>;
}

/** Render recorded authorship, typed Task updates, reply metadata and attachments; promotion requires an explicit click. */
function WorkspaceMessage({
  entry,
  conversation,
  manager,
  consultants,
  onPromote,
  showDetails,
  continuation,
  onOpenLink,
  onOpenArtifact,
  onOpenSavedFile,
  loadAttachmentPreview,
  onReplyToTask,
  onOpenDesign,
  designs,
}: {
  readonly entry: MessageEntry;
  readonly conversation: TeamConversationProjection | undefined;
  readonly manager: WorkspaceAgent | undefined;
  readonly consultants: readonly WorkspaceAgent[];
  readonly onPromote: (command: PromoteCommand) => void;
  readonly showDetails: boolean;
  readonly continuation: boolean;
  readonly onOpenLink: (href: string) => void;
  readonly onOpenArtifact?: (artifact: ProjectArtifactCitation) => void;
  readonly onOpenSavedFile?: (reference: string) => void;
  readonly loadAttachmentPreview?: ProjectCockpitCommands["loadAttachmentPreview"];
  readonly onReplyToTask?: (target: HumanTaskReply) => void;
  readonly onOpenDesign?: (name: string, screenId?: string) => void;
  readonly designs?: readonly import("@orchestra/schemas/wire").ProjectDesignSummary[] | undefined;
}) {
  const [promoting, setPromoting] = useState(false);
  const [promotionKind, setPromotionKind] =
    useState<PromotionKind>("proposal");
  // Refreshed projections replace message objects. Reformat only the timestamps that actually changed.
  const committedAtLabel = useMemo(() => formatCommittedInstant(entry.committedAt), [entry.committedAt]);
  const agent = workspaceAgentForMessage(entry, manager, consultants);
  const name = agent?.name ?? entry.author.displayName;
  const messageModelLabel = entry.author.kind === "agent"
    ? runtimeModelLabel(entry.author.attribution.configuredModel)
    : undefined;
  const visibleName = messageModelLabel === undefined
    ? name
    : `${name} (${messageModelLabel})`;
  const fallback: WorkspaceAgent = {
    id:
      entry.author.kind === "agent"
        ? `${entry.author.attribution.logicalRole}-${name}`
        : `human-${name}`,
    name,
    role:
      entry.author.kind === "agent"
        ? entry.author.attribution.logicalRole
        : "Project owner",
    color: entry.author.kind === "agent" ? "#7ea8ee" : "#d8d3e2",
  };
  const human = entry.author.kind === "human";
  const managerAuthored = !human && agent?.id === manager?.id;
  return (
    <article
      className={`factory-message${human ? " factory-message--human" : " factory-message--team"}${managerAuthored ? " factory-message--manager" : ""}${continuation ? " factory-message--continuation" : ""}`}
      style={{ "--agent-color": (agent ?? fallback).color } as React.CSSProperties}
    >
      {continuation ? (
        <span className="factory-message__avatar-spacer" aria-hidden="true" />
      ) : (
        <AgentFace agent={agent ?? fallback} size="message" />
      )}
      <div>
        <header className={human || continuation ? "sr-only" : undefined}>
          <strong>{visibleName}</strong>
          <time dateTime={entry.committedAt} title={entry.committedAt}>
            {committedAtLabel}
          </time>
        </header>
        {showDetails && (
          <small className="factory-message__context">
            {conversation === undefined
              ? entry.author.kind === "human"
                ? `You ↔ ${manager?.name ?? "Agent"}`
                : "Agent update"
              : agent?.id === manager?.id
                ? `Agent delegation · ${conversation.workItemTitle ?? "Task"}`
                : `Update to ${manager?.name ?? "Agent"} · ${
                    conversation.workItemTitle ?? "Task"
                  }`}
          </small>
        )}
        {showDetails && entry.author.kind === "agent" && (
          <small className="factory-message__lineage">
            {workspaceAttribution(entry)}
          </small>
        )}
        {showDetails && entry.provenance !== undefined && (
          <small className="factory-message__provenance">
            Untrusted {entry.provenance} content
          </small>
        )}
        {entry.replyPreview && <ChatReplyPreview preview={entry.replyPreview} loadAttachmentPreview={loadAttachmentPreview} />}
        {entry.design !== undefined && (() => {
          // ADR-360 step 2: the design the human had in view; it opens Design mode on that screen.
          const label = `${designs?.find(({ name: design }) => design === entry.design!.name)?.title ?? `Designs/${entry.design.name}`} › ${entry.design.screenId}${
            entry.design.element === undefined ? "" : ` › ${pointedElementLabel(entry.design.element)}`}`;
          return onOpenDesign === undefined ? <small className="factory-message__design">About {label}</small>
            : <button type="button" className="factory-message__design" title="Open it in Design mode"
              onClick={() => onOpenDesign(entry.design!.name, entry.design!.screenId)}>About {label}</button>;
        })()}
        {/* ADR-498: the running app's page and the element the human pointed at in the Preview. */}
        {entry.preview !== undefined && (
          <small className="factory-message__design">About the app › {entry.preview.path} › {pointedElementLabel(entry.preview.element)}</small>
        )}
        {entry.author.kind === "agent" && entry.taskUpdate !== undefined ? (
          <Suspense fallback={<ConversationMarkdown source={entry.taskUpdate.summary} />}>
            <TaskUpdateMessage key={entry.messageId} entry={entry} onOpenLink={onOpenLink}
              {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
              {...(onOpenSavedFile === undefined ? {} : { onOpenSavedFile })}
              onReply={onReplyToTask === undefined || agent === undefined || agent.id === manager?.id ? undefined : () => onReplyToTask({
                agentId: agent.id, workItemId: entry.taskUpdate!.workItemId, messageId: entry.messageId, title: entry.taskUpdate!.workItemTitle ?? "this Task",
                preview: { messageId: entry.messageId, senderName: name, committedAt: entry.committedAt, excerpt: entry.taskUpdate!.summary.replace(/\s+/gu, " ").slice(0, 240),
                  ...(entry.attachments?.find(({ detectedMediaType }) => detectedMediaType.startsWith("image/")) === undefined ? {} : {
                    attachment: entry.attachments!.find(({ detectedMediaType }) => detectedMediaType.startsWith("image/"))! }) } })} />
          </Suspense>
        ) : entry.mentions?.length ? (
          <div className="factory-message__mentioned-body">
            <AgentMentionText text={entry.body} mentions={entry.mentions} />
            <CopyTextButton text={entry.body} />
          </div>
        ) : (
          <ConversationMarkdown source={entry.body} onOpenLink={onOpenLink}
            {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
            {...(onOpenSavedFile === undefined ? {} : { onOpenSavedFile })}
            {...(onOpenDesign === undefined ? {} : { onOpenDesign })} />
        )}
        {entry.humanCommandReceipt && <div className="human-command-receipt" role={entry.humanCommandReceipt.status === "rejected" ? "alert" : "status"}>
          <p>{entry.humanCommandReceipt.status === "committed"
            ? entry.humanCommandReceipt.commandKind === "followup" ? "Follow-up sent · Agent informed"
              : entry.humanCommandReceipt.commandKind === "question" ? "Question sent · Agent informed" : "Direct command recorded · Agent informed"
            : entry.humanCommandReceipt.reasonCode === "PERSISTENT_BACKEND_CANCELLED"
              ? "The agent was stopped before a response was recorded. Your message is saved."
              : "The agent couldn’t process this message. Your message is saved."}</p>
          {entry.humanCommandReceipt.status === "rejected" && entry.humanCommandReceipt.reasonCode &&
            <details><summary>Technical details</summary><code>{entry.humanCommandReceipt.reasonCode}</code></details>}
        </div>}
        {(entry.attachments?.length ?? 0) > 0 && (
          <ul className="factory-message__attachments" aria-label="Attached files">
            {entry.attachments?.map((attachment) => (
              <ChatAttachmentPreview
                key={attachment.attachmentId}
                attachment={attachment}
                {...(loadAttachmentPreview === undefined
                  ? {}
                  : { loadPreview: loadAttachmentPreview })}
              />
            ))}
          </ul>
        )}
        {showDetails && (
          <>
            <button
              type="button"
              className="factory-message__promote"
              onClick={() => setPromoting((current) => !current)}
            >
              Promote
            </button>
            {promoting && (
              <div className="factory-message__promotion">
                <label>
                  Promote as
                  <select
                    value={promotionKind}
                    onChange={(event) =>
                      setPromotionKind(event.target.value as PromotionKind)
                    }
                  >
                    {PROMOTION_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  onClick={() => {
                    onPromote({
                      sourceEventId: entry.eventId,
                      sourceMessageId: entry.messageId,
                      kind: promotionKind,
                    });
                    setPromoting(false);
                  }}
                >
                  Submit promotion
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </article>
  );
}

/** Label streaming/interrupted summaries as uncommitted rather than presenting them as durable conversation. */
function WorkspaceProvisional({
  entry,
}: {
  readonly entry: ProvisionalActivity;
}) {
  return (
    <article
      className="factory-event factory-event--provisional"
      aria-label={`${entry.status} provisional activity`}
      aria-live="off"
    >
      <strong>
        {entry.status === "streaming"
          ? "Provisional - not committed"
          : "Interrupted - not committed"}
      </strong>
      <p>{entry.summary}</p>
    </article>
  );
}

/** Describe the recorded role, attempt and executor lineage without inferring current runtime ownership. */
function workspaceAttribution(message: MessageEntry): string {
  if (message.author.kind === "human") return message.author.displayName;
  const attribution = message.author.attribution;
  const base = `${attribution.logicalRole} | attempt ${attribution.attemptNumber} | ${attribution.executionLocation} ${attribution.executor}`;
  return attribution.continuation === undefined
    ? base
    : `${base} | continued from ${attribution.continuation.role} | attempt ${attribution.continuation.attemptNumber} | ${attribution.continuation.executor}`;
}
