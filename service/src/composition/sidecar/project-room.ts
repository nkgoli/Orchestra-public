/** Projects committed project/Task conversations and admitted public activity into separate chat, narrative and live-stream views. */
import { createHash } from "node:crypto";

import {
  AGENT_PUBLIC_ACTIVITY_EVENT_SCHEMA,
  isPublicMcpOperationDisplayName,
  publicMcpOperationIdentity,
  replayChannelEvents,
} from "../../application/index.js";
import {
  deriveWorkItemChannelId,
  latestJourneyMode,
  parseAgentToolFailure,
  creativeRequirements, linkedCreativeSubjects, sceneWorkHint,
  type ProjectJiraItem, type ReviewedAssetBinding,
  subagentProfileId,
  type AgentToolFailure,
  type ChannelMessage,
  type CommittedDomainEvent,
  type JsonObject,
  type WorkItemChannel,
} from "../../domain/index.js";
import type { ActiveAgentAttemptControl, AgentRecoveryObservation, ManagerProjectStatusAnswerContext } from "../../ports/index.js";

const PROJECT_ROOM_WORK_ITEM_ID = "project-room";
const MAX_AGENT_NARRATIVE_ENTRIES = 80;
/** Tool calls kept per profile stream. */
const MAX_AGENT_LIVE_STREAM_ENTRIES = 120;
/** ADR-297: what the agents wrote is bounded separately, so tool traffic cannot push it out. */
const MAX_AGENT_LIVE_STREAM_MESSAGES = 60;
const MAX_ASSISTANT_VISIBLE_CHARS = 24_000;

/** ADR-323: one of the Agent's questions that waits on the human, as the flyout on the message box asks it. */
export interface AgentQuestionProjection {
  readonly questionId: string;
  readonly messageId: string;
  readonly question: string;
  readonly choices?: readonly string[];
  readonly askedAt: string;
}

/** Open questions kept in the flyout; older unanswered ones stay in the conversation. */
const MAX_OPEN_AGENT_QUESTIONS = 10;

/**
 * The current Agent's questions that the human has not answered, oldest first. An answer is the
 * human's message replying to the question, from the flyout or the conversation's Reply; a
 * deleted question or answer counts as neither.
 */
export function projectOpenAgentQuestions(messages: readonly ChannelMessage[], managerId: string | undefined): AgentQuestionProjection[] {
  if (managerId === undefined) return [];
  const answered = new Set(messages.flatMap((message) => message.authorKind === "human" && message.tombstone === undefined &&
    message.replyToMessageId !== undefined ? [message.replyToMessageId] : []));
  return messages.filter((message) => message.authorKind === "agent" && message.authorId === managerId && message.tombstone === undefined &&
    message.managerReplyDraft === undefined && message.managerQuestion !== undefined && message.body !== undefined && !answered.has(message.messageId))
    .slice(-MAX_OPEN_AGENT_QUESTIONS)
    .map((message) => ({ questionId: message.managerQuestion!.questionId, messageId: message.messageId, question: message.body!,
      ...(message.managerQuestion!.choices === undefined ? {} : { choices: [...message.managerQuestion!.choices] }),
      askedAt: message.committedAt }));
}

/** P10AGENTWORK-01: what a subagent last told the Agent on a Task, while that is a blocker or question the Agent has not answered. */
export interface TaskOwnerReport {
  readonly kind: "blocked" | "question";
  readonly summary: string;
  readonly reportedAt: string;
  readonly authorId: string;
}

const TASK_REASON_LIMIT = 320;

/**
 * Each Task's latest subagent update from the project room, kept only while it is a blocker or question nobody has answered on
 * that Task since: the Agent, or the human through their own direction. A later update of any kind replaces it; the full text
 * stays in the Task thread.
 */
export function projectTaskOwnerReports(messages: readonly ChannelMessage[]): ReadonlyMap<string, TaskOwnerReport> {
  const latest = new Map<string, TaskOwnerReport | undefined>();
  for (const message of messages) {
    // Only the service admits answers to subagents, so an answer counts whoever directed it.
    for (const response of message.managerConsultantResponses ?? []) latest.set(response.workItemId, undefined);
    const update = message.consultantUpdate;
    if (update === undefined || message.tombstone !== undefined || message.authorKind !== "agent") continue;
    const summary = taskReasonLine(update.summary);
    latest.set(update.workItemId, (update.kind === "blocked" || update.kind === "question") && summary.length > 0
      ? { kind: update.kind, summary, reportedAt: message.committedAt, authorId: message.authorId } : undefined);
  }
  return new Map([...latest].flatMap(([workItemId, report]) => report === undefined ? [] : [[workItemId, report] as const]));
}

/** P10AGENTWORK-01: why a Task stopped, as one bounded line without an address to the Agent. */
export function taskReasonLine(text: string): string {
  const line = text.replace(/(^|\s)@(?:agent|manager)\b/giu, "$1").replace(/\s+/gu, " ").trim();
  return line.length <= TASK_REASON_LIMIT ? line : `${line.slice(0, TASK_REASON_LIMIT - 1).trimEnd()}…`;
}

/** Give a typed process note stable identity across channel replays. */
function agentWorkNarrativeId(channelId: string, messageId: string): string {
  return `agent-work:${createHash("sha256")
    .update(channelId)
    .update("\0")
    .update(messageId)
    .digest("hex")}`;
}

/** Namespace a committed channel message separately from narrative and runtime-stream entries. */
function agentLiveStreamId(channelId: string, messageId: string): string {
  return `agent-stream:${createHash("sha256")
    .update(channelId)
    .update("\0")
    .update(messageId)
    .digest("hex")}`;
}

export interface AgentWorkNarrativeEntry {
  readonly narrativeId: string;
  readonly committedAt: string;
  readonly body: string;
  readonly source: "projectChat" | "taskChat";
  readonly workItemId?: string;
}

export interface AgentWorkNarrativeSlice {
  readonly entries: readonly AgentWorkNarrativeEntry[];
  readonly truncated: boolean;
}

export interface AgentLiveStreamEntry {
  readonly streamId: string;
  readonly committedAt: string;
  readonly kind:
    | "modelOutput"
    | "workNote"
    | "assistantVisible"
    | "publicCommentary"
    | "runtimeStatus"
    | "toolActivity";
  readonly body: string;
  readonly source: "projectChat" | "taskChat" | "runtime";
  readonly workItemId?: string;
  /** ADR-297: exact author, the Agent, a profile or a subagent spawned from it. */
  readonly agentId?: string;
  readonly provisional?: boolean;
  readonly truncated?: boolean;
  readonly status?: "working" | "succeeded" | "failed";
  readonly toolCategory?:
    | "read"
    | "edit"
    | "execute"
    | "search"
    | "fetch"
    | "other";
  /** Allow-listed operation family; never a raw command or provider title. */
  readonly toolDisplayName?: string;
  readonly toolName?: string;
  readonly mcpServerName?: string;
  readonly durationMs?: number;
  /** Why a failed tool call failed, when its runtime could tell: codes and an argument's name, never values or output. */
  readonly toolFailure?: AgentToolFailure;
  /** Optional presentation grouping; flat entries remain intact for older clients. */
  readonly toolGroupId?: string;
  readonly toolGroup?: {
    readonly summary: string;
    readonly toolCount: number;
    readonly failedCount: number;
    readonly runningCount: number;
  };
}

export interface AgentLiveStreamSlice {
  readonly entries: readonly AgentLiveStreamEntry[];
  readonly truncated: boolean;
}

/** A public step bound to the current Task execution, independent of retained profile history. */
export interface CurrentTaskActivity {
  readonly agentId: string;
  readonly agentAttemptId: string;
  readonly label: string;
  readonly occurredAt: string;
}

/** Admit the latest observed step for the exact running Task, without promoting an older unfinished tool over newer progress. */
export function projectCurrentTaskActivities(
  events: readonly CommittedDomainEvent[],
  projectId: string,
  controls: readonly ActiveAgentAttemptControl[],
): ReadonlyMap<string, CurrentTaskActivity> {
  const controlsByTask = new Map(controls.flatMap(control => control.state === "running" &&
    control.phase !== "recovering" && control.workItemId !== undefined
    ? [[control.workItemId, control] as const] : []));
  if (controlsByTask.size === 0) return new Map();
  const active = new Map([...controlsByTask.values()].map(control =>
    [JSON.stringify([control.agentId, control.agentAttemptId, control.workItemId]), control]));
  const currentEvents = events.filter(event => {
    if (event.schema !== AGENT_PUBLIC_ACTIVITY_EVENT_SCHEMA || event.projectFeed?.projectId !== projectId) return false;
    const payload = event.payload;
    return active.has(JSON.stringify([payload["agentId"], payload["attemptId"], payload["workItemId"]]));
  });
  const activity = currentEvents.flatMap(event => {
    const payload = runtimeActivityPayload(event.payload);
    return payload === undefined || payload.inputId === undefined ? [] : [payload];
  });
  const inputIdentity = (entry: RuntimeActivityPayload): string =>
    [entry.agentId, entry.workItemId, entry.sessionId, entry.inputId].join("\0");
  const settledInputs = new Set<string>();
  const selectedInputs = new Map<string, string>();
  const tools = new Map<string, RuntimeActivityPayload>();
  const seen = new Set<string>();
  const result = new Map<string, CurrentTaskActivity>();
  // Feed order is authoritative. Completion is a new observation, even though history keeps the tool card's original start time.
  for (const entry of activity) {
    const inputKey = inputIdentity(entry);
    const eventKey = `${inputKey}\0${entry.runtimeEventId}`;
    if (seen.has(eventKey)) continue;
    seen.add(eventKey);
    if (entry.kind === "turnCompleted" || entry.kind === "turnFailed") {
      settledInputs.add(inputKey);
      // Compaction and other input terminals do not end a different input's current step.
      if (selectedInputs.get(entry.workItemId) === inputKey) {
        result.delete(entry.workItemId);
        selectedInputs.delete(entry.workItemId);
      }
      continue;
    }
    // A late observation from an ended input cannot revive its old step in a later turn of the same Task attempt.
    if (settledInputs.has(inputKey)) continue;
    let label: string | undefined;
    if (entry.kind === "toolStarted" || entry.kind === "toolCompleted") {
      if (entry.toolCallId === undefined) continue;
      const toolKey = `${inputKey}\0${entry.toolCallId}`;
      if (entry.kind === "toolStarted") {
        if (tools.has(toolKey)) continue;
        tools.set(toolKey, entry);
        label = toolActivityLabel(entry.toolCategory ?? "other", "working", entry.toolDisplayName, entry);
      } else {
        const started = tools.get(toolKey);
        if (started === undefined) continue;
        tools.delete(toolKey);
        label = toolActivityLabel(started.toolCategory ?? "other", entry.outcome ?? "failed",
          started.toolDisplayName, started);
      }
    } else if (entry.kind === "publicCommentary") {
      label = entry.body;
    } else if (entry.kind === "connectionStatus") {
      label = entry.connectionStatus === "retrying"
        ? "Provider connection interrupted; reconnecting. No final response has been received."
        : "Provider response stream resumed.";
    }
    // Visible replies clear the subtitle instead of falling back to an obsolete tool or commentary.
    result.delete(entry.workItemId);
    selectedInputs.set(entry.workItemId, inputKey);
    if (label === undefined || label.trim().length === 0) continue;
    const control = controlsByTask.get(entry.workItemId)!;
    result.set(entry.workItemId, { agentId: control.agentId, agentAttemptId: control.agentAttemptId,
      label: label.trim().slice(0, 1_200), occurredAt: entry.observedAt });
  }
  return result;
}

export interface TeamActivityEntry {
  readonly activityId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly label: string;
  readonly kind: "tool" | "task" | "recovery";
  readonly status: "working" | "succeeded" | "failed";
  readonly occurredAt: string;
}

export interface TeamActivityProjection {
  readonly projectId: string;
  readonly entries: readonly TeamActivityEntry[];
  readonly truncated: boolean;
}

/** Read-only coordinates only; historical Task instructions/evidence are not retained here. */
export interface WorkItemActivityObservation {
  readonly eventId: string;
  readonly projectId: string;
  readonly workItemId: string;
  readonly agentId: string;
  readonly action: "create" | "close";
  readonly occurredAt: string;
}

export interface ProjectSubmissionMessageCoordinate {
  readonly submissionId?: string;
  readonly artifactRefs?: readonly string[];
  readonly workItemId: string;
  readonly messageId: string;
  readonly committedAt: string;
  readonly summary: string;
}

const MAX_MANAGER_STATUS_ANSWERS = 16;

/** Join exact review pins to the original authorized Task title. Neither agent prose nor
 * feedback defines a requirement. A deleted, failed or quarantined source supplies no hints. */
export function projectCreativeSubjects(pins: readonly ReviewedAssetBinding[],
  library: Parameters<typeof linkedCreativeSubjects>[1], tasks: readonly ProjectJiraItem[]) {
  const titles = new Map(tasks.filter(item => item.state === "CLOSED" && item.latestResolution?.code === "COMPLETED" &&
    !item.reconciliationRequired && !item.evidence.some(entry => entry.quarantined)).map(item => [item.id, item.title]));
  return linkedCreativeSubjects(pins, library, titles);
}

/** Both Agent sessions use the same saved human preference, including after its message leaves the chat window. */
export function projectManagerRoomContext(events: readonly CommittedDomainEvent[], tenantId: string, projectId: string, includeCreative = false) {
  const channels = latestProjectChannels(events, projectId);
  const roomId = projectRoomChannelId(tenantId, projectId);
  const messages = channels.find(channel => channel.channelId === roomId)?.messages ?? [];
  const journeyMode = latestJourneyMode(messages);
  // Initial turns, retries and wake-ups all read this room, even with memory off.
  // Keep discovery independent of project type. Mentions never grant tool access.
  let hint: ReturnType<typeof sceneWorkHint>;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.authorKind !== "human" || message.tombstone !== undefined || !message.body) continue;
    hint = sceneWorkHint(message.body) ?? hint;
    if (hint === "Blender") break;
  }
  // Rebuild from the authoritative room so edits, tombstones and later corrections take effect.
  // The lightweight status view never needs subject words from the brief.
  const directions = includeCreative ? creativeRequirements(messages.flatMap(message =>
    message.authorKind === "human" && message.tombstone === undefined && message.body ? [message.body] : [])) : [];
  return { statusAnswers: projectManagerStatusAnswers(channels, projectId),
    ...(directions.length ? { creativeRequirements: directions } : {}),
    ...(journeyMode === undefined ? {} : { journeyMode }),
    ...(hint && { sceneBrief: true as const }),
    ...(hint === "Blender" && { assetToolMention: "Blender" as const }) };
}

/** PM-107: exact prior status/forecast sources for Project Lead replacement continuity. */
function projectManagerStatusAnswers(
  channels: readonly WorkItemChannel[],
  projectId: string,
): readonly ManagerProjectStatusAnswerContext[] {
  const answers = channels.flatMap((channel) =>
    channel.messages.flatMap((message) => {
      const answer = message.managerStatusAnswer;
      if (
        answer === undefined ||
        message.authorKind !== "agent" ||
        message.tombstone !== undefined ||
        message.managerReplyDraft !== undefined ||
        answer.statusView.projectId !== projectId
      ) {
        return [];
      }
      return [{
        messageId: message.messageId,
        committedAt: message.committedAt,
        contextReceiptId: answer.contextReceiptId,
        contextReceiptHash: answer.contextReceiptHash,
        statusView: structuredClone(answer.statusView),
        observedClaims: structuredClone(answer.observedClaims),
        ...(answer.forecast === undefined
          ? {}
          : { forecast: structuredClone(answer.forecast) }),
      }];
    })
  );
  return answers
    .sort((left, right) =>
      left.committedAt.localeCompare(right.committedAt) ||
      left.messageId.localeCompare(right.messageId, "en")
    )
    .slice(-MAX_MANAGER_STATUS_ANSWERS);
}

/** Derive the project room through the same tenant/project/work-item channel identity contract as Task channels. */
export function projectRoomChannelId(
  tenantId: string,
  projectId: string,
): string {
  return deriveWorkItemChannelId(
    { tenantId, projectId, workItemId: PROJECT_ROOM_WORK_ITEM_ID },
    (preimage) => createHash("sha256").update(preimage).digest("hex"),
  );
}

/** Project committed message attribution and typed updates, suppressing body, mentions and attachments when tombstoned. */
function channelMessageEntry(
  message: WorkItemChannel["messages"][number],
  channelId: string,
  subjectId: string,
  presentAgent: (
    agentId: string,
  ) => { readonly displayName: string; readonly logicalRole: string },
): JsonObject {
  const human = message.authorKind === "human";
  const agent = presentAgent(message.authorId);
  const taskUpdate = projectTaskUpdate(message);
  return {
    kind: "message",
    eventId: `channel-message:${message.messageId}`,
    channelId,
    committedAt: message.committedAt,
    reconcilesProvisionalIds: [],
    messageId: message.messageId,
    ...(message.tombstone !== undefined || message.mentions === undefined ? {} : { mentions: message.mentions.map((mention) => ({ ...mention })) }),
    ...(message.humanCommand !== undefined ? { addressedAgentIds: [...message.humanCommand.agentIds] } :
      !message.managerConsultantResponses?.length ? {} : { addressedAgentIds: message.managerConsultantResponses.map(({ agentId }) => agentId) }),
    author: human
      ? {
          kind: "human",
          displayName: message.authorId === subjectId ? "You" : "Project member",
        }
      : {
          kind: "agent",
          displayName: agent.displayName,
          attribution: {
            logicalAgentId: message.authorId,
            logicalRole: agent.logicalRole,
            attemptNumber: 1,
            executor: "Orchestra Development",
            executionLocation: "local",
            ...(message.agentAttribution === undefined
              ? {}
              : message.agentAttribution),
          },
        },
    body:
      message.tombstone === undefined
        ? message.body ?? "Message content is unavailable."
        : "Message removed by policy.",
    ...(taskUpdate === undefined ? {} : { taskUpdate }),
    ...(message.tombstone !== undefined || message.attachments === undefined
      ? {}
      : {
          attachments: message.attachments.map((attachment) => ({
            attachmentId: attachment.attachmentId,
            versionId: attachment.versionId,
            safeName: attachment.safeName,
            detectedMediaType: attachment.detectedMediaType,
            byteLength: attachment.byteLength,
            contentDigest: attachment.contentDigest,
          })),
        }),
  };
}

/** Build non-room chat threads from replayed channels, excluding process notes and optionally retaining a tail with an earlier-history cursor. */
export function projectTeamConversations(
  events: readonly CommittedDomainEvent[],
  options: {
    readonly projectId: string;
    readonly projectRoomChannelId: string;
    readonly subjectId: string;
    readonly presentAgent: (
      agentId: string,
    ) => { readonly displayName: string; readonly logicalRole: string };
    readonly messageLimit?: number;
    /** Closed Task threads keep their links and whether a public history page exists. */
    readonly closedTaskIds?: ReadonlySet<string>;
  },
  channels = latestProjectChannels(events, options.projectId),
): readonly JsonObject[] {
  const visibleMessage = (message: ChannelMessage) => message.publicProcessNote === undefined && message.managerReplyDraft === undefined;
  return channels
    .filter(({ channelId }) => channelId !== options.projectRoomChannelId)
    .sort(
      (left, right) =>
        (left.messages[0]?.committedAt ?? left.channelId).localeCompare(
          right.messages[0]?.committedAt ?? right.channelId,
        ) || left.channelId.localeCompare(right.channelId),
    )
    .map((channel) => {
      const header = {
        conversationId: channel.channelId,
        workItemId: channel.workItemId,
        workItemRoute: projectWorkItemRoute(options.projectId, channel.workItemId),
        threadRoute: projectChannelRoute(options.projectId, channel.channelId),
        participantIds: channel.members,
      };
      if (options.closedTaskIds?.has(channel.workItemId)) {
        return { ...header, messages: [], history: { hasEarlier: channel.messages.some(visibleMessage) } };
      }
      const visible = channel.messages.filter(visibleMessage);
      const start = options.messageLimit === undefined
        ? 0
        : Math.max(0, visible.length - options.messageLimit);
      const messages = visible.slice(start);
      return {
        ...header,
        messages: messages.map((message) =>
          channelMessageEntry(
            message,
            channel.channelId,
            options.subjectId,
            options.presentAgent,
          )),
        ...(options.messageLimit === undefined
          ? {}
          : {
              history: {
                hasEarlier: start > 0,
                ...(start > 0 && messages[0] !== undefined
                  ? { before: messages[0].messageId }
                  : {}),
              },
            }),
      };
    });
}

/** Encode project and Task coordinates independently in a work-item route. */
function projectWorkItemRoute(projectId: string, workItemId: string): string {
  return `/project/${encodeURIComponent(projectId)}/item/${encodeURIComponent(workItemId)}`;
}

/** Encode project and channel coordinates independently in a thread route. */
function projectChannelRoute(projectId: string, channelId: string): string {
  return `/project/${encodeURIComponent(projectId)}/channel/${encodeURIComponent(channelId)}`;
}

/** UI-120/122/131: presentation comes only from committed typed Task metadata. */
export function projectTaskUpdate(message: ChannelMessage, workItemTitle?: string, humanDirected = false): JsonObject | undefined {
  const update = message.consultantUpdate;
  if (message.authorKind !== "agent" || message.tombstone !== undefined || message.managerReplyDraft !== undefined || update === undefined) return undefined;
  return {
    kind: update.kind,
    workItemId: update.workItemId,
    summary: update.summary,
    ...(update.repositoryDelivery === undefined ? {} : { repositoryDelivery: update.repositoryDelivery }),
    ...(humanDirected ? { audience: "human" } : {}),
    ...(workItemTitle === undefined ? {} : { workItemTitle }),
  };
}

/** UI-120/UI-159: exact typed chat coordinates for consultant submissions. */
export function projectSubmissionMessageCoordinates(
  events: readonly CommittedDomainEvent[],
  projectId: string,
  channels = latestProjectChannels(events, projectId),
): readonly ProjectSubmissionMessageCoordinate[] {
  return channels
    .flatMap((channel) =>
      channel.messages.flatMap((message) => {
        const update = message.consultantUpdate;
        if (
          update?.kind !== "submission" || message.authorKind !== "agent" || message.tombstone !== undefined || message.managerReplyDraft !== undefined ||
          (channel.workItemId !== PROJECT_ROOM_WORK_ITEM_ID && update.workItemId !== channel.workItemId)
        ) {
          return [];
        }
        return [{
          workItemId: update.workItemId,
          ...(update.submissionId === undefined ? {} : { submissionId: update.submissionId }),
          ...(update.artifactRefs === undefined ? {} : { artifactRefs: update.artifactRefs }),
          messageId: message.messageId,
          committedAt: message.committedAt,
          summary: update.summary,
        }];
      }),
    )
    .sort(
      (left, right) =>
        left.committedAt.localeCompare(right.committedAt) ||
        left.messageId.localeCompare(right.messageId),
    );
}

/**
 * UI-151/152/153/159/162: bounded public process notes authored by each agent.
 *
 * Only explicit typed `publicProcessNote` metadata is a process note. Consultant
 * progress and Manager intent can carry it; conversation, questions, blockers,
 * proposals, submissions, and final replies remain in chat, so the two panes
 * never become mirrors. Provider deltas, hidden chain-of-thought, prompts, and
 * tool/terminal streams are not inputs.
 */
export function projectAgentWorkNarratives(
  events: readonly CommittedDomainEvent[],
  options: {
    readonly projectId: string;
    readonly projectRoomChannelId: string;
    readonly projectRoomMessages: readonly ChannelMessage[];
    readonly resolveAgentId: (authorId: string) => string | undefined;
  },
  channels = latestProjectChannels(events, options.projectId),
): ReadonlyMap<string, AgentWorkNarrativeSlice> {
  const grouped = new Map<string, AgentWorkNarrativeEntry[]>();

  const add = (
    message: ChannelMessage,
    channelId: string,
    source: AgentWorkNarrativeEntry["source"],
    workItemId?: string,
  ): void => {
    if (
      message.authorKind !== "agent" ||
      message.tombstone !== undefined ||
      message.managerReplyDraft !== undefined ||
      message.body === undefined ||
      message.body.trim().length === 0 ||
      message.publicProcessNote === undefined
    ) {
      return;
    }
    const authorId = options.resolveAgentId(message.authorId);
    if (authorId === undefined) return;
    const agentId = subagentProfileId(authorId);
    const entries = grouped.get(agentId) ?? [];
    entries.push({
      narrativeId: agentWorkNarrativeId(channelId, message.messageId),
      committedAt: message.committedAt,
      body: message.publicProcessNote.summary,
      source,
      ...(workItemId === undefined ? {} : { workItemId }),
    });
    grouped.set(agentId, entries);
  };

  for (const message of options.projectRoomMessages) {
    add(message, options.projectRoomChannelId, "projectChat");
  }
  for (const channel of channels) {
    if (channel.channelId === options.projectRoomChannelId) continue;
    for (const message of channel.messages) {
      add(message, channel.channelId, "taskChat", channel.workItemId);
    }
  }

  return new Map(
    [...grouped.entries()].map(([agentId, entries]) => {
      const ordered = entries.sort(
        (left, right) =>
          left.committedAt.localeCompare(right.committedAt) ||
          left.narrativeId.localeCompare(right.narrativeId),
      );
      return [
        agentId,
        {
          entries: ordered.slice(-MAX_AGENT_NARRATIVE_ENTRIES),
          truncated: ordered.length > MAX_AGENT_NARRATIVE_ENTRIES,
        },
      ];
    }),
  );
}

/**
 * ADR-091/UI-151/152/153/159: one bounded selected-agent observability stream.
 *
 * Ordinary committed agent messages are already validated user-visible output. Typed
 * process notes remain distinct work-note entries. ADR-097 additionally admits only the
 * explicitly classified assistant-visible delta stream. Human messages, tombstones,
 * prompts, structured-protocol deltas, hidden thought, and raw tool/terminal material are
 * not inputs.
 */
export function projectAgentLiveStreams(
  events: readonly CommittedDomainEvent[],
  options: {
    readonly projectId: string;
    readonly projectRoomChannelId: string;
    readonly projectRoomMessages: readonly ChannelMessage[];
    readonly resolveAgentId: (authorId: string) => string | undefined;
    /** Chat reads only runtime progress of the Manager's current turn or assigned Task. */
    readonly currentManager?: { readonly id: string; readonly since?: string; readonly workItemIds: ReadonlySet<string> };
  },
  channels = latestProjectChannels(events, options.projectId),
  runtime = projectRuntimeStreams(events, options.projectId, options.projectRoomMessages),
): ReadonlyMap<string, AgentLiveStreamSlice> {
  const grouped = new Map<string, AgentLiveStreamEntry[]>();

  const add = (
    message: ChannelMessage,
    channelId: string,
    source: AgentLiveStreamEntry["source"],
    workItemId?: string,
  ): void => {
    if (
      message.authorKind !== "agent" ||
      message.tombstone !== undefined ||
      message.managerReplyDraft !== undefined ||
      message.body === undefined ||
      message.body.trim().length === 0
    ) {
      return;
    }
    const authorId = options.resolveAgentId(message.authorId);
    if (authorId === undefined) return;
    const agentId = subagentProfileId(authorId);
    const entries = grouped.get(agentId) ?? [];
    entries.push({
      streamId: agentLiveStreamId(channelId, message.messageId),
      committedAt: message.committedAt,
      kind: message.publicProcessNote === undefined ? "modelOutput" : "workNote",
      body: message.publicProcessNote?.summary ?? message.body,
      source,
      ...(workItemId === undefined ? {} : { workItemId }),
      agentId: authorId,
    });
    grouped.set(agentId, entries);
  };

  const currentManager = options.currentManager;
  if (currentManager === undefined) {
    for (const message of options.projectRoomMessages) add(message, options.projectRoomChannelId, "projectChat");
    for (const channel of channels) {
      if (channel.channelId === options.projectRoomChannelId) continue;
      for (const message of channel.messages) add(message, channel.channelId, "taskChat", channel.workItemId);
    }
  }
  for (const [agentId, entries] of runtime.entries) {
    if (currentManager !== undefined && agentId !== currentManager.id) continue;
    // The selected view belongs to a profile, across its Task subagents. Fold
    // exact runtime identities first, then combine before ordering and bounding:
    // rekeying already-bounded slices would overwrite each preceding Task.
    const profileId = subagentProfileId(agentId);
    const current = grouped.get(profileId) ?? [];
    current.push(...(currentManager === undefined ? entries : entries.filter(entry => currentManager.since !== undefined
      ? entry.committedAt >= currentManager.since
      : entry.workItemId !== undefined && currentManager.workItemIds.has(entry.workItemId))));
    grouped.set(profileId, current);
  }

  return new Map(
    [...grouped.entries()].map(([agentId, entries]) => {
      const ordered = entries.sort(
        (left, right) =>
          left.committedAt.localeCompare(right.committedAt) ||
          left.streamId.localeCompare(right.streamId),
      );
      // ADR-297: keep earlier messages when later tool calls fill the window.
      // Messages and tool calls each keep their own recent tail.
      const messages = ordered.filter(entry => entry.kind !== "toolActivity");
      const tools = ordered.filter(entry => entry.kind === "toolActivity");
      const retained = new Set([
        ...messages.slice(-MAX_AGENT_LIVE_STREAM_MESSAGES),
        ...tools.slice(-MAX_AGENT_LIVE_STREAM_ENTRIES),
      ]);
      return [
        agentId,
        {
          entries: groupConsecutiveToolActivity(
            ordered.filter(entry => retained.has(entry)),
            runtime.toolTurnKeys,
          ),
          truncated: messages.length > MAX_AGENT_LIVE_STREAM_MESSAGES ||
            tools.length > MAX_AGENT_LIVE_STREAM_ENTRIES,
        },
      ];
    }),
  );
}

interface RuntimeActivitySelection {
  /** Team activity displays tool lifecycles for these exact agent identities. */
  readonly team: ReadonlyMap<string, string>;
  /** Chat also renders this agent's ongoing response or Task progress. */
  readonly currentManagerId?: string;
}

/** Build the common runtime history once. Hidden response drafts are excluded before either presentation reads it. */
export function projectRuntimeStreams(events: readonly CommittedDomainEvent[], projectId: string, roomMessages: readonly ChannelMessage[],
  selection?: RuntimeActivitySelection) {
  const hiddenReplies = new Map<string, Set<string>>();
  for (const message of roomMessages) {
    if (message.authorKind !== "agent" || message.managerReplyDraft === undefined) continue;
    if (selection !== undefined && message.authorId !== selection.currentManagerId) continue;
    const hidden = hiddenReplies.get(message.authorId) ?? new Set<string>();
    hidden.add(message.messageId);
    hiddenReplies.set(message.authorId, hidden);
  }
  const toolTurnKeys = new Map<string, string>();
  return { entries: runtimeActivityEntries(events, projectId, toolTurnKeys, hiddenReplies, selection), toolTurnKeys };
}

/** ADR-162/UI-120/121/131: observed activity only; original histories remain intact. */
export function projectTeamActivity(
  events: readonly CommittedDomainEvent[],
  options: {
    readonly projectId: string;
    readonly agents: ReadonlyMap<string, string>;
    /** Only canonical same-project Jira Tasks, never inferred from an ID or title. */
    readonly taskTitles: ReadonlyMap<string, string>;
    readonly workItemActivity?: readonly WorkItemActivityObservation[];
    readonly recovery?: readonly AgentRecoveryObservation[];
    readonly sourceTruncated?: boolean;
  },
  runtime = projectRuntimeStreams(events, options.projectId, []),
): TeamActivityProjection {
  const entries = new Map<string, TeamActivityEntry>();
  const recovery = options.recovery ?? [];
  for (const [index, observation] of recovery.entries()) {
    const agentName = options.agents.get(observation.agentId);
    if (agentName === undefined) continue;
    const next = recovery.slice(index + 1).find(value => value.workItemId === observation.workItemId);
    const labels: Record<AgentRecoveryObservation["step"], string> = {
      checking: "Recovering · checking previous execution",
      reconnecting: "Recovering · reconnecting to the current Task",
      stopping: "Recovering · confirming previous execution has stopped",
      copying: "Recovering · preserving the Task workspace",
      restoring: "Recovering · restoring Task context",
      resuming: "Recovering · resuming the current Task",
      reconnected: "Recovered the current Task",
      blocked: "Recovery needs attention",
    };
    const activityId = `recovery:${createHash("sha256").update(JSON.stringify(observation)).digest("hex")}`;
    entries.set(activityId, { activityId, agentId: observation.agentId, agentName,
      label: labels[observation.step], kind: "recovery", occurredAt: observation.observedAt,
      status: observation.step === "blocked" || next?.step === "blocked" ? "failed"
        : observation.step === "reconnected" || next !== undefined ? "succeeded" : "working" });
  }
  for (const [agentId, stream] of runtime.entries) {
    const agentName = options.agents.get(agentId);
    if (agentName === undefined) continue;
    for (const entry of stream) {
      if (entry.kind !== "toolActivity" || entry.status === undefined) continue;
      entries.set(entry.streamId, {
        activityId: entry.streamId,
        agentId,
        agentName,
        label: teamToolActivityLabel(entry),
        kind: "tool",
        status: entry.status,
        occurredAt: entry.committedAt,
      });
    }
  }
  const workItemActivity = options.workItemActivity ?? events.flatMap((event) => {
    const observation = workItemActivityObservation(event);
    return observation === undefined ? [] : [observation];
  });
  for (const observation of workItemActivity) {
    if (observation.projectId !== options.projectId || !options.taskTitles.has(observation.workItemId)) continue;
    const agentName = options.agents.get(observation.agentId);
    if (agentName === undefined) continue;
    const verb = observation.action === "create" ? "Created" : "Closed";
    const title = options.taskTitles.get(observation.workItemId);
    const activityId = runtimeStreamId("task", observation.eventId);
    entries.set(activityId, {
      activityId,
      agentId: observation.agentId,
      agentName,
      label: title === undefined || title.length === 0 ? `${verb} a Task`
        : `${verb} Task · ${title}`.slice(0, 1_200),
      kind: "task",
      status: "succeeded",
      occurredAt: observation.occurredAt,
    });
  }
  const ordered = [...entries.values()].sort((left, right) =>
    left.occurredAt.localeCompare(right.occurredAt) || left.activityId.localeCompare(right.activityId));
  return { projectId: options.projectId, entries: ordered.slice(-32),
    truncated: options.sourceTruncated === true || ordered.length > 32 };
}

/** Extract only committed creation/closure facts before the ordinary latest-state fold. */
export function workItemActivityObservation(event: CommittedDomainEvent): WorkItemActivityObservation | undefined {
  if (event.aggregate.type !== "workItem" ||
    event.schema !== "orchestra.work-item.transitioned.v1" ||
    event.payload["type"] !== "orchestra.work-item.transitioned.v1" ||
    event.projectFeed === undefined || event.actor.kind !== "agent") return undefined;
  const action = event.payload["action"];
  const closing = action === "close" || action === "project_lead_close" || action === "project_lead_settle_cancelled";
  const candidate = event.payload["state"];
  if ((action !== "create" && !closing) || typeof candidate !== "object" ||
    candidate === null || Array.isArray(candidate)) return undefined;
  const state = candidate as JsonObject;
  if (state["projectId"] !== event.projectFeed.projectId || state["id"] !== event.aggregate.id ||
    (action === "create" && (event.payload["previousVersion"] !== 0 || state["lifecycle"] !== "BACKLOG")) ||
    (closing && state["lifecycle"] !== "CLOSED")) return undefined;
  return { eventId: event.id, projectId: event.projectFeed.projectId, workItemId: event.aggregate.id,
    agentId: event.actor.id, action: closing ? "close" : "create", occurredAt: event.occurredAt };
}

/** Copy polish for exact admitted operations only; detailed Live output remains unchanged. */
function teamToolActivityLabel(entry: AgentLiveStreamEntry): string {
  const labels = entry.toolDisplayName === "Orchestra · Search project memory" ||
    entry.toolDisplayName === "Orchestra · Fetch project memory"
    ? ["Checking project memory", "Checked project memory", "Project memory check failed"]
    : entry.toolDisplayName === "Playwright · Navigate browser"
      ? ["Opening a browser page", "Opened a browser page", "Browser navigation failed"]
      : undefined;
  return labels?.[entry.status === "working" ? 0 : entry.status === "succeeded" ? 1 : 2] ?? entry.body;
}

/** UI-121: grouping is projected after ordering and bounding; no observation is removed. */
function groupConsecutiveToolActivity(
  entries: readonly AgentLiveStreamEntry[],
  turnKeys: ReadonlyMap<string, string>,
): readonly AgentLiveStreamEntry[] {
  const result = [...entries];
  for (let index = 0; index < entries.length;) {
    const first = entries[index]!;
    const turnKey = turnKeys.get(first.streamId);
    if (first.kind !== "toolActivity" || turnKey === undefined) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < entries.length) {
      const next = entries[end]!;
      if (next.kind !== "toolActivity" || next.workItemId !== first.workItemId ||
        turnKeys.get(next.streamId) !== turnKey) break;
      end += 1;
    }
    if (end - index > 1) {
      const calls = entries.slice(index, end);
      const toolCount = calls.length;
      const failedCount = calls.filter(({ status }) => status === "failed").length;
      const runningCount = calls.filter(({ status }) => status === "working").length;
      const summary = [
        `${toolCount} tool calls`,
        ...(runningCount === 0 ? [] : [`${runningCount} running`]),
        ...(failedCount === 0 ? [] : [`${failedCount} failed`]),
      ].join(" · ");
      for (let member = index; member < end; member += 1) {
        result[member] = {
          ...entries[member]!,
          toolGroupId: first.streamId,
          ...(member === index ? { toolGroup: { summary, toolCount, failedCount, runningCount } } : {}),
        };
      }
    }
    index = end;
  }
  return result;
}

interface RuntimeActivityPayload {
  readonly agentId: string;
  readonly kind:
    | "assistantVisibleDelta"
    | "publicCommentary"
    | "toolStarted"
    | "toolCompleted"
    | "connectionStatus"
    | "turnCompleted"
    | "turnFailed";
  readonly runtimeEventId: string;
  readonly runtimeSequence: number;
  readonly sessionId: string;
  readonly observedAt: string;
  readonly workItemId: string;
  readonly inputId?: string;
  readonly messageId?: string;
  readonly body?: string;
  readonly toolCallId?: string;
  readonly toolCategory?: AgentLiveStreamEntry["toolCategory"];
  readonly toolDisplayName?: string;
  readonly toolName?: string;
  readonly mcpServerName?: string;
  readonly outcome?: "succeeded" | "failed";
  readonly failure?: AgentToolFailure;
  readonly connectionStatus?: "retrying" | "restored";
}

/** Fold admitted public runtime events into visible text, connection notices and per-tool lifecycles; turn terminals settle provisional presentation status. */
function runtimeActivityEntries(
  events: readonly CommittedDomainEvent[],
  projectId: string,
  toolTurnKeys: Map<string, string>,
  hiddenReplyMessageIds: ReadonlyMap<string, ReadonlySet<string>>,
  selection?: RuntimeActivitySelection,
): ReadonlyMap<string, readonly AgentLiveStreamEntry[]> {
  const activity = events
    .filter(
      (event) =>
        event.schema === AGENT_PUBLIC_ACTIVITY_EVENT_SCHEMA &&
        event.projectFeed?.projectId === projectId,
    )
    .flatMap((event) => {
      // Team activity reads tool lifecycles and their turn terminals. Only profile history and
      // the current Manager progress line need transcript chunks, commentary and connection notes.
      if (selection !== undefined && event.payload["agentId"] !== selection.currentManagerId) {
        const id = event.payload["agentId"], kind = event.payload["kind"];
        if (typeof id !== "string" || !selection.team.has(id) ||
          (kind !== "toolStarted" && kind !== "toolCompleted" && kind !== "turnCompleted" && kind !== "turnFailed")) return [];
      }
      const payload = runtimeActivityPayload(event.payload);
      if (payload?.kind === "assistantVisibleDelta" && hiddenReplyMessageIds.has(payload.agentId)) {
        // Native events carry the original client-turn source as causation; older feeds may retain only request:<source>.
        const sourceId = event.causationId ?? (payload.inputId?.startsWith("request:") ? payload.inputId.slice(8) : payload.inputId);
        if (sourceId !== undefined && hiddenReplyMessageIds.get(payload.agentId)?.has(
          createHash("sha256").update(`channel-message:manager-turn:${sourceId}:reply`).digest("hex"),
        )) return [];
      }
      return payload === undefined ? [] : [payload];
    });
  const terminals = new Map<
    string,
    { readonly status: "succeeded" | "failed"; readonly observedAt: string }
  >();
  for (const entry of activity) {
    if (entry.inputId === undefined) continue;
    if (entry.kind === "turnCompleted") {
      terminals.set(runtimeInputKey(entry), {
        status: "succeeded",
        observedAt: entry.observedAt,
      });
    } else if (entry.kind === "turnFailed") {
      terminals.set(runtimeInputKey(entry), {
        status: "failed",
        observedAt: entry.observedAt,
      });
    }
  }
  const grouped = new Map<string, AgentLiveStreamEntry[]>();
  const tools = new Map<string, { readonly entry: AgentLiveStreamEntry; readonly index: number }>();
  const startedTools = new Set<string>();
  const toolEvents = new Set<string>();
  const visibleMessages = new Map<
    string,
    {
      readonly agentId: string;
      readonly streamId: string;
      readonly committedAt: string;
      readonly workItemId: string;
      readonly status: "working" | "succeeded" | "failed";
      readonly chunks: { readonly sequence: number; readonly body: string }[];
    }
  >();
  for (const entry of activity) {
    if (entry.inputId === undefined) continue;
    const terminal = terminals.get(runtimeInputKey(entry));
    if (
      entry.kind === "assistantVisibleDelta" &&
      entry.body !== undefined &&
      entry.messageId !== undefined
    ) {
      const key = [
        entry.agentId,
        entry.sessionId,
        entry.inputId,
        entry.messageId,
      ].join("\0");
      const current = visibleMessages.get(key) ?? {
        agentId: entry.agentId,
        streamId: runtimeStreamId("visible", key),
        committedAt: entry.observedAt,
        workItemId: entry.workItemId,
        status: terminal?.status ?? "working",
        chunks: [],
      };
      current.chunks.push({
        sequence: entry.runtimeSequence,
        body: entry.body,
      });
      visibleMessages.set(key, current);
      continue;
    }
    if (
      entry.kind === "publicCommentary" &&
      entry.body !== undefined &&
      entry.messageId !== undefined
    ) {
      const items = grouped.get(entry.agentId) ?? [];
      items.push({
        streamId: runtimeStreamId("commentary", entry.runtimeEventId),
        committedAt: entry.observedAt,
        kind: "publicCommentary",
        body: entry.body,
        source: "runtime",
        workItemId: entry.workItemId,
        agentId: entry.agentId,
        provisional: true,
        status: terminal?.status ?? "working",
      });
      grouped.set(entry.agentId, items);
      continue;
    }
    if (entry.kind === "connectionStatus" && entry.connectionStatus !== undefined) {
      const items = grouped.get(entry.agentId) ?? [];
      items.push({
        streamId: runtimeStreamId("connection", entry.runtimeEventId),
        committedAt: entry.observedAt,
        kind: "runtimeStatus",
        body: entry.connectionStatus === "retrying"
          ? "Provider connection interrupted; reconnecting. No final response has been received."
          : "Provider response stream resumed.",
        source: "runtime",
        workItemId: entry.workItemId,
        agentId: entry.agentId,
        provisional: true,
        status: terminal?.status ?? "working",
      });
      grouped.set(entry.agentId, items);
      continue;
    }
    if (entry.toolCallId === undefined) continue;
    const toolKey = [entry.agentId, entry.sessionId, entry.inputId, entry.toolCallId]
      .join("\0");
    const toolEventKey = [toolKey, entry.runtimeEventId].join("\0");
    if (toolEvents.has(toolEventKey)) continue;
    toolEvents.add(toolEventKey);
    if (entry.kind === "toolStarted") {
      // ACP may reuse a tool-call ID after completion. Preserve each lifecycle,
      // while repeated starts inside an active lifecycle and event replays stay
      // idempotent. Keep the existing identity for the first observed lifecycle.
      if (tools.has(toolKey)) continue;
      const streamKey = startedTools.has(toolKey) ? toolEventKey : toolKey;
      startedTools.add(toolKey);
      const category = entry.toolCategory ?? "other";
      const status = terminal?.status ?? "working";
      const item: AgentLiveStreamEntry = {
        streamId: runtimeStreamId("tool", streamKey),
        committedAt: entry.observedAt,
        kind: "toolActivity",
        body: toolActivityLabel(category, status, entry.toolDisplayName, entry),
        source: "runtime",
        workItemId: entry.workItemId,
        agentId: entry.agentId,
        provisional: true,
        status,
        toolCategory: category,
        ...(entry.toolDisplayName === undefined
            ? {}
            : { toolDisplayName: entry.toolDisplayName }),
        ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
        ...(entry.mcpServerName === undefined ? {} : { mcpServerName: entry.mcpServerName }),
        ...(terminal === undefined
          ? {}
          : {
              durationMs: elapsedMilliseconds(
                entry.observedAt,
                terminal.observedAt,
              ),
            }),
      };
      // Human turns are intentionally absent from this stream; retain their exact
      // runtime boundary privately so adjacent calls from different turns never merge.
      toolTurnKeys.set(item.streamId, [entry.agentId, entry.sessionId, entry.inputId].join("\0"));
      const items = grouped.get(entry.agentId) ?? [];
      tools.set(toolKey, { entry: item, index: items.length });
      items.push(item);
      grouped.set(entry.agentId, items);
    } else if (entry.kind === "toolCompleted") {
      const started = tools.get(toolKey);
      if (started === undefined) continue;
      const prior = started.entry;
      const completed: AgentLiveStreamEntry = {
        ...prior,
        body: toolActivityLabel(
          prior.toolCategory ?? "other",
          entry.outcome ?? "failed",
          prior.toolDisplayName,
          prior,
        ),
        status: entry.outcome ?? "failed",
        durationMs: elapsedMilliseconds(prior.committedAt, entry.observedAt),
        ...(entry.outcome === "failed" && entry.failure !== undefined ? { toolFailure: { ...entry.failure } } : {}),
      };
      tools.delete(toolKey);
      grouped.get(entry.agentId)![started.index] = completed;
    }
  }
  for (const message of visibleMessages.values()) {
    const completeBody = message.chunks
      .sort((left, right) => left.sequence - right.sequence)
      .map(({ body }) => body)
      .join("");
    const truncated = completeBody.length > MAX_ASSISTANT_VISIBLE_CHARS;
    const items = grouped.get(message.agentId) ?? [];
    items.push({
      streamId: message.streamId,
      committedAt: message.committedAt,
      kind: "assistantVisible",
      body: truncated
        ? completeBody.slice(-MAX_ASSISTANT_VISIBLE_CHARS)
        : completeBody,
      source: "runtime",
      workItemId: message.workItemId,
      agentId: message.agentId,
      provisional: true,
      status: message.status,
      ...(truncated ? { truncated: true } : {}),
    });
    grouped.set(message.agentId, items);
  }
  return grouped;
}

/** Validate the bounded public-activity fields used here; event admission remains responsible for the complete runtime contract. */
function runtimeActivityPayload(value: object): RuntimeActivityPayload | undefined {
  const payload = value as Record<string, unknown>;
  const kind = payload.kind;
  if (
    ![
      "publicCommentary",
      "assistantVisibleDelta",
      "toolStarted",
      "toolCompleted",
      "connectionStatus",
      "turnCompleted",
      "turnFailed",
    ].includes(String(kind))
  ) return undefined;
  const required = [
    "agentId",
    "runtimeEventId",
    "sessionId",
    "observedAt",
    "workItemId",
  ] as const;
  if (required.some((name) => !isBoundedText(payload[name], 4_000))) {
    return undefined;
  }
  if (
    !Number.isSafeInteger(payload.runtimeSequence) ||
    Number(payload.runtimeSequence) < 1
  ) return undefined;
  if (payload.inputId !== undefined && !isBoundedText(payload.inputId, 512)) {
    return undefined;
  }
  if (payload.body !== undefined && !isBoundedText(payload.body, 16_000)) {
    return undefined;
  }
  if (
    payload.toolDisplayName !== undefined &&
    (!isBoundedText(payload.toolDisplayName, 96) ||
      /[\r\n\0]/u.test(payload.toolDisplayName))
  ) return undefined;
  const toolCategory = payload.toolCategory;
  for (const key of ["toolName", "mcpServerName"] as const) {
    if (payload[key] !== undefined &&
      (typeof payload[key] !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u.test(payload[key]))) return undefined;
  }
  if (
    toolCategory !== undefined &&
    !["read", "edit", "execute", "search", "fetch", "other"].includes(
      String(toolCategory),
    )
  ) return undefined;
  const outcome = payload.outcome;
  if (outcome !== undefined && !["succeeded", "failed"].includes(String(outcome))) {
    return undefined;
  }
  if (
    kind === "connectionStatus" &&
    (typeof payload.connectionStatus !== "string" || typeof payload.reasonCode !== "string" ||
      !["retrying", "restored"].includes(payload.connectionStatus) ||
      !["PROVIDER_STREAM_DISCONNECTED", "PROVIDER_CONNECTION_FAILED", "PROVIDER_RETRYING"].includes(payload.reasonCode))
  ) return undefined;
  // A failure the projection cannot admit is dropped, never the call's completion.
  if (payload.failure !== undefined) {
    const { failure, ...rest } = payload;
    const admitted = outcome === "failed" ? parseAgentToolFailure(failure) : undefined;
    return { ...rest, ...(admitted === undefined ? {} : { failure: admitted }) } as unknown as RuntimeActivityPayload;
  }
  return payload as unknown as RuntimeActivityPayload;
}

/** Bound displayed duration to one day, returning zero for invalid or reversed timestamps. */
function elapsedMilliseconds(start: string, completed: string): number {
  const elapsed = Date.parse(completed) - Date.parse(start);
  return Number.isFinite(elapsed)
    ? Math.max(0, Math.min(elapsed, 86_400_000))
    : 0;
}

/** Group terminal state by runtime session and input identity. */
function runtimeInputKey(entry: RuntimeActivityPayload): string {
  return `${entry.sessionId}\0${entry.inputId ?? ""}`;
}

/** Hash a source identity into a stable, kind-specific public runtime entry ID. */
function runtimeStreamId(kind: string, source: string): string {
  return `agent-runtime:${kind}:${createHash("sha256")
    .update(source)
    .digest("hex")}`;
}

/**
 * P10AGENTWORK-01 (owner photo, "Need to improve this situation"): Orchestra's own tools, the subagents' and the Agent's, read as
 * plain sentences wherever a step is shown, never as `orchestra.notify_blocked`. Each entry is [working, succeeded, failed].
 */
const ORCHESTRA_TOOL_LABELS = new Map<string, readonly [string, string, string]>([
  ["notify_blocked", ["Reporting a blocker to the Agent", "Reported a blocker to the Agent", "Blocker report failed"]],
  ["notify_question", ["Asking the Agent a question", "Asked the Agent a question", "Question to the Agent failed"]],
  ["notify_completion", ["Handing in the result", "Handed in the result", "Handing in the result failed"]],
  ["publish_progress", ["Sharing progress", "Shared progress", "Progress update failed"]],
  ["checkpoint_working_set", ["Saving work in progress", "Saved work in progress", "Saving work in progress failed"]],
  ["get_current_task_context", ["Reading the Task", "Read the Task", "Reading the Task failed"]],
  ["get_related_work", ["Checking related Tasks", "Checked related Tasks", "Checking related Tasks failed"]],
  ["corpus_search", ["Searching project sources", "Searched project sources", "Source search failed"]],
  ["corpus_fetch", ["Reading a project source", "Read a project source", "Source read failed"]],
  ["corpus_verify_repository_reference", ["Checking a code reference", "Checked a code reference", "Code reference check failed"]],
  ["memory_search", ["Checking project memory", "Checked project memory", "Project memory check failed"]],
  ["memory_fetch", ["Checking project memory", "Checked project memory", "Project memory check failed"]],
  ["memory_write", ["Saving a note to project memory", "Saved a note to project memory", "Saving to project memory failed"]],
  ["report_read", ["Reading a report", "Read a report", "Report read failed"]],
  ["artifact_list", ["Looking through project artifacts", "Looked through project artifacts", "Artifact list failed"]],
  ["artifact_read", ["Reading a project artifact", "Read a project artifact", "Artifact read failed"]],
  ["design_list", ["Looking through designs", "Looked through designs", "Design list failed"]],
  ["design_read", ["Reading a design", "Read a design", "Design read failed"]],
  ["design_screenshot", ["Looking at a design screen", "Looked at a design screen", "Design screen failed"]],
  ["design_target", ["Opening a design in the browser", "Opened a design in the browser", "Opening a design failed"]],
  ["design_write", ["Saving a design", "Saved a design", "Design save failed"]],
  ["design_screen_write", ["Saving a design screen", "Saved a design screen", "Design screen save failed"]],
  ["design_screen_edit", ["Editing a design screen", "Edited a design screen", "Design screen edit failed"]],
  ["design_remove", ["Removing a design", "Removed a design", "Design removal failed"]],
  ["design_themes", ["Looking through design themes", "Looked through design themes", "Design theme list failed"]],
  ["design_theme_write", ["Choosing a design's look", "Chose a design's look", "Design look save failed"]],
  ["review_assets", ["Checking asset reviews", "Checked asset reviews", "Asset review lookup failed"]],
  ["design_templates", ["Looking through design templates", "Looked through design templates", "Design template list failed"]],
  ["design_from_template", ["Starting a design from a template", "Started a design from a template", "Design template start failed"]],
  ["diagram_list", ["Looking through diagrams", "Looked through diagrams", "Diagram list failed"]],
  ["diagram_read", ["Reading a diagram", "Read a diagram", "Diagram read failed"]],
  ["diagram_write", ["Drawing a diagram", "Drew a diagram", "Diagram save failed"]],
  ["diagram_remove", ["Removing a diagram", "Removed a diagram", "Diagram removal failed"]],
  ["investigate_failure", ["Investigating a failure", "Investigated a failure", "Failure investigation failed"]],
  ["read_trace", ["Reading a trace", "Read a trace", "Trace read failed"]],
  ["record_research_step", ["Recording a research step", "Recorded a research step", "Recording a research step failed"]],
  ["refresh_git_upstream", ["Refreshing code from upstream", "Refreshed code from upstream", "Upstream refresh failed"]],
  ["generate_image", ["Generating an image", "Generated an image", "Image generation failed"]],
  ["deliberation_read", ["Reading the team discussion", "Read the team discussion", "Team discussion read failed"]],
  ["deliberation_contribute", ["Adding to the team discussion", "Added to the team discussion", "Team discussion post failed"]],
  ["collaboration_ask", ["Asking a teammate", "Asked a teammate", "Question to a teammate failed"]],
  ["collaboration_answer", ["Answering a teammate", "Answered a teammate", "Answer to a teammate failed"]],
  ["collaboration_inbox", ["Checking teammates' questions", "Checked teammates' questions", "Checking teammates' questions failed"]],
  ["collaboration_acknowledge", ["Acknowledging a teammate's answer", "Acknowledged a teammate's answer", "Acknowledgement failed"]],
  ["collaboration_escalate", ["Taking a question to the Agent", "Took a question to the Agent", "Taking a question to the Agent failed"]],
  ["get_project_context", ["Checking project status", "Checked project status", "Project status check failed"]],
  ["read_project_context", ["Reading project records", "Read project records", "Reading project records failed"]],
  ["list_work", ["Checking Tasks", "Checked Tasks", "Checking Tasks failed"]],
  ["get_work", ["Checking a Task", "Checked a Task", "Checking a Task failed"]],
  ["plan_read", ["Reading the plan", "Read the plan", "Reading the plan failed"]],
  ["get_playbook", ["Reading a playbook", "Read a playbook", "Reading a playbook failed"]],
  ["delegate_work", ["Handing out Tasks", "Handed out Tasks", "Handing out Tasks failed"]],
  ["respond_to_agent", ["Answering a subagent", "Answered a subagent", "Answer to a subagent failed"]],
  ["retry_work", ["Retrying a Task", "Retried a Task", "Retrying a Task failed"]],
  ["accept_work", ["Accepting work", "Accepted work", "Accepting work failed"]],
  ["request_changes", ["Asking for changes", "Asked for changes", "Asking for changes failed"]],
  ["stop_work", ["Stopping a Task", "Stopped a Task", "Stopping a Task failed"]],
  ["plan_edit", ["Editing the plan", "Edited the plan", "Plan edit failed"]],
  ["plan_propose", ["Proposing a plan change", "Proposed a plan change", "Plan proposal failed"]],
  ["submit_stage", ["Submitting a phase", "Submitted a phase", "Phase submission failed"]],
  ["ask_human", ["Asking you a question", "Asked you a question", "Question to you failed"]],
]);
const ORCHESTRA_TOOL_FALLBACK = ["Using an Orchestra tool", "Used an Orchestra tool", "Orchestra tool failed"] as const;

/** Orchestra's reserved MCP server: a validated identity, or the admitted public name that stands for one. */
function orchestraToolName(displayName?: string, identity?: Pick<AgentLiveStreamEntry, "toolName" | "mcpServerName">): string | undefined {
  if (identity?.toolName !== undefined) return identity.mcpServerName === "orchestra" ? identity.toolName : undefined;
  const admitted = publicMcpOperationIdentity(displayName);
  return admitted?.startsWith("orchestra.") === true ? admitted.slice("orchestra.".length) : undefined;
}

/** Prefer Orchestra's plain sentences, then validated tool/server identifiers, then admitted operation names, then fixed category labels; never expose raw tool arguments. */
function toolActivityLabel(
  category: NonNullable<AgentLiveStreamEntry["toolCategory"]>,
  status: "working" | "succeeded" | "failed",
  displayName?: string,
  identity?: Pick<AgentLiveStreamEntry, "toolName" | "mcpServerName">,
): string {
  const orchestraTool = orchestraToolName(displayName, identity);
  if (orchestraTool !== undefined) {
    const labels = ORCHESTRA_TOOL_LABELS.get(orchestraTool) ?? ORCHESTRA_TOOL_FALLBACK;
    return labels[status === "working" ? 0 : status === "succeeded" ? 1 : 2];
  }
  if (identity?.toolName !== undefined) {
    const name = identity.mcpServerName === undefined ? identity.toolName : `${identity.mcpServerName}.${identity.toolName}`;
    return status === "working" ? `Using ${name}` : status === "succeeded" ? `Used ${name}` : `${name} failed`;
  }
  // UI-121/123: fixed service-admitted names only; never interpolate a provider title.
  if (isPublicMcpOperationDisplayName(displayName)) {
    return status === "working" ? `Using ${displayName}`
      : status === "succeeded" ? `Used ${displayName}` : `${displayName} failed`;
  }
  const namedLabels: Readonly<Record<string, readonly [string, string, string]>> = {
    Browser: ["Using the browser", "Used the browser", "Browser tool failed"],
    "Memory MCP": ["Using Memory MCP", "Used Memory MCP", "Memory MCP tool failed"],
    "Code Inspection": ["Using Code Inspection", "Used Code Inspection", "Code Inspection tool failed"],
    "Code Analysis": ["Using Code Analysis", "Used Code Analysis", "Code Analysis tool failed"],
    "MCP tool": ["Using an MCP tool", "Used an MCP tool", "MCP tool failed"],
  };
  const labels = {
    read: ["Reading project files", "Read project files", "File read failed"],
    edit: ["Editing project files", "Edited project files", "File edit failed"],
    execute: ["Running commands", "Ran commands", "Command failed"],
    search: ["Searching the project", "Searched the project", "Search failed"],
    fetch: ["Checking references", "Checked references", "Reference check failed"],
    other: ["Using an agent tool", "Used an agent tool", "Agent tool failed"],
  } as const;
  const names = displayName !== undefined && Object.hasOwn(namedLabels, displayName)
    ? namedLabels[displayName]!
    : labels[category];
  return names[status === "working" ? 0 : status === "succeeded" ? 1 : 2];
}

/** Accept nonempty strings within the projection’s character limit. */
function isBoundedText(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}

/** Join Git metadata only for the exact messages shown in authorized Task threads. */
export function projectGitChangeMessages(events: readonly CommittedDomainEvent[], projectId: string,
  conversations: readonly JsonObject[], channels?: readonly WorkItemChannel[]): readonly ChannelMessage[] {
  const visible = new Map(conversations.flatMap(conversation => {
    const entries = conversation["messages"] as readonly JsonObject[];
    return entries.length === 0 ? [] : [[conversation["conversationId"] as string,
      new Set(entries.flatMap(entry => entry["kind"] === "message" ? [entry["messageId"]] : []))] as const];
  }));
  if (visible.size === 0) return [];
  return (channels?.filter(channel => visible.has(channel.channelId)) ??
    latestProjectChannels(events.filter(event => visible.has(event.aggregate.id)), projectId))
    .flatMap(channel => channel.messages.filter(message =>
      message.publicProcessNote === undefined && message.managerReplyDraft === undefined && visible.get(channel.channelId)?.has(message.messageId)));
}

/** Replay each supplied channel history and reject the projection if any replay fails or belongs to another project. */
export function latestProjectChannels(
  events: readonly CommittedDomainEvent[],
  projectId: string,
): readonly WorkItemChannel[] {
  const histories = new Map<string, CommittedDomainEvent[]>();
  for (const event of events) {
    if (event.aggregate.type !== "work_item_channel") continue;
    const history = histories.get(event.aggregate.id) ?? [];
    history.push(event);
    histories.set(event.aggregate.id, history);
  }
  try {
    return [...histories.values()].map((history) => {
      const channel = replayChannelEvents(history).channel;
      if (channel.projectId !== projectId) {
        throw new Error("SIDECAR_TEAM_CONVERSATION_INVALID");
      }
      return channel;
    });
  } catch {
    throw new Error("SIDECAR_TEAM_CONVERSATION_INVALID");
  }
}
