/** Work-item chat state preserves admission-time authorship, delivery membership and typed routing separately from message prose. */
import { canonicalize } from "./action-hash.js";
import { PROJECT_RUNTIME_KINDS, isProjectAgentModelId, type ProjectRuntimeKind } from "./project-registry.js";
import { parseAgentMentions, parseHumanChatCommand, type AgentMention, type HumanChatCommand } from "./human-project-command.js";
import { subagentProfileId } from "./subagent.js";
import { parseAgentInputIntent } from "./agent-input.js";
import { parseProjectDesignFocus, type ProjectDesignFocus } from "./project-design.js";
import { parseProjectPreviewFocus, type ProjectPreviewFocus } from "./pointed-element.js";
import type {
  ForecastScenario,
  ObservedStatusClaim,
  ProjectStatusView,
} from "./project-lead.js";

/** Immutable input attachment coordinates admitted for one message; references carry no filesystem access grant. */
export interface ChannelAttachmentReference {
  readonly attachmentId: string;
  readonly versionId: string;
  readonly safeName: string;
  readonly detectedMediaType: string;
  readonly byteLength: number;
  readonly contentDigest: string;
}

/**
 * Typed Task fact carried by a consultant's Project Chat message. The prose is
 * presentation; this metadata is the durable source for Project Lead attention
 * and manager context (ADR-078 §5).
 */
export interface ChannelConsultantUpdate {
  /** Observed submission mode; never inferred from the report's prose. */
  readonly repositoryDelivery?: "committed" | "uncommitted";
  /** Service-minted exact Jira submission coordinate; absent on legacy messages. */
  readonly submissionId?: string;
  readonly workItemId: string;
  readonly kind:
    | "progress"
    | "blocked"
    | "question"
    | "proposal"
    | "submission";
  readonly summary: string;
  readonly artifactRefs?: readonly string[];
  readonly checkRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly risks?: readonly string[];
  /** Question-only hint retained for the Project Lead; never a peer address. */
  readonly suggestedRespondent?: string;
}

/**
 * Typed delivery envelope carried by a Project Lead's committed Project Chat
 * message. The message body is presentation and response content; this metadata
 * is the durable addressing and Jira-binding source (ADR-078 §5/7).
 */
export interface ChannelManagerConsultantResponse {
  readonly clientRef: string;
  readonly agentId: string;
  readonly workItemId: string;
  readonly expectedVersion: number;
}

/** Immutable runtime identity captured when an agent message is admitted. */
export interface ChannelAgentAttribution {
  readonly runtimeKind: ProjectRuntimeKind;
  readonly configuredModel: string;
}

/** Deliberately public, bounded process account authored by the agent. */
export interface ChannelPublicProcessNote {
  readonly kind: "consultantProgress" | "managerIntent";
  readonly summary: string;
}

/** Completed Agent reply retained for reconciliation with the latest human conversation before publication. */
export interface ManagerReplyReconciliation {
  readonly rootSourceMessageId: string;
  readonly resultMessageId: string;
  readonly afterHumanMessageId?: string;
  /** Latest visible human or Manager reply; concurrent answers can supersede a draft without another human message. */
  readonly afterConversationMessageId?: string;
}

/** Typed PM-107 source retained beside the service-rendered Project Lead message. */
export interface ChannelManagerStatusAnswer {
  readonly contextReceiptId: string;
  readonly contextReceiptHash: string;
  readonly statusView: ProjectStatusView;
  readonly observedClaims: readonly ObservedStatusClaim[];
  readonly forecast?: ForecastScenario;
}

/**
 * ADR-323: a question the Agent asks the human, who answers it in the flyout on the message box.
 * The message body is the question. The answer is the human's own message replying to it, so it
 * wakes the Agent like any message from the human.
 */
export interface ChannelManagerQuestion {
  /** `question:` and 32 hex digits, derived from the Agent's tool request. */
  readonly questionId: string;
  /** Two to six short answers to pick from; absent for a written answer. */
  readonly choices?: readonly string[];
}

/** A public process note's summary, such as the Agent's work note in Activity. */
export const MAX_PUBLIC_PROCESS_NOTE_CHARS = 4_096;
export const MAX_MANAGER_QUESTION_CHARS = 1_000;
export const MAX_MANAGER_QUESTION_CHOICE_CHARS = 60;

/** Project types with a dedicated creation and review path. */
const PROJECT_JOURNEY_KINDS = ["game", "app", "website", "video", "model", "research"] as const;
export type ProjectJourneyKind = (typeof PROJECT_JOURNEY_KINDS)[number];

/** Only accept the typed UI selection, independent of message wording. */
export function isProjectJourneyKind(value: unknown): value is ProjectJourneyKind {
  return PROJECT_JOURNEY_KINDS.some(kind => kind === value);
}

/** Committed message projection with optional typed human, consultant or Manager metadata and deletion state. */
export interface ChannelMessage {
  /** A human's project workflow choice. Never authorizes a tool or approves a review. */
  readonly journeyMode?: "oneShot" | "guided";
  readonly journeyKind?: ProjectJourneyKind;
  readonly agentInput?: import("./agent-input.js").AgentInputIntent;
  /** Exact original message selected by the human's Reply action; presentation only. */
  readonly replyToMessageId?: string;
  /** Internal durable link to an authenticated human project decision. */
  readonly humanDecisionRef?: string;
  readonly mentions?: readonly AgentMention[];
  /** Admitted only for the authenticated project human; passive Manager context. */
  readonly humanCommand?: HumanChatCommand;
  /** ADR-360 step 2: the design the human had in view in Design mode when they wrote. */
  readonly design?: ProjectDesignFocus;
  /** ADR-498: the running app's page the human had in view in the Preview, and the element they pointed at in it. */
  readonly preview?: ProjectPreviewFocus;
  readonly messageId: string;
  readonly authorId: string;
  /**
   * Immutable provenance captured at admission. Consumers never infer whether a source
   * was human from an ID prefix, display name, or current roster state.
   */
  readonly authorKind: "human" | "agent";
  readonly committedAt: string;
  readonly aclGeneration: number;
  readonly deliveredMemberIds: readonly string[];
  readonly contentHash: string;
  /**
   * Authorized current-state rendering of the message. The immutable event retains the
   * committed generation for audit; a tombstone removes this field from subsequent
   * current snapshots so ordinary reads can no longer disclose the original text.
   */
  readonly body?: string;
  /** Immutable, service-admitted project inputs bound to this exact message. */
  readonly attachments?: readonly ChannelAttachmentReference[];
  /** Present only for service-admitted consultant Task updates. */
  readonly consultantUpdate?: ChannelConsultantUpdate;
  /** Present only for service-admitted Project Lead responses to consultants. */
  readonly managerConsultantResponses?: readonly ChannelManagerConsultantResponse[];
  /** Internal completed reply checkpoint; its typed Task responses retain their original custody. */
  readonly managerReplyDraft?: ManagerReplyReconciliation;
  /** Present only when a typed agent action deliberately publishes a process note. */
  readonly publicProcessNote?: ChannelPublicProcessNote;
  /** Present only for a server-rendered, receipt-bound Project Lead status answer. */
  readonly managerStatusAnswer?: ChannelManagerStatusAnswer;
  /** Present only when the Agent asks the human a question with ask_human (ADR-323). */
  readonly managerQuestion?: ChannelManagerQuestion;
  /** Present only when the service can prove the exact runtime used by this agent turn. */
  readonly agentAttribution?: ChannelAgentAttribution;
  readonly tombstone?: {
    readonly actorId: string;
    readonly reason: string;
    readonly deletedAt: string;
  };
}

/** Versioned work-item conversation, current membership and retained per-message delivery history. */
export interface WorkItemChannel {
  readonly channelId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly workItemId: string;
  readonly version: number;
  readonly aclGeneration: number;
  readonly members: readonly string[];
  readonly messages: readonly ChannelMessage[];
  readonly legalHold: boolean;
}

/** Signals invalid message metadata or an unauthorized/noncontiguous channel operation. */
export class ChannelInvariantError extends Error {

  /** Preserves a distinct channel error name for application-level conflict handling. */
  constructor(message: string) {
    super(message);
    this.name = "ChannelInvariantError";
  }
}

/** Derives a stable channel ID from tenant, project and work-item coordinates using a domain-separated canonical preimage. */
export function deriveWorkItemChannelId(
  input: { readonly tenantId: string; readonly projectId: string; readonly workItemId: string },
  digest: (preimage: string) => string,
): string {
  requireText(input.tenantId);
  requireText(input.projectId);
  requireText(input.workItemId);
  return digest(
    canonicalize([
      "orchestra-work-item-channel-v1",
      input.tenantId,
      input.projectId,
      input.workItemId,
    ]),
  );
}

/** Validates the first author and typed metadata, then records initial membership as that message's delivery set. */
/** ADR-273: a spawned subagent shares its profile's channel membership. */
export function isChannelMember(members: readonly string[], actorId: string): boolean {
  return members.includes(actorId) || members.includes(subagentProfileId(actorId));
}

export function createChannelWithFirstActivity(
  input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly workItemId: string;
    readonly initialMembers: readonly string[];
    readonly activity: Omit<ChannelMessage, "aclGeneration" | "deliveredMemberIds">;
  },
  digest: (preimage: string) => string,
): WorkItemChannel {
  const members = normalizedMembers(input.initialMembers);
  if (!isChannelMember(members, input.activity.authorId)) {
    throw new ChannelInvariantError("first activity author is not a member");
  }
  validateAgentAttribution(input.activity);
  validateHumanMessage(input.activity);
  validateConsultantUpdate(input.activity);
  validateManagerConsultantResponses(input.activity);
  validatePublicProcessNote(input.activity);
  validateManagerReplyDraft(input.activity);
  validateManagerStatusAnswer(input.activity);
  validateManagerQuestion(input.activity);
  return {
    channelId: deriveWorkItemChannelId(input, digest),
    tenantId: input.tenantId,
    projectId: input.projectId,
    workItemId: input.workItemId,
    version: 1,
    aclGeneration: 1,
    members,
    messages: [{
      ...input.activity,
      aclGeneration: 1,
      deliveredMemberIds: members,
    }],
    legalHold: false,
  };
}

/** Requires a current version and human authority, then advances ACL generation without rewriting past delivery facts. */
export function changeChannelMembership(
  channel: WorkItemChannel,
  input: {
    readonly expectedVersion: number;
    readonly actorIsHuman: boolean;
    readonly members: readonly string[];
  },
): WorkItemChannel {
  expectVersion(channel, input.expectedVersion);
  if (!input.actorIsHuman) {
    throw new ChannelInvariantError("channel membership requires human authority");
  }
  return {
    ...channel,
    version: channel.version + 1,
    aclGeneration: channel.aclGeneration + 1,
    members: normalizedMembers(input.members),
  };
}

/** Checks current membership, version and duplicate message ID before appending validated metadata with the current delivery set. */
export function postChannelMessage(
  channel: WorkItemChannel,
  input: {
    readonly expectedVersion: number;
    readonly message: Omit<ChannelMessage, "aclGeneration" | "deliveredMemberIds">;
  },
): WorkItemChannel {
  expectVersion(channel, input.expectedVersion);
  if (!isChannelMember(channel.members, input.message.authorId)) {
    throw new ChannelInvariantError("channel is not found");
  }
  if (channel.messages.some(({ messageId }) => messageId === input.message.messageId)) {
    throw new ChannelInvariantError("message already exists");
  }
  validateAgentAttribution(input.message);
  validateHumanMessage(input.message);
  validateConsultantUpdate(input.message);
  validateManagerConsultantResponses(input.message);
  validatePublicProcessNote(input.message);
  validateManagerReplyDraft(input.message);
  validateManagerStatusAnswer(input.message);
  validateManagerQuestion(input.message);
  return {
    ...channel,
    version: channel.version + 1,
    messages: [...channel.messages, {
      ...input.message,
      aclGeneration: channel.aclGeneration,
      deliveredMemberIds: [...channel.members],
    }],
  };
}

/** Refuses legal-hold deletion and removes body, human reply/command/design data, attachments and status-answer content from the current projection. */
export function tombstoneChannelMessage(
  channel: WorkItemChannel,
  input: {
    readonly expectedVersion: number;
    readonly messageId: string;
    readonly actorId: string;
    readonly reason: string;
    readonly deletedAt: string;
  },
): WorkItemChannel {
  expectVersion(channel, input.expectedVersion);
  if (channel.legalHold) throw new ChannelInvariantError("channel is under legal hold");
  requireText(input.reason);
  let found = false;
  const messages = channel.messages.map((message) => {
    if (message.messageId !== input.messageId) return message;
    found = true;
    const {
      body: _removedBody,
      mentions: _removedMentions,
      humanCommand: _removedHumanCommand,
      agentInput: _removedAgentInput,
      design: _removedDesign,
      preview: _removedPreview,
      journeyMode: _removedJourneyMode,
      journeyKind: _removedJourneyKind,
      humanDecisionRef: _removedHumanDecisionRef,
      replyToMessageId: _removedReplyToMessageId,
      attachments: _removedAttachments,
      managerStatusAnswer: _removedManagerStatusAnswer,
      managerQuestion: _removedManagerQuestion,
      ...retained
    } = message;
    return {
      ...retained,
      tombstone: {
        actorId: input.actorId,
        reason: input.reason,
        deletedAt: input.deletedAt,
      },
    };
  });
  if (!found) throw new ChannelInvariantError("channel is not found");
  return { ...channel, version: channel.version + 1, messages };
}

/** Returns the channel only to a current member; absence and lack of membership share the same result. */
export function readChannel(
  channel: WorkItemChannel | undefined,
  subjectId: string,
): WorkItemChannel | undefined {
  return (channel !== undefined && isChannelMember(channel.members, subjectId)) ? channel : undefined;
}

/** Recover the most recent saved preference even when the chat window only shows recent messages. */
export function latestJourneyMode(messages: readonly ChannelMessage[]): ChannelMessage["journeyMode"] {
  return messages.findLast((message) => message.authorKind === "human" && message.tombstone === undefined &&
    (message.journeyMode === "guided" || message.journeyMode === "oneShot"))?.journeyMode;
}

/** A mode switch leaves the previous project type intact, including outside the visible history. */
export function latestJourneyKind(messages: readonly ChannelMessage[]): ProjectJourneyKind | undefined {
  return messages.findLast(message => message.authorKind === "human" && message.tombstone === undefined &&
    (message.journeyMode === "guided" || message.journeyMode === "oneShot") && isProjectJourneyKind(message.journeyKind))?.journeyKind;
}

/** Requires human authorship for mentions, replies, direct commands and the design in view, and validates their typed shapes against the message body. */
function validateHumanMessage(message: Pick<ChannelMessage, "body" | "authorKind" | "mentions" | "humanCommand" | "replyToMessageId" | "agentInput" | "design" |
  "preview" | "journeyMode" | "journeyKind">): void {
  if (message.mentions === undefined && message.humanCommand === undefined && message.replyToMessageId === undefined && message.agentInput === undefined &&
    message.design === undefined && message.preview === undefined && message.journeyMode === undefined && message.journeyKind === undefined) return;
  if (message.authorKind !== "human") throw new ChannelInvariantError("human commands require human authority");
  try {
    if (message.journeyKind !== undefined && (message.journeyMode === undefined || !isProjectJourneyKind(message.journeyKind))) {
      throw new Error("invalid project type request");
    }
    if (message.journeyMode !== undefined && ((message.journeyMode !== "guided" && message.journeyMode !== "oneShot") ||
        message.humanCommand !== undefined || !message.body?.trim())) throw new Error("invalid project mode request");
    if (message.agentInput !== undefined) {
      parseAgentInputIntent(message.agentInput);
      if (message.humanCommand !== undefined) throw new Error("input control cannot carry a task command");
    }
    // ADR-360 step 2: the design in view is context for the Agent, never for a direct Task command.
    if (message.design !== undefined) {
      parseProjectDesignFocus(message.design);
      if (message.humanCommand !== undefined) throw new Error("a direct command carries no design");
    }
    // ADR-498: the Preview's pointed element is context for the Agent too, and a message names a design or a Preview page, not both.
    if (message.preview !== undefined) {
      parseProjectPreviewFocus(message.preview);
      if (message.humanCommand !== undefined || message.design !== undefined) throw new Error("a direct command carries no Preview page");
    }
    if (message.replyToMessageId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(message.replyToMessageId)) throw new Error("invalid reply reference");
    if (message.mentions !== undefined) parseAgentMentions(message.mentions, message.body ?? "");
    if (message.humanCommand !== undefined) parseHumanChatCommand(message.humanCommand);
  } catch { throw new ChannelInvariantError("human message metadata is invalid"); }
}

/** Reads the membership captured when the message was admitted, independently of current channel membership. */
export function wasMessageDelivered(
  channel: WorkItemChannel,
  messageId: string,
  subjectId: string,
): boolean {
  return channel.messages
    .find((message) => message.messageId === messageId)
    ?.deliveredMemberIds.includes(subjectId) ?? false;
}

/** Trims, deduplicates and sorts membership while rejecting an empty channel. */
function normalizedMembers(members: readonly string[]): readonly string[] {
  const normalized = [...new Set(members.map((member) => member.trim()))]
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right, "en"));
  if (normalized.length === 0) throw new ChannelInvariantError("channel requires members");
  return normalized;
}

/** Rejects stale mutations before channel state changes. */
function expectVersion(channel: WorkItemChannel, expected: number): void {
  if (expected !== channel.version) throw new ChannelInvariantError("version mismatch");
}

/** Requires nonblank typed metadata without interpreting it as a command. */
function requireText(value: string): void {
  if (!value.trim()) throw new ChannelInvariantError("value must be non-empty");
}

/** Allows runtime/model attribution only on agent-authored messages and checks supported selection syntax. */
function validateAgentAttribution(
  message: Pick<ChannelMessage, "authorKind" | "agentAttribution">,
): void {
  const attribution = message.agentAttribution;
  if (attribution === undefined) return;
  if (message.authorKind !== "agent") {
    throw new ChannelInvariantError("runtime attribution requires an agent author");
  }
  if (!PROJECT_RUNTIME_KINDS.includes(attribution.runtimeKind)) {
    throw new ChannelInvariantError("runtime attribution kind is invalid");
  }
  if (!isProjectAgentModelId(attribution.configuredModel)) {
    throw new ChannelInvariantError("runtime attribution model is invalid");
  }
}

/** Checks submission-only delivery metadata and question-only respondent hints; application services enforce the exact Task grant. */
function validateConsultantUpdate(
  message: Pick<ChannelMessage, "authorId" | "authorKind" | "consultantUpdate">,
): void {
  const update = message.consultantUpdate;
  if (update === undefined) return;
  if (update.repositoryDelivery !== undefined && (update.kind !== "submission" ||
      !["committed", "uncommitted"].includes(update.repositoryDelivery))) {
    throw new ChannelInvariantError("repository delivery is invalid");
  }
  if (update.submissionId !== undefined && (update.kind !== "submission" || !/^submission:[a-f0-9]{64}$/u.test(update.submissionId))) {
    throw new ChannelInvariantError("submission coordinate is invalid");
  }
  if (message.authorKind !== "agent") {
    throw new ChannelInvariantError("consultant update requires an agent author");
  }
  if (
    update.suggestedRespondent !== undefined &&
    (update.kind !== "question" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(
        update.suggestedRespondent,
      ) ||
      update.suggestedRespondent === message.authorId)
  ) {
    throw new ChannelInvariantError("suggested respondent is invalid");
  }
}

/** Requires decision-bearing authorship and unique response keys with exact agent, Task and expected-version coordinates. */
function validateManagerConsultantResponses(
  message: Pick<ChannelMessage, "authorKind" | "managerConsultantResponses" | "humanDecisionRef">,
): void {
  const responses = message.managerConsultantResponses;
  if (responses === undefined) return;
  if (message.authorKind !== "agent" && !(message.authorKind === "human" && message.humanDecisionRef !== undefined)) {
    throw new ChannelInvariantError("responses require a project decision author");
  }
  if (responses.length === 0) {
    throw new ChannelInvariantError("manager responses must not be empty");
  }
  const clientRefs = new Set<string>();
  for (const response of responses) {
    requireText(response.clientRef);
    requireText(response.agentId);
    requireText(response.workItemId);
    if (
      !Number.isSafeInteger(response.expectedVersion) ||
      response.expectedVersion < 1
    ) {
      throw new ChannelInvariantError("manager response version is invalid");
    }
    if (clientRefs.has(response.clientRef)) {
      throw new ChannelInvariantError("manager response client ref is duplicated");
    }
    clientRefs.add(response.clientRef);
  }
}

/** Bounds deliberate public progress and prevents Manager intent notes from carrying Task routing effects. */
function validatePublicProcessNote(
  message: Pick<
    ChannelMessage,
    | "authorKind"
    | "consultantUpdate"
    | "managerConsultantResponses"
    | "publicProcessNote"
  >,
): void {
  const note = message.publicProcessNote;
  if (note === undefined) return;
  if (message.authorKind !== "agent") {
    throw new ChannelInvariantError("public process note requires an agent author");
  }
  if (
    (note.kind !== "consultantProgress" && note.kind !== "managerIntent") ||
    note.summary.trim().length === 0 ||
    note.summary.length > MAX_PUBLIC_PROCESS_NOTE_CHARS ||
    note.summary.includes("\0")
  ) {
    throw new ChannelInvariantError("public process note summary is invalid");
  }
  if (
    note.kind === "consultantProgress" &&
    (message.consultantUpdate?.kind !== "progress" ||
      message.consultantUpdate.summary !== note.summary)
  ) {
    throw new ChannelInvariantError("consultant process note requires matching progress");
  }
  if (
    note.kind === "managerIntent" &&
    (message.consultantUpdate !== undefined ||
      message.managerConsultantResponses !== undefined)
  ) {
    throw new ChannelInvariantError("manager process note cannot carry task routing");
  }
}

/** Bound opaque source coordinates without accepting prose, controls, paths or additional authority. */
export function validateManagerReplyReconciliation(value: ManagerReplyReconciliation): void {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      Object.keys(value).some((key) => !["rootSourceMessageId", "resultMessageId", "afterHumanMessageId", "afterConversationMessageId"].includes(key)) ||
      ![value.rootSourceMessageId, value.resultMessageId, ...(value.afterHumanMessageId === undefined ? [] : [value.afterHumanMessageId]),
        ...(value.afterConversationMessageId === undefined ? [] : [value.afterConversationMessageId])]
        .every((coordinate) => typeof coordinate === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,511}$/u.test(coordinate))) {
    throw new ChannelInvariantError("manager reply reconciliation is invalid");
  }
}

/** A draft checkpoints completed Agent work separately from deliberate public notes and human commands. */
function validateManagerReplyDraft(
  message: Pick<ChannelMessage, "authorKind" | "managerReplyDraft" | "publicProcessNote" | "consultantUpdate" | "humanCommand">,
): void {
  if (message.managerReplyDraft === undefined) return;
  if (message.authorKind !== "agent") throw new ChannelInvariantError("manager reply draft requires an agent author");
  if (message.publicProcessNote !== undefined || message.consultantUpdate !== undefined || message.humanCommand !== undefined) {
    throw new ChannelInvariantError("manager reply draft cannot carry a public note, consultant update or human command");
  }
  validateManagerReplyReconciliation(message.managerReplyDraft);
}

/** An Agent question: an agent author, the question as its body, a well-formed id and two to six distinct short choices. */
function validateManagerQuestion(
  message: Pick<ChannelMessage, "authorKind" | "body" | "consultantUpdate" | "managerConsultantResponses" | "publicProcessNote"
    | "managerStatusAnswer" | "managerQuestion">,
): void {
  const question = message.managerQuestion;
  if (question === undefined) return;
  if (message.authorKind !== "agent") throw new ChannelInvariantError("manager question requires an agent author");
  if (message.consultantUpdate !== undefined || message.managerConsultantResponses !== undefined ||
      message.publicProcessNote !== undefined || message.managerStatusAnswer !== undefined) {
    throw new ChannelInvariantError("manager question cannot carry task routing");
  }
  const body = message.body ?? "";
  if (!/^question:[a-f0-9]{32}$/u.test(question.questionId) || body.trim().length === 0 ||
      body.length > MAX_MANAGER_QUESTION_CHARS || body.includes("\0")) {
    throw new ChannelInvariantError("manager question is invalid");
  }
  const choices = question.choices;
  if (choices !== undefined && (!Array.isArray(choices) || choices.length < 2 || choices.length > 6 ||
      choices.some((choice) => typeof choice !== "string" || choice.trim() !== choice || choice.length === 0 ||
        choice.length > MAX_MANAGER_QUESTION_CHOICE_CHARS || choice.includes("\0")) ||
      new Set(choices.map((choice) => choice.toLowerCase())).size !== choices.length)) {
    throw new ChannelInvariantError("manager question choices are invalid");
  }
}

/** Requires receipt-bound observed claims to match the supplied status snapshot exactly and checks any forecast against that same boundary. */
function validateManagerStatusAnswer(
  message: Pick<
    ChannelMessage,
    | "authorKind"
    | "consultantUpdate"
    | "managerConsultantResponses"
    | "publicProcessNote"
    | "managerStatusAnswer"
  >,
): void {
  const answer = message.managerStatusAnswer;
  if (answer === undefined) return;
  if (message.authorKind !== "agent") {
    throw new ChannelInvariantError("manager status answer requires an agent author");
  }
  if (
    message.consultantUpdate !== undefined ||
    message.managerConsultantResponses !== undefined ||
    message.publicProcessNote !== undefined
  ) {
    throw new ChannelInvariantError("manager status answer cannot carry task routing");
  }
  requireText(answer.contextReceiptId);
  requireText(answer.contextReceiptHash);
  requireText(answer.statusView.projectId);
  requireText(answer.statusView.asOf);
  if (
    answer.contextReceiptId.includes("\0") ||
    answer.contextReceiptHash.includes("\0") ||
    answer.statusView.claims.length > 128 ||
    answer.observedClaims.length > 128
  ) {
    throw new ChannelInvariantError("manager status answer boundary is invalid");
  }
  const claimKinds = new Set([
    "completion",
    "activeWork",
    "blocker",
    "risk",
    "budget",
    "nextDecision",
    "schedule",
  ]);
  const claims = new Map<string, string>();
  for (const claim of answer.statusView.claims) {
    for (const value of [claim.key, claim.valueRef, claim.evidenceRef, claim.asOf]) {
      requireText(value);
      if (value.includes("\0")) {
        throw new ChannelInvariantError("manager status claim is invalid");
      }
    }
    if (
      !claimKinds.has(claim.kind) ||
      claim.asOf !== answer.statusView.asOf ||
      claims.has(claim.key)
    ) {
      throw new ChannelInvariantError("manager status claim is invalid");
    }
    claims.set(claim.key, canonicalStatusClaim(claim));
  }
  const observedKeys = new Set<string>();
  for (const claim of answer.observedClaims) {
    if (
      observedKeys.has(claim.key) ||
      claims.get(claim.key) !== canonicalStatusClaim(claim)
    ) {
      throw new ChannelInvariantError("manager observed claim is not in the status view");
    }
    observedKeys.add(claim.key);
  }
  const forecast = answer.forecast;
  if (answer.observedClaims.length === 0 && forecast === undefined) {
    throw new ChannelInvariantError("manager status answer must not be empty");
  }
  if (forecast === undefined) return;
  if (
    forecast.projectId !== answer.statusView.projectId ||
    forecast.inputBoundary !== answer.statusView.asOf ||
    !Number.isSafeInteger(forecast.version) ||
    forecast.version < 1 ||
    forecast.assumptions.length === 0 ||
    forecast.invalidationSubjects.length === 0 ||
    !Number.isFinite(Date.parse(forecast.range.earliest)) ||
    !Number.isFinite(Date.parse(forecast.range.latest)) ||
    Date.parse(forecast.range.earliest) > Date.parse(forecast.range.latest)
  ) {
    throw new ChannelInvariantError("manager forecast is invalid");
  }
  for (const value of [
    forecast.scenarioId,
    forecast.projectId,
    forecast.inputBoundary,
    forecast.methodVersion,
    forecast.confidenceClass,
    forecast.range.earliest,
    forecast.range.latest,
    forecast.budgetInputRef,
    forecast.capacityInputRef,
    ...forecast.affectedWorkRefs,
    ...forecast.assumptions,
    ...forecast.excludedUncertainties,
    ...forecast.dependencyInputRefs,
    ...forecast.riskRefs,
    ...forecast.invalidationSubjects,
  ]) {
    requireText(value);
    if (value.includes("\0")) {
      throw new ChannelInvariantError("manager forecast is invalid");
    }
  }
}

/** Canonicalizes only observed claim fields so equal keys cannot conceal changed evidence, values or observation time. */
function canonicalStatusClaim(claim: ObservedStatusClaim): string {
  return canonicalize({
    key: claim.key,
    kind: claim.kind,
    valueRef: claim.valueRef,
    evidenceRef: claim.evidenceRef,
    asOf: claim.asOf,
  });
}
