/** Channel and memory persistence. Messages retain typed routing/attribution; memory retains provenance and immutable generations, with report indirection and preview-bound human curation. */
import {
  admit,
  DEFAULT_ADJUSTABLE_LIMITS,
  changeChannelMembership,
  createChannelWithFirstActivity,
  decideDelivery,
  dispute,
  declassifyRecord,
  mayCurate,
  postChannelMessage,
  validateManagerReplyReconciliation,
  proposeVersion,
  redactRecord,
  readChannel,
  restoreRecord,
  supersedeRecord,
  tombstone,
  verifyRecord,
  writeAgentVersion,
  projectReportReference,
  type ActorRef,
  type AdjustableLimitsPort,
  type AgentMention,
  type HumanChatCommand,
  type AgentDeliberationContribution,
  type ChannelAgentAttribution,
  type ChannelConsultantUpdate,
  type ProjectJourneyKind,
  type ChannelManagerConsultantResponse,
  type ChannelManagerQuestion,
  type ChannelManagerStatusAnswer,
  type ChannelPublicProcessNote,
  type ManagerReplyReconciliation,
  type CurationResult,
  type CurationVerb,
  type JsonObject,
  type MemoryRecordVersion,
  type Provenance,
  type WorkItemChannel,
  isChannelMember,
} from "../domain/index.js";
import type {
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
  ProjectInputAttachmentStorePort,
  ProjectReportStorePort,
} from "../ports/index.js";
import {
  CHANNEL_AGGREGATE,
  channelCheckpointSequence,
  encodeChannelEvent,
  replayChannelEvents,
} from "./channel-event-codec.js";

const MEMORY_AGGREGATE = "memory_record";
const MEMORY_SCHEMA = "orchestra.memory.snapshot.v1";
const CURATION_SOURCE_PAGE_SIZE = 256;
const MAX_CURATION_SOURCE_EVENTS = 10_000;

export interface CollaborationAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actorId: string;
  readonly actorKind: "human" | "agent";
  readonly correlationId: string;
  readonly classification: readonly string[];
  /** Exact runtime identity proved by a service-owned agent execution path. */
  readonly agentAttribution?: ChannelAgentAttribution;
}

export interface CollaborationServiceDependencies {
  readonly reports?: ProjectReportStorePort;
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
  /**
   * Resolve every provenance ref in one pass and return the subset that resolved.
   *
   * Deliberately a batch: `derivedFrom` admits up to 1,000 refs, and resolving them one
   * at a time meant one complete project-feed scan per ref (NFR-PERF-001).
   */
  readonly sourceRefsResolve: (input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly sourceRefs: readonly string[];
  }) => Promise<ReadonlySet<string>>;
  readonly attachments?: Pick<
    ProjectInputAttachmentStorePort,
    "resolveForMessage"
  >;
  /** ADR-327: the human-set limits, such as attachments per message. */
  readonly limits?: AdjustableLimitsPort;
}

/** Expose channel, memory and curation failures without returning hidden cross-project resources. */
export class CollaborationServiceError extends Error {

  /** Preserve the collaboration reason and a distinct error name for callers. */
  constructor(message: string) {
    super(message);
    this.name = "CollaborationServiceError";
  }
}

export interface CurationPreview {
  readonly recordId: string;
  readonly verb: CurationVerb;
  readonly atVersion: number;
  readonly permitted: boolean;
  readonly rejection?: string;
  readonly deliversBefore: boolean;
  readonly deliversAfter: boolean;
  readonly invalidation: CurationInvalidation;
  readonly policyVersion: string;
  readonly eventPosition: string;
  readonly previewToken: string;
}

export interface CurationInvalidation {
  readonly snapshots: readonly string[];
  readonly caches: readonly string[];
  readonly handoffs: readonly string[];
  readonly agents: readonly string[];
}

const CURATION_POLICY_VERSION = "memory-curation-v1";

/** Apply the selected domain curation transition; unsupported verbs or a restore without retained content are explicitly refused. */
function applyCurationVerb(
  head: MemoryRecordVersion,
  verb: CurationVerb,
  actorId: string,
  /** Server instant, from the injected clock. Never a wall clock read in here. */
  now: string,
  reason?: string,
  restoreSource?: { readonly content: string; readonly generation: number },
): CurationResult {
  switch (verb) {
    case "promote":
      return admit(head, actorId);
    case "verify":
      return verifyRecord(head, actorId);
    case "contradict":
      return {
        ok: true,
        version: dispute(head, { reason: reason ?? "", raisedBy: actorId, raisedAt: now }),
      };
    case "tombstone": {
      const result = tombstone(head, {
        actor: actorId,
        reason: reason ?? "",
        tombstonedAt: now,
      });
      return result.ok
        ? { ok: true, version: result.version }
        : { ok: false, rejection: "legalHold" };
    }
    case "supersede":
      return supersedeRecord(head);
    case "redact":
      return redactRecord(head, {
        actor: actorId,
        reason: reason ?? "",
        redactedAt: now,
      });
    case "declassify":
      return declassifyRecord(head, actorId);
    case "restore":
      return restoreSource === undefined
        ? { ok: false, rejection: "notExpressible" }
        : restoreRecord(head, {
            actorId,
            content: restoreSource.content,
            sourceGeneration: restoreSource.generation,
          });
    default:
      return { ok: false, rejection: "notExpressible" };
  }
}

/** Persist channel activity and memory generations, with exact replay checks and human curation previews. */
export class CollaborationService {
  readonly #deps: CollaborationServiceDependencies;
  readonly #channelHeads = new Map<
    string,
    {
      readonly channel: WorkItemChannel;
      readonly checkpointSequence: number;
      readonly headSequence: number;
    }
  >();

  /** Retain persistence, provenance resolution and optional attachment/report stores; channel replay heads remain an in-memory optimization. */
  constructor(dependencies: CollaborationServiceDependencies) {
    this.#deps = dependencies;
  }

  /** Create the channel and first message together under a fingerprint binding members, content and actor attribution. */
  async firstChannelActivity(
    command: {
      readonly workItemId: string;
      readonly initialMembers: readonly string[];
      readonly content: string;
      readonly idempotencyKey: string;
    },
    authority: CollaborationAuthority,
  ): Promise<WorkItemChannel> {
    const now = this.#deps.clock.now();
    const channel = createChannelWithFirstActivity({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      workItemId: command.workItemId,
      initialMembers: command.initialMembers,
      activity: {
        messageId: this.#deps.digest(`channel-message:${command.idempotencyKey}`),
        authorId: authority.actorId,
        authorKind: authority.actorKind,
        committedAt: now,
        contentHash: this.#deps.digest(command.content),
        body: command.content,
        ...(authority.agentAttribution === undefined
          ? {}
          : { agentAttribution: authority.agentAttribution }),
      },
    }, this.#deps.digest);
    return await this.#appendChannel(
      channel,
      undefined,
      0,
      command.idempotencyKey,
      this.#deps.digest(JSON.stringify({
        operation: "created",
        projectId: authority.projectId,
        workItemId: command.workItemId,
        members: [...new Set(command.initialMembers)].sort(),
        content: command.content,
        actorId: authority.actorId,
        agentAttribution: authority.agentAttribution,
      })),
      authority,
      "created",
    );
  }

  /** Validate membership and typed routing metadata, resolve scoped attachments, then append or recover the exact message. */
  async postChannel(
    command: {
      readonly channelId: string;
      readonly expectedVersion: number;
      readonly content?: string;
      readonly attachmentIds?: readonly string[];
      readonly mentions?: readonly AgentMention[];
      readonly humanCommand?: HumanChatCommand;
      readonly agentInput?: import("@orchestra/schemas/wire").AgentInputIntent;
      /** ADR-360 step 2: the design the human had in view in Design mode. */
      readonly design?: import("../domain/index.js").ProjectDesignFocus;
      readonly journeyMode?: "guided" | "oneShot";
      readonly journeyKind?: ProjectJourneyKind;
      /** ADR-498: the running app's page the human had in view in the Preview, and the element they pointed at in it. */
      readonly preview?: import("../domain/index.js").ProjectPreviewFocus;
      readonly consultantUpdate?: ChannelConsultantUpdate;
      readonly managerConsultantResponses?: readonly ChannelManagerConsultantResponse[];
      readonly managerReplyDraft?: ManagerReplyReconciliation;
      readonly humanDecisionRef?: string;
      readonly replyToMessageId?: string;
      readonly managerStatusAnswer?: ChannelManagerStatusAnswer;
      readonly publicProcessNote?: ChannelPublicProcessNote;
      /** ADR-323: the Agent's question to the human; only an agent asks. */
      readonly managerQuestion?: ChannelManagerQuestion;
      readonly idempotencyKey: string;
    },
    authority: CollaborationAuthority,
    /** New-admission policy runs only after an exact durable receipt was reconciled. */
    admitNewMessage?: () => void,
  ): Promise<WorkItemChannel> {
    const current = await this.#loadChannel(authority.tenantId, command.channelId);
    if (current === undefined) throw new CollaborationServiceError("notFound");
    this.#requireProject(current.projectId, authority.projectId);
    if (!isChannelMember(current.members, authority.actorId)) {
      throw new CollaborationServiceError("notFound");
    }
    if (command.humanDecisionRef !== undefined && (authority.actorKind !== "human" || !command.humanDecisionRef.trim())) throw new CollaborationServiceError("human decision requires human authority");
    if (command.replyToMessageId !== undefined && (authority.actorKind !== "human" ||
      !current.messages.some((message) => message.messageId === command.replyToMessageId && message.tombstone === undefined &&
        message.deliveredMemberIds.includes(authority.actorId)))) throw new CollaborationServiceError("reply source is unavailable");
    const attachmentIds = command.attachmentIds ?? [];
    if (command.managerReplyDraft !== undefined) {
      if (authority.actorKind !== "agent") throw new CollaborationServiceError("manager reply draft requires agent authority");
      if (command.publicProcessNote !== undefined || command.consultantUpdate !== undefined || command.humanCommand !== undefined) {
        throw new CollaborationServiceError("manager reply draft cannot carry a public note, consultant update or human command");
      }
      validateManagerReplyReconciliation(command.managerReplyDraft);
    }
    if (
      command.consultantUpdate !== undefined &&
      authority.actorKind !== "agent"
    ) {
      throw new CollaborationServiceError(
        "consultant update requires agent authority",
      );
    }
    if (
      command.managerConsultantResponses !== undefined &&
      authority.actorKind !== "agent" && !(authority.actorKind === "human" && command.humanDecisionRef !== undefined)
    ) {
      throw new CollaborationServiceError(
        "manager responses require agent authority",
      );
    }
    if (
      command.managerStatusAnswer !== undefined &&
      authority.actorKind !== "agent"
    ) {
      throw new CollaborationServiceError(
        "manager status answer requires agent authority",
      );
    }
    if (command.managerQuestion !== undefined && authority.actorKind !== "agent") {
      throw new CollaborationServiceError("manager question requires agent authority");
    }
    if (
      command.managerStatusAnswer !== undefined &&
      command.managerStatusAnswer.statusView.projectId !== authority.projectId
    ) {
      throw new CollaborationServiceError("manager status answer project mismatch");
    }
    if (
      command.consultantUpdate !== undefined &&
      command.managerConsultantResponses !== undefined
    ) {
      throw new CollaborationServiceError(
        "message cannot be both a consultant update and manager response",
      );
    }
    if (
      command.managerStatusAnswer !== undefined &&
      (command.consultantUpdate !== undefined ||
        command.managerConsultantResponses !== undefined ||
        command.publicProcessNote !== undefined)
    ) {
      throw new CollaborationServiceError(
        "manager status answer cannot carry task routing",
      );
    }
    if ((command.content?.length ?? 0) === 0 && attachmentIds.length === 0) {
      throw new CollaborationServiceError("message requires content or attachments");
    }
    const attachments = attachmentIds.length === 0
      ? []
      : await this.#resolveAttachments(authority, attachmentIds);
    const idempotencyFingerprint = this.#deps.digest(JSON.stringify({
      operation: "messagePosted",
      mentions: command.mentions,
      humanCommand: command.humanCommand,
      agentInput: command.agentInput,
      design: command.design,
      preview: command.preview,
      ...(command.journeyMode === undefined ? {} : { journeyMode: command.journeyMode }),
      ...(command.journeyKind === undefined ? {} : { journeyKind: command.journeyKind }),
      humanDecisionRef: command.humanDecisionRef,
      replyToMessageId: command.replyToMessageId,
      channelId: command.channelId,
      content: command.content,
      attachmentIds,
      consultantUpdate: command.consultantUpdate,
      managerConsultantResponses: command.managerConsultantResponses,
      managerReplyDraft: command.managerReplyDraft === undefined ? undefined : {
        rootSourceMessageId: command.managerReplyDraft.rootSourceMessageId,
        resultMessageId: command.managerReplyDraft.resultMessageId,
        afterHumanMessageId: command.managerReplyDraft.afterHumanMessageId,
        afterConversationMessageId: command.managerReplyDraft.afterConversationMessageId,
      },
      managerStatusAnswer: command.managerStatusAnswer,
      publicProcessNote: command.publicProcessNote,
      managerQuestion: command.managerQuestion,
      actorId: authority.actorId,
      agentAttribution: authority.agentAttribution,
    }));
    const recovered = await this.#recoverChannel(
      command.channelId,
      command.idempotencyKey,
      idempotencyFingerprint,
      authority,
    );
    if (recovered !== undefined) return recovered;
    admitNewMessage?.();
    const next = postChannelMessage(current, {
      expectedVersion: command.expectedVersion,
      message: {
        messageId: this.#deps.digest(`channel-message:${command.idempotencyKey}`),
        authorId: authority.actorId,
        authorKind: authority.actorKind,
        committedAt: this.#deps.clock.now(),
        contentHash: this.#deps.digest(command.content ?? ""),
        ...(command.mentions === undefined ? {} : { mentions: structuredClone(command.mentions) }),
        ...(command.humanCommand === undefined ? {} : { humanCommand: structuredClone(command.humanCommand) }),
        ...(command.agentInput === undefined ? {} : { agentInput: structuredClone(command.agentInput) }),
        ...(command.design === undefined ? {} : { design: structuredClone(command.design) }),
        ...(command.journeyMode === undefined ? {} : { journeyMode: command.journeyMode }),
        ...(command.journeyKind === undefined ? {} : { journeyKind: command.journeyKind }),
        ...(command.preview === undefined ? {} : { preview: structuredClone(command.preview) }),
        ...(command.humanDecisionRef === undefined ? {} : { humanDecisionRef: command.humanDecisionRef }),
        ...(command.replyToMessageId === undefined ? {} : { replyToMessageId: command.replyToMessageId }),
        ...(command.content === undefined || command.content.length === 0
          ? {}
          : { body: command.content }),
        ...(attachments.length === 0 ? {} : { attachments }),
        ...(command.consultantUpdate === undefined
          ? {}
          : { consultantUpdate: command.consultantUpdate }),
        ...(command.managerConsultantResponses === undefined
          ? {}
          : {
              managerConsultantResponses:
                command.managerConsultantResponses.map((response) => ({
                  ...response,
                })),
            }),
        ...(command.publicProcessNote === undefined
          ? {}
          : { publicProcessNote: { ...command.publicProcessNote } }),
        ...(command.managerReplyDraft === undefined
          ? {}
          : { managerReplyDraft: { ...command.managerReplyDraft } }),
        ...(command.managerStatusAnswer === undefined
          ? {}
          : { managerStatusAnswer: structuredClone(command.managerStatusAnswer) }),
        ...(command.managerQuestion === undefined
          ? {}
          : { managerQuestion: structuredClone(command.managerQuestion) }),
        ...(authority.agentAttribution === undefined
          ? {}
          : { agentAttribution: authority.agentAttribution }),
      },
    });
    return await this.#appendChannel(
      next,
      current,
      current.version,
      command.idempotencyKey,
      idempotencyFingerprint,
      authority,
      "messagePosted",
    );
  }

  /** Resolve at most the human-set number of distinct attachments (ten by default) for this actor/project, hiding scope and existence failures behind one error. */
  async #resolveAttachments(
    authority: CollaborationAuthority,
    attachmentIds: readonly string[],
  ) {
    if (attachmentIds.length > (this.#deps.limits ?? DEFAULT_ADJUSTABLE_LIMITS).value("attachmentsPerMessage") ||
      new Set(attachmentIds).size !== attachmentIds.length) {
      throw new CollaborationServiceError("invalid attachments");
    }
    const store = this.#deps.attachments;
    if (store === undefined) throw new CollaborationServiceError("attachments unavailable");
    try {
      return await store.resolveForMessage({
        projectId: authority.projectId,
        sourceActorId: authority.actorId,
        attachmentIds,
      });
    } catch {
      // Scope and existence failures collapse to one result to avoid an attachment oracle.
      throw new CollaborationServiceError("attachment not found");
    }
  }

  /** Require human authority and an expected channel version before changing membership; exact retries recover the original transition. */
  async changeChannelMembers(
    command: {
      readonly channelId: string;
      readonly expectedVersion: number;
      readonly members: readonly string[];
      readonly idempotencyKey: string;
    },
    authority: CollaborationAuthority,
  ): Promise<WorkItemChannel> {
    const current = await this.#loadChannel(authority.tenantId, command.channelId);
    if (current === undefined) throw new CollaborationServiceError("notFound");
    this.#requireProject(current.projectId, authority.projectId);
    if (authority.actorKind !== "human") {
      throw new CollaborationServiceError("channel membership requires human authority");
    }
    const idempotencyFingerprint = this.#deps.digest(JSON.stringify({
      operation: "membershipChanged",
      channelId: command.channelId,
      expectedVersion: command.expectedVersion,
      members: [...new Set(command.members)].sort(),
      actorId: authority.actorId,
    }));
    const recovered = await this.#recoverChannel(
      command.channelId,
      command.idempotencyKey,
      idempotencyFingerprint,
      authority,
    );
    if (recovered !== undefined) return recovered;
    const next = changeChannelMembership(current, {
      expectedVersion: command.expectedVersion,
      actorIsHuman: authority.actorKind === "human",
      members: command.members,
    });
    return await this.#appendChannel(
      next,
      current,
      current.version,
      command.idempotencyKey,
      idempotencyFingerprint,
      authority,
      "membershipChanged",
    );
  }

  /** Return only the caller’s authorized channel view within the current project. */
  async readChannel(
    channelId: string,
    authority: CollaborationAuthority,
  ): Promise<WorkItemChannel | undefined> {
    const current = await this.#loadChannel(authority.tenantId, channelId, false);
    if (current === undefined || current.projectId !== authority.projectId) return undefined;
    return readChannel(current, authority.actorId);
  }

  /** Resolve provenance references as a batch before proposing a version under the project and expected-head fences. */
  async proposeMemory(
    command: {
      readonly recordId: string;
      readonly provenance: Provenance;
      readonly content: string;
      readonly deliberation?: AgentDeliberationContribution;
      readonly expectedHeadVersion?: number;
      readonly idempotencyKey: string;
    },
    authority: CollaborationAuthority,
  ): Promise<MemoryRecordVersion> {
    const head = await this.#loadMemory(authority.tenantId, command.recordId, false);
    if (head !== undefined && head.projectId !== authority.projectId) {
      throw new CollaborationServiceError("notFound");
    }
    const idempotencyFingerprint = this.#memoryProposalFingerprint(command, authority);
    const recovered = await this.#recoverSnapshot<MemoryRecordVersion>(
      MEMORY_AGGREGATE,
      command.recordId,
      command.idempotencyKey,
      idempotencyFingerprint,
      authority,
    );
    if (recovered !== undefined) return recovered;
    const refs = [command.provenance.sourceRef, ...command.provenance.derivedFrom];
    const resolved = await this.#deps.sourceRefsResolve({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      sourceRefs: refs,
    });
    const result = proposeVersion({
      recordId: command.recordId,
      projectId: authority.projectId,
      provenance: command.provenance,
      contentHash: this.#deps.digest(command.content),
      content: command.content,
      ...(command.deliberation === undefined
        ? {}
        : { deliberation: structuredClone(command.deliberation) }),
      trust: command.provenance.sourceKind === "humanEntry"
        ? "authorized_data"
        : "untrusted_data",
      ...(command.expectedHeadVersion === undefined
        ? {}
        : { expectedHeadVersion: command.expectedHeadVersion }),
      idempotencyKey: command.idempotencyKey,
    }, {
      head,
      resolves: (ref) => resolved.has(ref),
      callerProjectId: authority.projectId,
    });
    if (!result.ok) throw new CollaborationServiceError(result.rejection);
    return await this.#appendMemory(
      result.version,
      head?.version ?? 0,
      command.idempotencyKey,
      authority,
      "proposed",
      idempotencyFingerprint,
    );
  }

  /**
   * Commit an explicit agent-authored record directly into the retrievable project set
   * (ADR-124). This path cannot elevate epistemic status or trust and is separate from
   * human curation.
   */
  async writeAgentMemory(command: {
      readonly agentKey?: string;
      readonly recordId: string;
      readonly provenance: Provenance;
      readonly content: string;
      readonly deliberation?: AgentDeliberationContribution;
      readonly expectedHeadVersion?: number;
      readonly idempotencyKey: string;
    }, authority: CollaborationAuthority,
    chatroom?: { readonly sessionId: string; readonly participantAgentIds: readonly string[] }): Promise<MemoryRecordVersion> {
    if (authority.actorKind !== "agent") throw new CollaborationServiceError("notAuthorized");
    return this.#writeProjectMemory(command, authority, chatroom);
  }

  /** Allow direct human memory writes without agent deliberation metadata, using the shared provenance-admission path. */
  async writeHumanMemory(command: Parameters<CollaborationService["writeAgentMemory"]>[0], authority: CollaborationAuthority): Promise<MemoryRecordVersion> {
    if (authority.actorKind !== "human" || command.deliberation !== undefined) throw new CollaborationServiceError("notAuthorized");
    return this.#writeProjectMemory(command, authority);
  }

  /** Validate the original body and provenance before persistence; when report storage exists, indirect long, report-keyed or deliberation content through it. */
  async #writeProjectMemory(
    command: {
      readonly agentKey?: string;
      readonly recordId: string;
      readonly provenance: Provenance;
      readonly content: string;
      readonly deliberation?: AgentDeliberationContribution;
      readonly expectedHeadVersion?: number;
      readonly idempotencyKey: string;
    },
    authority: CollaborationAuthority,
    /** Internal admission only; never copied from a public memory-write payload. */
    chatroom?: { readonly sessionId: string; readonly participantAgentIds: readonly string[] },
  ): Promise<MemoryRecordVersion> {
    const head = await this.#loadMemory(authority.tenantId, command.recordId, false);
    if (head !== undefined && head.projectId !== authority.projectId) {
      throw new CollaborationServiceError("notFound");
    }
    const idempotencyFingerprint = this.#memoryAgentWriteFingerprint(command, authority);
    const recovered = await this.#recoverSnapshot<MemoryRecordVersion>(
      MEMORY_AGGREGATE,
      command.recordId,
      command.idempotencyKey,
      idempotencyFingerprint,
      authority,
    );
    if (recovered !== undefined) return recovered;
    const refs = [command.provenance.sourceRef, ...command.provenance.derivedFrom];
    const resolved = await this.#deps.sourceRefsResolve({
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      sourceRefs: refs,
    });
    const result = writeAgentVersion({
      ...(command.agentKey === undefined ? {} : { agentKey: command.agentKey }),
      recordId: command.recordId,
      projectId: authority.projectId,
      provenance: command.provenance,
      contentHash: this.#deps.digest(command.content),
      content: command.content,
      ...(command.deliberation === undefined
        ? {}
        : { deliberation: structuredClone(command.deliberation) }),
      ...(command.expectedHeadVersion === undefined
        ? {}
        : { expectedHeadVersion: command.expectedHeadVersion }),
      idempotencyKey: command.idempotencyKey,
    }, {
      head,
      resolves: (ref) => resolved.has(ref),
      callerProjectId: authority.projectId,
      ...(chatroom === undefined ? {} : { chatroom }),
    }, authority.actorId);
    if (!result.ok) throw new CollaborationServiceError(result.rejection);
    // Validate the original body first. File indirection must not bypass admission.
    // Automatic indirection does not depend on the agent remembering a key suffix.
    // Keep short facts inline and all long bodies out of default context reads.
    const report = this.#deps.reports !== undefined && (command.deliberation !== undefined ||
      command.agentKey?.endsWith("-report") === true || new TextEncoder().encode(command.content).byteLength > 2_048)
      ? await this.#deps.reports.write(authority.projectId, command.content) : undefined;
    const content = report === undefined ? undefined : JSON.stringify(report);
    return await this.#appendMemory(
      content === undefined || report === undefined ? result.version : { ...result.version, report, content, contentHash: this.#deps.digest(content) },
      head?.version ?? 0,
      command.idempotencyKey,
      authority,
      "agentWritten",
      idempotencyFingerprint,
    );
  }

  /** Read the current memory generation in this project; report-body delivery performs additional standing checks. */
  async readMemory(
    recordId: string,
    authority: CollaborationAuthority,
  ): Promise<MemoryRecordVersion | undefined> {
    const record = await this.#loadMemory(authority.tenantId, recordId, false);
    return record?.projectId === authority.projectId ? record : undefined;
  }

  /** Explicit drill-down: current memory standing is checked on every body read. */
  async readReport(recordId: string, authority: CollaborationAuthority) {
    const record = await this.readMemory(recordId, authority);
    const reference = record?.report === undefined ? undefined : projectReportReference(JSON.stringify(record.report));
    if (record === undefined || reference === undefined || this.#deps.reports === undefined ||
        record.trust === "quarantined" || !decideDelivery(record).deliver) {
      throw new CollaborationServiceError("notFound");
    }
    return { recordId, version: record.version, report: reference,
      content: await this.#deps.reports.read(authority.projectId, reference),
      trust: record.trust, epistemic: record.epistemic, provenance: record.provenance };
  }

  /** Compute delivery and dependency impact without mutating memory, returning a token bound to the exact generation and observed feed position. */
  async previewCuration(
    command: {
      readonly recordId: string;
      readonly verb: CurationVerb;
      readonly reason?: string;
    },
    authority: CollaborationAuthority,
  ): Promise<CurationPreview> {
    const head = await this.#loadMemory(authority.tenantId, command.recordId, false);
    if (head === undefined || head.projectId !== authority.projectId) {
      throw new CollaborationServiceError("notFound");
    }
    if (!mayCurate(command.verb, authority.actorKind)) {
      throw new CollaborationServiceError("notAuthorized");
    }
    const restoreSource = command.verb === "restore"
      ? await this.#restoreSource(authority.tenantId, head.recordId)
      : undefined;
    const outcome = applyCurationVerb(
      head,
      command.verb,
      authority.actorId,
      this.#deps.clock.now(),
      command.reason,
      restoreSource,
    );
    const impact = await this.#curationInvalidation(authority, head.recordId);
    return {
      recordId: head.recordId,
      verb: command.verb,
      atVersion: head.version,
      permitted: outcome.ok,
      ...(outcome.ok ? {} : { rejection: outcome.rejection }),
      // Delivery is what actually changes for consumers, so the preview states it
      // directly rather than leaving the human to infer it from a governance word.
      deliversBefore: decideDelivery(head).deliver,
      deliversAfter: outcome.ok ? decideDelivery(outcome.version).deliver : false,
      invalidation: impact.invalidation,
      policyVersion: CURATION_POLICY_VERSION,
      eventPosition: impact.eventPosition,
      previewToken: this.#previewToken(
        head,
        command.verb,
        command.reason,
        impact,
      ),
    };
  }

  /** Append an authorized curation generation only for the previewed state; stale requests can recover an exact prior receipt. */
  async curateMemory(
    command: {
      readonly recordId: string;
      readonly verb: CurationVerb;
      readonly expectedHeadVersion: number;
      readonly idempotencyKey: string;
      readonly previewToken: string;
      readonly reason?: string;
    },
    authority: CollaborationAuthority,
  ): Promise<MemoryRecordVersion> {
    const head = await this.#loadMemory(authority.tenantId, command.recordId, false);
    if (head === undefined || head.projectId !== authority.projectId) {
      throw new CollaborationServiceError("notFound");
    }
    if (!mayCurate(command.verb, authority.actorKind)) {
      throw new CollaborationServiceError("notAuthorized");
    }
    if (head.version !== command.expectedHeadVersion) {
      return await this.#resolveCurationRetry(command, authority, head);
    }
    const impact = await this.#curationInvalidation(authority, head.recordId);
    // The preview the human saw must be the state being changed.
    if (this.#previewToken(head, command.verb, command.reason, impact) !== command.previewToken) {
      throw new CollaborationServiceError("stalePreview");
    }

    const restoreSource = command.verb === "restore"
      ? await this.#restoreSource(authority.tenantId, head.recordId)
      : undefined;
    const outcome = applyCurationVerb(
      head,
      command.verb,
      authority.actorId,
      this.#deps.clock.now(),
      command.reason,
      restoreSource,
    );
    if (!outcome.ok) throw new CollaborationServiceError(outcome.rejection);

    return await this.#appendMemory(
      outcome.version,
      head.version,
      command.idempotencyKey,
      authority,
      command.verb,
      this.#curationFingerprint(command, authority),
    );
  }

  /** Bind curation to the exact record standing, verb/reason, policy and observed dependency-impact snapshot. */
  #previewToken(
    head: MemoryRecordVersion,
    verb: CurationVerb,
    reason: string | undefined,
    impact: { readonly invalidation: CurationInvalidation; readonly eventPosition: string },
  ): string {
    return this.#deps.digest(
      JSON.stringify({
        action: "curation",
        recordId: head.recordId,
        version: head.version,
        governance: head.governance,
        epistemic: head.epistemic,
        trust: head.trust,
        verb,
        reason: reason ?? "",
        policyVersion: CURATION_POLICY_VERSION,
        eventPosition: impact.eventPosition,
        invalidation: impact.invalidation,
      }),
    );
  }

  /** Bind replay to the actor’s exact curation command and previously shown preview token. */
  #curationFingerprint(
    command: {
      readonly recordId: string;
      readonly verb: CurationVerb;
      readonly expectedHeadVersion: number;
      readonly idempotencyKey: string;
      readonly previewToken: string;
      readonly reason?: string;
    },
    authority: CollaborationAuthority,
  ): string {
    return this.#deps.digest(JSON.stringify({
      operation: "memoryCuration",
      projectId: authority.projectId,
      actorId: authority.actorId,
      recordId: command.recordId,
      verb: command.verb,
      expectedHeadVersion: command.expectedHeadVersion,
      previewToken: command.previewToken,
      reason: command.reason ?? "",
    }));
  }

  /** On a stale head, accept only an event-store deduplication of the original command; never apply the verb to the new generation. */
  async #resolveCurationRetry(
    command: {
      readonly recordId: string;
      readonly verb: CurationVerb;
      readonly expectedHeadVersion: number;
      readonly idempotencyKey: string;
      readonly previewToken: string;
      readonly reason?: string;
    },
    authority: CollaborationAuthority,
    current: MemoryRecordVersion,
  ): Promise<MemoryRecordVersion> {
    const result = await this.#deps.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: this.#curationFingerprint(command, authority),
      expectedVersion: command.expectedHeadVersion,
      event: {
        id: this.#deps.eventIds.nextId(),
        schema: MEMORY_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: MEMORY_AGGREGATE,
        aggregateId: command.recordId,
        projectId: authority.projectId,
        occurredAt: this.#deps.clock.now(),
        actor: actor(authority),
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: { transition: command.verb, snapshot: current } as unknown as JsonObject,
      },
    });
    if (result.status === "deduplicated") {
      return snapshot<MemoryRecordVersion>(result.event.payload);
    }
    throw new CollaborationServiceError(result.status);
  }

  /** Scan bounded project events for serialized record references, classify related aggregate IDs and retain the feed position used by the preview. */
  async #curationInvalidation(
    authority: CollaborationAuthority,
    recordId: string,
  ): Promise<{ readonly invalidation: CurationInvalidation; readonly eventPosition: string }> {
    const relatedIds = {
      snapshots: new Set<string>(),
      caches: new Set<string>(),
      handoffs: new Set<string>(),
      agents: new Set<string>(),
    };
    let after: string | undefined;
    let scanned = 0;

    while (true) {
      const atBound = scanned >= MAX_CURATION_SOURCE_EVENTS;
      const limit = atBound
        ? 1
        : Math.min(
            CURATION_SOURCE_PAGE_SIZE,
            MAX_CURATION_SOURCE_EVENTS - scanned,
          );
      const page = await this.#deps.events.readProjectFeed({
        tenantId: authority.tenantId,
        projectId: authority.projectId,
        ...(after === undefined ? {} : { after }),
        limit,
      });
      if (page.events.length > limit) {
        throw new CollaborationServiceError("curationSourcePageInvalid");
      }
      if (page.events.length === 0) {
        break;
      }
      if (atBound) {
        throw new CollaborationServiceError("curationSourceScanLimitExceeded");
      }
      if (page.nextAfter === undefined || page.nextAfter === after) {
        throw new CollaborationServiceError("curationSourceCursorInvalid");
      }

      for (const event of page.events) {
        if (!JSON.stringify(event.payload).includes(`"${recordId}"`)) continue;
        const type = event.aggregate.type;
        if (type.includes("snapshot")) relatedIds.snapshots.add(event.aggregate.id);
        if (type.includes("cache")) relatedIds.caches.add(event.aggregate.id);
        if (type.includes("handoff")) relatedIds.handoffs.add(event.aggregate.id);
        if (type.includes("agent")) relatedIds.agents.add(event.aggregate.id);
      }
      scanned += page.events.length;
      after = page.nextAfter;
    }

    const sorted = (ids: ReadonlySet<string>): string[] => [...ids].sort();
    return {
      invalidation: {
        snapshots: sorted(relatedIds.snapshots),
        caches: sorted(relatedIds.caches),
        handoffs: sorted(relatedIds.handoffs),
        agents: sorted(relatedIds.agents),
      },
      eventPosition: after ?? "0",
    };
  }

  /** Find the most recent historical memory generation retaining content for an explicit restore operation. */
  async #restoreSource(
    tenantId: string,
    recordId: string,
  ): Promise<{ readonly content: string; readonly generation: number } | undefined> {
    const events = await this.#deps.events.loadAggregate({
      tenantId,
      aggregateType: MEMORY_AGGREGATE,
      aggregateId: recordId,
    });
    for (const event of [...events].reverse()) {
      const version = snapshot<MemoryRecordVersion>(event.payload);
      if (version.content !== undefined) {
        return { content: version.content, generation: version.version };
      }
    }
    return undefined;
  }

  /** Encode a checkpoint or delta, persist it and update the replay cache only after a verified append; conflicts invalidate the cached head. */
  async #appendChannel(
    channel: WorkItemChannel,
    previous: WorkItemChannel | undefined,
    expectedVersion: number,
    idempotencyKey: string,
    idempotencyFingerprint: string,
    authority: CollaborationAuthority,
    transition: string,
  ): Promise<WorkItemChannel> {
    const cacheKey = this.#channelCacheKey(authority.tenantId, channel.channelId);
    const priorHead = this.#channelHeads.get(cacheKey);
    const encoded = encodeChannelEvent({
      transition,
      next: channel,
      ...(previous === undefined ? {} : { previous }),
      ...(priorHead === undefined
        ? {}
        : { previousCheckpointSequence: priorHead.checkpointSequence }),
    });
    const result = await this.#deps.events.append({
      idempotencyKey,
      idempotencyFingerprint,
      expectedVersion,
      event: {
        id: this.#deps.eventIds.nextId(),
        schema: encoded.schema,
        tenantId: authority.tenantId,
        aggregateType: CHANNEL_AGGREGATE,
        aggregateId: channel.channelId,
        projectId: authority.projectId,
        occurredAt: this.#deps.clock.now(),
        actor: actor(authority),
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: encoded.payload,
      },
    });
    if (result.status === "versionConflict" || result.status === "idempotencyConflict") {
      this.#channelHeads.delete(cacheKey);
      throw new CollaborationServiceError(result.status);
    }
    if (result.status === "deduplicated") {
      return (await this.#channelAtEvent(result.event)).channel;
    }
    if (result.event.aggregate.sequence !== channel.version) {
      this.#channelHeads.delete(cacheKey);
      throw new CollaborationServiceError("channelEventSequenceInvalid");
    }
    this.#channelHeads.set(cacheKey, {
      channel: structuredClone(channel),
      checkpointSequence: encoded.checkpointSequence,
      headSequence: result.event.aggregate.sequence,
    });
    return structuredClone(channel);
  }

  /** Append an immutable full memory snapshot and return the committed generation, including exact replay results. */
  async #appendMemory(
    memory: MemoryRecordVersion,
    expectedVersion: number,
    idempotencyKey: string,
    authority: CollaborationAuthority,
    /** The verb that produced this generation, so the log reads as a curation history. */
    transition = "proposed",
    idempotencyFingerprint?: string,
  ): Promise<MemoryRecordVersion> {
    const result = await this.#deps.events.append({
      idempotencyKey,
      idempotencyFingerprint: idempotencyFingerprint ??
        this.#deps.digest(JSON.stringify({ memory })),
      expectedVersion,
      event: {
        id: this.#deps.eventIds.nextId(),
        schema: MEMORY_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: MEMORY_AGGREGATE,
        aggregateId: memory.recordId,
        projectId: authority.projectId,
        occurredAt: this.#deps.clock.now(),
        actor: actor(authority),
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: { transition, snapshot: memory } as unknown as JsonObject,
      },
    });
    if (result.status === "versionConflict" || result.status === "idempotencyConflict") {
      throw new CollaborationServiceError(result.status);
    }
    return snapshot<MemoryRecordVersion>(result.event.payload);
  }

  /** Hash proposal source/content and expected-head coordinates together with project and actor identity. */
  #memoryProposalFingerprint(
    command: {
      readonly recordId: string;
      readonly provenance: Provenance;
      readonly content: string;
      readonly expectedHeadVersion?: number;
    },
    authority: CollaborationAuthority,
  ): string {
    return this.#deps.digest(JSON.stringify({
      operation: "memoryProposed",
      projectId: authority.projectId,
      actorId: authority.actorId,
      recordId: command.recordId,
      provenance: command.provenance,
      content: command.content,
      expectedHeadVersion: command.expectedHeadVersion ?? null,
    }));
  }

  /** Bind direct-memory replay to the original body, provenance, deliberation and semantic key before report indirection. */
  #memoryAgentWriteFingerprint(
    command: {
      readonly agentKey?: string;
      readonly recordId: string;
      readonly provenance: Provenance;
      readonly content: string;
      readonly deliberation?: AgentDeliberationContribution;
      readonly expectedHeadVersion?: number;
    },
    authority: CollaborationAuthority,
  ): string {
    return this.#deps.digest(JSON.stringify({
      operation: "memoryAgentWritten",
      ...(command.agentKey === undefined ? {} : { agentKey: command.agentKey }),
      projectId: authority.projectId,
      actorId: authority.actorId,
      recordId: command.recordId,
      provenance: command.provenance,
      content: command.content,
      deliberation: command.deliberation ?? null,
      expectedHeadVersion: command.expectedHeadVersion ?? null,
    }));
  }

  /** Recover the immutable snapshot from an exact command receipt, rejecting key reuse with different meaning. */
  async #recoverSnapshot<T>(
    aggregateType: string,
    aggregateId: string,
    idempotencyKey: string,
    idempotencyFingerprint: string,
    authority: CollaborationAuthority,
  ): Promise<T | undefined> {
    const receipt = await this.#deps.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType,
      aggregateId,
      idempotencyKey,
      idempotencyFingerprint,
    });
    if (receipt.status === "absent") return undefined;
    if (receipt.status === "idempotencyConflict") {
      throw new CollaborationServiceError(receipt.status);
    }
    return snapshot<T>(receipt.event.payload);
  }

  /** Recover a channel command by replaying through its committed event rather than reading an unrelated newer head. */
  async #recoverChannel(
    aggregateId: string,
    idempotencyKey: string,
    idempotencyFingerprint: string,
    authority: CollaborationAuthority,
  ): Promise<WorkItemChannel | undefined> {
    const receipt = await this.#deps.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType: CHANNEL_AGGREGATE,
      aggregateId,
      idempotencyKey,
      idempotencyFingerprint,
    });
    if (receipt.status === "absent") return undefined;
    if (receipt.status === "idempotencyConflict") {
      throw new CollaborationServiceError(receipt.status);
    }
    return (await this.#channelAtEvent(receipt.event)).channel;
  }

  /** Check the durable head sequence before reusing a cached channel; replay from its checkpoint when the head changes. */
  async #loadChannel(
    tenantId: string,
    channelId: string,
    required = true,
  ): Promise<WorkItemChannel | undefined> {
    const events = await this.#deps.events.loadAggregate({
      tenantId,
      aggregateType: CHANNEL_AGGREGATE,
      aggregateId: channelId,
      limit: 1,
    });
    const current = events.at(-1);
    if (current === undefined) {
      if (required) throw new CollaborationServiceError("notFound");
      return undefined;
    }
    const cacheKey = this.#channelCacheKey(tenantId, channelId);
    const cached = this.#channelHeads.get(cacheKey);
    if (cached?.headSequence === current.aggregate.sequence) {
      return structuredClone(cached.channel);
    }
    const replayed = await this.#channelAtEvent(current);
    this.#channelHeads.set(cacheKey, replayed);
    return structuredClone(replayed.channel);
  }

  /** Replay from the event’s checkpoint pointer only through its requested sequence, mapping malformed history to a channel error. */
  async #channelAtEvent(event: import("../domain/index.js").CommittedDomainEvent) {
    const checkpointSequence = channelCheckpointSequence(event);
    if (checkpointSequence === undefined) {
      throw new CollaborationServiceError("channelEventInvalid");
    }
    const events = event.aggregate.sequence === checkpointSequence
      ? [event]
      : await this.#deps.events.loadAggregate({
          tenantId: event.tenantId,
          aggregateType: CHANNEL_AGGREGATE,
          aggregateId: event.aggregate.id,
          afterSequence: checkpointSequence - 1,
        });
    try {
      return replayChannelEvents(events, event.aggregate.sequence);
    } catch {
      throw new CollaborationServiceError("channelEventInvalid");
    }
  }

  /** Separate cached channels by tenant as well as channel identity. */
  #channelCacheKey(tenantId: string, channelId: string): string {
    return `${tenantId}\u0000${channelId}`;
  }

  /** Read the newest full memory snapshot, preserving optional absence when the caller is creating or probing a record. */
  async #loadMemory(
    tenantId: string,
    recordId: string,
    required = true,
  ): Promise<MemoryRecordVersion | undefined> {
    // Memory events retain full snapshots; channel events instead require checkpoint/delta replay.
    const events = await this.#deps.events.loadAggregate({
      tenantId,
      aggregateType: MEMORY_AGGREGATE,
      aggregateId: recordId,
      limit: 1,
    });
    const current = events.at(-1);
    if (current === undefined) {
      if (required) throw new CollaborationServiceError("notFound");
      return undefined;
    }
    return snapshot<MemoryRecordVersion>(current.payload);
  }

  /** Hide channel resources belonging to another project behind the not-found result. */
  #requireProject(actual: string, expected: string): void {
    if (actual !== expected) throw new CollaborationServiceError("notFound");
  }
}

/** Map collaboration attribution to the event-store actor convention. */
function actor(authority: CollaborationAuthority): ActorRef {
  return {
    kind: authority.actorKind === "human" ? "user" : "agent",
    id: authority.actorId,
  };
}

/** Require an object snapshot and clone it so callers cannot mutate the persisted payload projection. */
function snapshot<T>(payload: JsonObject): T {
  const value = payload["snapshot"];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CollaborationServiceError("corruptSnapshot");
  }
  return structuredClone(value) as T;
}
