/** Project-authorized chat and memory HTTP commands. Message appends precede delivery hooks, concurrency retries retain the same authored message, and memory curation uses a separately confirmed preview. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type {
  CollaborationAuthority,
  CollaborationService,
} from "../application/index.js";
import { CollaborationServiceError } from "../application/index.js";
import { ADJUSTABLE_LIMITS, ChannelInvariantError, isOpeningBuild, isProjectJourneyKind, type ProjectJourneyKind } from "../domain/index.js";
import { parseAgentMentions, parseHumanChatCommand, parseNewHumanChatCommand, type AgentMention, type HumanChatCommand } from "../domain/index.js";
import { parseAgentInputIntent, parseProjectDesignFocus, parseProjectPreviewFocus, type ProjectDesignFocus, type ProjectPreviewFocus } from "../domain/index.js";
import type { AgentInputIntent } from "@orchestra/schemas/wire";

const MAX_MESSAGE_APPEND_ATTEMPTS = 4;

export interface CollaborationRouteAuthorizer {
  authorize(input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly projectId: string;
  }): Promise<
    | { readonly status: "denied" }
    | { readonly status: "authorized"; readonly authority: CollaborationAuthority }
  >;
}

export interface CollaborationRouteDependencies {
  readonly service: CollaborationService;
  readonly authorizer: CollaborationRouteAuthorizer;
  readonly validateHumanMessage?: (input: {
    readonly projectId: string; readonly channelId: string;
    readonly mentions?: readonly AgentMention[]; readonly humanCommand?: HumanChatCommand;
    readonly agentInput?: AgentInputIntent;
    /** ADR-360 step 2: the design in view, checked against the project's designs. */
    readonly design?: ProjectDesignFocus;
    /** ADR-498: the running app's page in the Preview and the element pointed at in it. */
    readonly preview?: ProjectPreviewFocus;
    readonly journeyMode?: "guided" | "oneShot";
    readonly journeyKind?: ProjectJourneyKind;
  }) => Promise<void>;
  /**
   * Optional post-commit delivery hook. The route commits the source message
   * first; the hook may mechanically address the exact role selected by policy
   * (for Project Chat, the human-designated Project Lead). It cannot infer or
   * advance project work. The renderer never relays an agent turn
   * (ADR-067 §1/§2, ADR-078 §2/§7).
   */
  readonly messageCommitted?: (input: {
    readonly projectId: string;
    readonly channelId: string;
    readonly messageId: string;
    /** Derived only from committed channel history. Clients cannot select a runtime session. */
    readonly openingBrief?: true;
    readonly authorId: string;
    readonly authorKind: "human" | "agent";
    readonly content?: string;
    readonly mentions?: readonly AgentMention[];
    readonly humanCommand?: HumanChatCommand;
    readonly agentInput?: AgentInputIntent;
    readonly design?: ProjectDesignFocus;
    readonly preview?: ProjectPreviewFocus;
    readonly journeyMode?: "guided" | "oneShot";
    readonly journeyKind?: ProjectJourneyKind;
    readonly attachments?: readonly {
      readonly attachmentId: string;
      readonly versionId: string;
      readonly safeName: string;
      readonly detectedMediaType: string;
      readonly byteLength: number;
      readonly contentDigest: string;
    }[];
  }) => void | Promise<void>;
}

/** Register channel membership/messages and memory proposal/curation routes with typed human metadata and project authority. */
export function registerCollaborationRoutes(
  server: FastifyInstance,
  dependencies: CollaborationRouteDependencies,
): void {
  server.post("/phase3/channels", async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, [
      "projectId",
      "workItemId",
      "initialMembers",
      "content",
      "idempotencyKey",
    ]);
    const authority = await authorize(request, dependencies, identifier(body["projectId"]));
    const channel = await dependencies.service.firstChannelActivity({
      workItemId: identifier(body["workItemId"]),
      initialMembers: identifiers(body["initialMembers"], 1_000),
      content: boundedText(body["content"], 64 * 1024),
      idempotencyKey: identifier(body["idempotencyKey"]),
    }, authority);
    await reply.code(201).send({ channel });
  });

  server.post("/phase3/channels/:channelId/messages", async (request, reply) => {
    const params = object(request.params);
    const body = object(request.body);
    exactOptionalKeys(
      body,
      ["projectId", "expectedVersion", "content", "attachmentIds", "idempotencyKey", "mentions", "humanCommand", "agentInput", "design", "preview", "journeyMode", "journeyKind"],
      ["content", "attachmentIds", "mentions", "humanCommand", "agentInput", "design", "preview", "journeyMode", "journeyKind"],
    );
    const authority = await authorize(request, dependencies, identifier(body["projectId"]));
    const channelId = identifier(params["channelId"]);
    let humanMetadata: { mentions?: readonly AgentMention[]; humanCommand?: HumanChatCommand; agentInput?: AgentInputIntent; design?: ProjectDesignFocus;
      preview?: ProjectPreviewFocus; journeyMode?: "guided" | "oneShot"; journeyKind?: ProjectJourneyKind };
    try {
      const mode = body.journeyMode;
      const kind = body.journeyKind;
      if (kind !== undefined && (mode === undefined || !isProjectJourneyKind(kind))) throw invalid();
      if (mode !== undefined && ((mode !== "guided" && mode !== "oneShot") ||
        body.humanCommand !== undefined || typeof body.content !== "string" || !body.content.trim())) throw invalid();
      humanMetadata = {
        ...(mode === undefined ? {} : { journeyMode: mode }),
        ...(kind === undefined ? {} : { journeyKind: kind }),
        ...(body.mentions === undefined ? {} : { mentions: parseAgentMentions(body.mentions, String(body.content ?? "")) }),
        ...(body.humanCommand === undefined ? {} : { humanCommand: parseHumanChatCommand(body.humanCommand) }),
        ...(body.agentInput === undefined ? {} : { agentInput: parseAgentInputIntent(body.agentInput) }),
        ...(body.design === undefined ? {} : { design: parseProjectDesignFocus(body.design) }),
        ...(body.preview === undefined ? {} : { preview: parseProjectPreviewFocus(body.preview) }),
      };
      if (humanMetadata.agentInput !== undefined && humanMetadata.humanCommand !== undefined) throw invalid();
      // ADR-360 step 2: the design in view goes to the Agent, never with a direct Task command.
      if (humanMetadata.design !== undefined && humanMetadata.humanCommand !== undefined) throw invalid();
      // ADR-498: so does the Preview's pointed element, and a message names a design or a Preview page, not both.
      if (humanMetadata.preview !== undefined && (humanMetadata.humanCommand !== undefined || humanMetadata.design !== undefined)) throw invalid();
    } catch { throw invalid(); }
    if (humanMetadata.mentions !== undefined || humanMetadata.humanCommand !== undefined || humanMetadata.agentInput !== undefined ||
      humanMetadata.design !== undefined || humanMetadata.preview !== undefined || humanMetadata.journeyMode !== undefined) {
      if (dependencies.validateHumanMessage === undefined) throw invalid();
      await dependencies.validateHumanMessage({ projectId: authority.projectId, channelId, ...humanMetadata });
    }
    const command = {
      ...humanMetadata,
      channelId,
      expectedVersion: positiveInteger(body["expectedVersion"]),
      ...(body["content"] === undefined
        ? {}
        : { content: boundedText(body["content"], 64 * 1024) }),
      ...(body["attachmentIds"] === undefined
        ? {}
        // ADR-327: the service applies the human's per-message limit; this bounds the request shape.
        : { attachmentIds: identifiers(body["attachmentIds"], ADJUSTABLE_LIMITS.attachmentsPerMessage.maximum) }),
      idempotencyKey: identifier(body["idempotencyKey"]),
    };
    const channel = await postChannelMessageWithRetry(
      dependencies.service,
      command,
      authority,
      humanMetadata.humanCommand === undefined ? undefined : () => {
        try { parseNewHumanChatCommand(humanMetadata.humanCommand); }
        catch (error) { throw Object.assign(error instanceof Error ? error : new Error("HUMAN_COMMAND_REMOVED"),
          { statusCode: 400, orchestraReasonCode: "HUMAN_COMMAND_REMOVED" }); }
      },
    );
    await reply.code(202).send({ channel });
    const committed = channel.messages.at(-1);
    if (committed !== undefined) {
      await dependencies.messageCommitted?.({
        projectId: identifier(body["projectId"]),
        channelId: channel.channelId,
        messageId: committed.messageId,
        ...(isOpeningBuild(committed, channel.messages) ? { openingBrief: true as const } : {}),
        authorId: committed.authorId,
        authorKind: committed.authorKind,
        ...(committed.mentions === undefined ? {} : { mentions: committed.mentions }),
        ...(committed.humanCommand === undefined ? {} : { humanCommand: committed.humanCommand }),
        ...(committed.agentInput === undefined ? {} : { agentInput: committed.agentInput }),
        ...(committed.design === undefined ? {} : { design: committed.design }),
        ...(committed.journeyMode === undefined ? {} : { journeyMode: committed.journeyMode }),
        ...(committed.journeyKind === undefined ? {} : { journeyKind: committed.journeyKind }),
        ...(committed.preview === undefined ? {} : { preview: committed.preview }),
        ...(committed.body === undefined
          ? {}
          : { content: committed.body }),
        ...(committed.attachments === undefined
          ? {}
          : { attachments: committed.attachments }),
      });
    }
  });

  server.patch("/phase3/channels/:channelId/members", async (request, reply) => {
    const params = object(request.params);
    const body = object(request.body);
    exactKeys(body, ["projectId", "expectedVersion", "members", "idempotencyKey"]);
    const authority = await authorize(request, dependencies, identifier(body["projectId"]));
    const channel = await dependencies.service.changeChannelMembers({
      channelId: identifier(params["channelId"]),
      expectedVersion: positiveInteger(body["expectedVersion"]),
      members: identifiers(body["members"], 1_000),
      idempotencyKey: identifier(body["idempotencyKey"]),
    }, authority);
    await reply.code(202).send({ channel });
  });

  server.get("/phase3/channels/:channelId", async (request, reply) => {
    const params = object(request.params);
    const query = object(request.query);
    exactKeys(query, ["projectId"]);
    const authority = await authorize(request, dependencies, identifier(query["projectId"]));
    const channel = await dependencies.service.readChannel(
      identifier(params["channelId"]),
      authority,
    );
    if (channel === undefined) throw notFound();
    await reply.send({ channel });
  });

  server.post("/phase3/memory/proposals", async (request, reply) => {
    const body = object(request.body);
    const allowed = [
      "projectId",
      "recordId",
      "sourceKind",
      "sourceRef",
      "derivedFrom",
      "content",
      "expectedHeadVersion",
      "idempotencyKey",
    ];
    exactOptionalKeys(body, allowed, ["expectedHeadVersion"]);
    const authority = await authorize(request, dependencies, identifier(body["projectId"]));
    const sourceKind = body["sourceKind"];
    if (!["chatMessage", "toolResult", "humanEntry", "derived"].includes(String(sourceKind))) {
      throw invalid();
    }
    const expected = body["expectedHeadVersion"];
    const memory = await dependencies.service.proposeMemory({
      recordId: identifier(body["recordId"]),
      provenance: {
        sourceKind: sourceKind as "chatMessage" | "toolResult" | "humanEntry" | "derived",
        sourceRef: identifier(body["sourceRef"]),
        derivedFrom: identifiers(body["derivedFrom"], 1_000, true),
      },
      content: boundedText(body["content"], 64 * 1024),
      ...(expected === undefined ? {} : { expectedHeadVersion: positiveInteger(expected) }),
      idempotencyKey: identifier(body["idempotencyKey"]),
    }, authority);
    await reply.code(201).send({ memory });
  });

  server.get("/phase3/memory/:recordId", async (request, reply) => {
    const params = object(request.params);
    const query = object(request.query);
    exactKeys(query, ["projectId"]);
    const authority = await authorize(request, dependencies, identifier(query["projectId"]));
    const memory = await dependencies.service.readMemory(
      identifier(params["recordId"]),
      authority,
    );
    if (memory === undefined) throw notFound();
    await reply.send({ memory });
  });

  // ADR-042 §7 / ADR-044 — curation preview. Separate from the commit so a human sees the
  // consequence before authorizing it, and so the preview can be shown without any
  // authority to change anything.
  server.post("/phase3/memory/:recordId/curation/preview", async (request, reply) => {
    const params = object(request.params);
    const body = object(request.body);
    exactOptionalKeys(body, ["projectId", "verb", "reason"], ["reason"]);
    const authority = await authorize(request, dependencies, identifier(body["projectId"]));
    const reason = body["reason"];
    const preview = await dependencies.service.previewCuration(
      {
        recordId: identifier(params["recordId"]),
        verb: curationVerb(body["verb"]),
        ...(reason === undefined ? {} : { reason: boundedText(reason, 4 * 1024) }),
      },
      authority,
    );
    await reply.send({ preview });
  });

  server.post("/phase3/memory/:recordId/curation", async (request, reply) => {
    const params = object(request.params);
    const body = object(request.body);
    exactOptionalKeys(
      body,
      ["projectId", "verb", "expectedHeadVersion", "idempotencyKey", "previewToken", "reason"],
      ["reason"],
    );
    const authority = await authorize(request, dependencies, identifier(body["projectId"]));
    const reason = body["reason"];
    const memory = await dependencies.service.curateMemory(
      {
        recordId: identifier(params["recordId"]),
        verb: curationVerb(body["verb"]),
        expectedHeadVersion: positiveInteger(body["expectedHeadVersion"]),
        idempotencyKey: identifier(body["idempotencyKey"]),
        previewToken: identifier(body["previewToken"]),
        ...(reason === undefined ? {} : { reason: boundedText(reason, 4 * 1024) }),
      },
      authority,
    );
    await reply.send({ memory });
  });
}

/**
 * A Project Chat append is an exact, idempotent message command. Concurrent
 * agent updates may advance the shared channel between the client's projection
 * read and its POST; rebasing that same append is mechanical delivery, not a
 * project-management decision (ADR-078 §7).
 */
async function postChannelMessageWithRetry(
  service: CollaborationService,
  command: Parameters<CollaborationService["postChannel"]>[0],
  authority: CollaborationAuthority,
  admitNewMessage?: () => void,
) {
  let expectedVersion = command.expectedVersion;
  for (let attempt = 1; attempt <= MAX_MESSAGE_APPEND_ATTEMPTS; attempt += 1) {
    try {
      return await service.postChannel(
        { ...command, expectedVersion },
        authority,
        admitNewMessage,
      );
    } catch (error) {
      if (!isChannelVersionConflict(error) || attempt === MAX_MESSAGE_APPEND_ATTEMPTS) {
        throw error;
      }
      const current = await service.readChannel(command.channelId, authority);
      if (current === undefined) throw error;
      expectedVersion = current.version;
    }
  }
  throw new Error("CHANNEL_APPEND_RETRY_EXHAUSTED");
}

/** Retry only recognized channel version conflicts; other delivery or authorization failures retain their cause. */
function isChannelVersionConflict(error: unknown): boolean {
  return (
    (error instanceof ChannelInvariantError &&
      error.message === "version mismatch") ||
    (error instanceof CollaborationServiceError &&
      error.message === "versionConflict")
  );
}

const CURATION_VERBS = [
  "verify",
  "contradict",
  "supersede",
  "promote",
  "redact",
  "declassify",
  "tombstone",
  "restore",
] as const;

/** Reject anything outside the closed verb set before it reaches the service. */
function curationVerb(value: unknown): (typeof CURATION_VERBS)[number] {
  const verb = String(value);
  if (!(CURATION_VERBS as readonly string[]).includes(verb)) throw invalid();
  return verb as (typeof CURATION_VERBS)[number];
}

/** Resolve project collaboration authority while concealing denied projects. */
async function authorize(
  request: FastifyRequest,
  dependencies: CollaborationRouteDependencies,
  projectId: string,
): Promise<CollaborationAuthority> {
  const decision = await dependencies.authorizer.authorize({
    tenantId: request.orchestraAuth.tenantId,
    subjectId: request.orchestraAuth.subjectId,
    projectId,
  });
  if (decision.status !== "authorized") throw notFound();
  return decision.authority;
}

/** Require object envelopes for channel, memory and curation commands. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Require the exact fields of a fixed channel or memory operation. */
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length ||
      actual.some((key, index) => key !== wanted[index])) throw invalid();
}

/** Require all nonoptional fields and reject options outside the route’s declared vocabulary. */
function exactOptionalKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  optional: readonly string[],
): void {
  const actual = Object.keys(value);
  if (actual.some((key) => !allowed.includes(key)) ||
      allowed.some((key) => !optional.includes(key) && !actual.includes(key))) {
    throw invalid();
  }
}

/** Validate bounded project/channel/memory coordinates, references and replay keys. */
function identifier(value: unknown): string {
  if (typeof value !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) throw invalid();
  return value;
}

/** Bound member, attachment and provenance lists; only explicitly allowed provenance lists may be empty. */
function identifiers(value: unknown, max: number, allowEmpty = false): readonly string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > max) {
    throw invalid();
  }
  return value.map(identifier);
}

/** Require an existing positive channel or memory version for conditional writes. */
function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw invalid();
  return value as number;
}

/** Preserve authored message/reason text after length and NUL checks. */
function boundedText(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max ||
      value.includes("\0")) throw invalid();
  return value;
}

/** Classify malformed collaboration or curation commands as HTTP 400. */
function invalid(): Error {
  return Object.assign(new Error("invalid collaboration request"), { statusCode: 400 });
}

/** Conceal missing or inaccessible channel/memory resources. */
function notFound(): Error {
  return Object.assign(new Error("resource not found"), { statusCode: 404 });
}
