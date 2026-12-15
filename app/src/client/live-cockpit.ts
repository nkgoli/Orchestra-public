/** Loopback cockpit transport, committed chat delivery and resumable SSE invalidations. The client reloads service truth instead of reconstructing it from events. */
import type { ChatImageGalleryEntry, ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { boundedArray,boundedString,identifier,object,positiveInteger,uniqueEventIds,validateAttachmentReference,validateChatHistoryWindow,validateCommittedEntry } from '@orchestra/schemas/wire/semantics';
import type {
ChatAttachmentReference,
ChatHistoryPage
} from "../core/chat-activity.js";
import { validateGitChangeReferences } from "@orchestra/schemas/wire/records";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { COCKPIT_SECTIONS, COCKPIT_HISTORY_VIEWS, parseCockpitViews, parseCockpitSnapshot, type CockpitDetailView } from "@orchestra/schemas/wire/views";
import { isRetryableServiceReadFailure, serviceRequestFailure, type ServiceRequestError } from "./service-request-error.js";
import { readResponseBytes, serviceRead } from "./service-read.js";

export type LiveCockpitCommand =
  | {
      readonly kind: "approvalDecision";
      readonly approvalId: string;
      readonly expectedVersion: number;
      readonly decision: "approve" | "deny" | "request_changes";
      readonly actionHash: string;
      readonly reasonRef?: { readonly type: string; readonly id: string; readonly version?: number };
      readonly changesRef?: { readonly type: string; readonly id: string; readonly version?: number };
      readonly idempotencyKey: string;
    }
  | {
      readonly kind: "attentionDecision";
      readonly attentionId: string;
      readonly expectedGeneration: number;
      readonly projectId: string;
      readonly authorizationGeneration: string;
      readonly decision: "approve" | "reject";
      readonly idempotencyKey: string;
    }
  | {
      readonly kind: "intervention";
      readonly verb:
        | "pause"
        | "resume"
        | "stop"
        | "retry"
        | "changePriority"
        | "changeBudget"
        | "reassign";
      readonly targetId: string;
      readonly expectedVersion: number;
      readonly idempotencyKey: string;
      readonly projectId: string;
      readonly authorizationGeneration: string;
    }
  | {
      readonly kind: "promotion";
      readonly sourceEventId: string;
      readonly sourceMessageId: string;
      readonly promotionKind: string;
      readonly idempotencyKey: string;
    }
  | {
      readonly kind: "desktopStop";
      readonly idempotencyKey: string;
    }
  | {
      readonly kind: "memoryPreview";
      readonly recordId: string;
      readonly expectedVersion: number;
      readonly verb: string;
      readonly projectId: string;
      readonly authorizationGeneration: string;
      readonly idempotencyKey: string;
    }
  | {
      readonly kind: "memoryCuration";
      readonly recordId: string;
      readonly expectedVersion: number;
      readonly verb: string;
      readonly actionHash: string;
      readonly eventPosition: string;
      readonly policyVersion: string;
      readonly projectId: string;
      readonly authorizationGeneration: string;
      readonly idempotencyKey: string;
    }
  | {
      readonly kind: "canvasAction";
      readonly actionId:
        | "openRequirement"
        | "reviewChangeImpact"
        | "openWorkItem"
        | "inspectEvidence"
        | "decideApproval"
        | "pauseRun"
        | "requestReplan";
      readonly targetId: string;
      readonly expectedVersion: number;
      readonly sourceCoordinate: string;
      readonly canvasPayloadHash: string;
      readonly projectId: string;
      readonly authorizationGeneration: string;
      readonly idempotencyKey: string;
    };

type FetchPort = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface FeedCursorCheckpointPort {
  read(projectId: string): string | undefined;
  write(projectId: string, cursor: string): void;
  clear(projectId: string): void;
}

export interface PostChannelMessageCommand {
  readonly mentions?: readonly import("../core/human-chat-command.js").AgentMention[];
  readonly humanCommand?: import("../core/human-chat-command.js").HumanChatCommand;
  readonly agentInput?: import("@orchestra/schemas/wire").AgentInputIntent;
  /** ADR-360 step 2: the design in view in Design mode; the service checks it against the project's designs. */
  readonly design?: import("@orchestra/schemas/wire").MessageDesignFocus;
  readonly journeyMode?: NonNullable<ProjectCockpitProjection["journeyMode"]>;
  readonly journeyKind?: NonNullable<ProjectCockpitProjection["journeyKind"]>;
  /** ADR-498: the running app's page in the Preview and the element pointed at in it. */
  readonly preview?: import("@orchestra/schemas/wire").MessagePreviewFocus;
  readonly projectId: string;
  readonly channelId: string;
  readonly expectedVersion: number;
  readonly content: string;
  readonly attachmentIds?: readonly string[];
  readonly idempotencyKey: string;
}

export type CockpitPerformanceObservation =
  | { readonly kind: "readTimeout"; readonly stage: "projection" | "feedConnect" | "feedHeartbeat" }
  | { readonly kind: "feedCatchup"; readonly invalidationCount: number }
  | {
      readonly kind: "projectionLoaded" | "openingChatLoaded";
      readonly durationMs: number;
      readonly responseBytes: number;
    }
  | {
      readonly kind: "invalidationBatch";
      readonly invalidationCount: number;
      readonly reloadCount: 0 | 1;
    }
  | {
      readonly kind: "feedConnection";
      readonly state: "initial" | "resumed" | "reconnected";
    };

export interface LiveCockpitClientOptions {
  readonly observePerformance?: (
    observation: CockpitPerformanceObservation,
  ) => void;
  readonly monotonicNow?: () => number;
}

/** Own authenticated cockpit reads, commands and invalidation replay; service projections remain authoritative. */
export class LiveCockpitClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: FetchPort;
  readonly #cursors: FeedCursorCheckpointPort;
  readonly #snapshotCursors = new Map<string, { readonly cursor: string; readonly sequence: number }>();
  // Keep only one in-memory wire snapshot. The parser returns a detached copy to the UI.
  #sections: { projectId: string; scope: string; tags: Record<string, string>; values: Record<string, unknown> } | undefined;
  #loadSequence = 0;
  #historySelector: "unknown" | "supported" | "legacy" = "unknown";
  readonly #observePerformance:
    | ((observation: CockpitPerformanceObservation) => void)
    | undefined;
  readonly #monotonicNow: () => number;

  /** Bind the loopback service, session and instance-scoped cursor store; inject timing and transport for tests. */
  constructor(
    bootstrap: ConnectionBootstrap,
    fetchPort: FetchPort = globalThis.fetch.bind(globalThis),
    cursorCheckpoints: FeedCursorCheckpointPort = browserCursorCheckpoints(
      bootstrap.instanceId,
    ),
    options: LiveCockpitClientOptions = {},
  ) {
    this.#base = validateLoopbackBase(bootstrap.serviceBaseUrl);
    if (
      bootstrap.sessionAuthorization.length < 16 ||
      bootstrap.sessionAuthorization.includes("\r") ||
      bootstrap.sessionAuthorization.includes("\n")
    ) {
      throw new Error("COCKPIT_BOOTSTRAP_INVALID");
    }
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchPort;
    this.#cursors = cursorCheckpoints;
    this.#observePerformance = options.observePerformance;
    this.#monotonicNow =
      options.monotonicNow ??
      globalThis.performance.now.bind(globalThis.performance);
  }

  /** Fetch and validate the requested projection views, reporting only elapsed time and response size. */
  async load(
    projectId: string | undefined,
    signal?: AbortSignal,
    views?: readonly CockpitDetailView[],
  ): Promise<ProjectCockpitProjection> {
    return await serviceRead(readSignal => this.#load(projectId, readSignal, views), "COCKPIT_TRANSPORT_FAILED", signal,
      () => this.#recordPerformance({ kind: "readTimeout", stage: "projection" }));
  }

  /** Keep the snapshot cursor tied to the exact successful, uncancelled read. */
  async #load(
    projectId: string | undefined,
    signal: AbortSignal,
    views?: readonly CockpitDetailView[],
  ): Promise<ProjectCockpitProjection> {
    const startedAt = this.#monotonicNow();
    const sequence = ++this.#loadSequence;
    const url = new URL("/client/cockpit", this.#base);
    if (views !== undefined) {
      const selected = parseCockpitViews(views);
      url.searchParams.set("views", selected.filter(view => !COCKPIT_HISTORY_VIEWS.includes(view)).join(","));
      if (this.#historySelector !== "legacy") {
        url.searchParams.set("history", selected.filter(view => COCKPIT_HISTORY_VIEWS.includes(view)).join(","));
      }
    }
    if (projectId !== undefined) {
      url.searchParams.set("projectId", identifier(projectId));
    }
    const base = this.#sections?.projectId === projectId ? this.#sections : undefined;
    if (!base) this.#sections = undefined;
    const read = () => this.#fetch(url, {
      method: "GET",
      headers: { ...this.#headers(), ...(base ? { "X-Orchestra-Cockpit-Sections": Object.values(base.tags).join(",") } : {}) },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    }).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      throw new Error("COCKPIT_TRANSPORT_FAILED", { cause: error });
    });
    let response = await read();
    if (url.searchParams.has("history")) {
      if (response.status === 400 && this.#historySelector === "unknown") {
        // Previous services reject unknown query keys. Retry this read with the original view contract.
        void response.body?.cancel().catch(() => undefined);
        url.searchParams.delete("history");
        response = await read();
        if (response.ok) this.#historySelector = "legacy";
      } else if (response.ok) {
        this.#historySelector = "supported";
      }
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, "COCKPIT_PROJECTION_UNAVAILABLE");
    }
    const { value, responseBytes } = await boundedJsonWithSize(response, signal).catch((error: unknown) => {
      if (signal?.aborted || !(error instanceof TypeError)) throw error;
      throw new Error("COCKPIT_TRANSPORT_FAILED", { cause: error });
    });
    const envelope = object(value, "COCKPIT_PROJECTION_INVALID");
    positiveInteger(envelope["version"], "COCKPIT_PROJECTION_INVALID");
    signal.throwIfAborted();
    const raw = object(envelope["projection"], "COCKPIT_PROJECTION_INVALID");
    const scope = JSON.stringify(raw["scope"]);
    const values: Record<string, unknown> = {};
    const tags: Record<string, string> = {};
    if (envelope["sectionTags"] !== undefined) {
      for (const [field, tag] of Object.entries(object(envelope["sectionTags"], "COCKPIT_PROJECTION_INVALID"))) {
        if (!COCKPIT_SECTIONS.includes(field) || typeof tag !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(tag)) {
          throw new Error("COCKPIT_PROJECTION_INVALID");
        }
        if (raw[field] === undefined) {
          if (!base || base.scope !== scope || base.tags[field] !== tag || raw["loadedProjectId"] !== base.projectId) {
            this.#sections = undefined;
            throw new Error("COCKPIT_PROJECTION_INVALID");
          }
          raw[field] = base.values[field];
        }
        tags[field] = tag;
        values[field] = raw[field];
      }
    }
    // Revalidate the complete result including references across changed and retained sections.
    const projection = await parseCockpitSnapshot(raw, signal);
    // ADR-301: the service captures this cursor before assembling the snapshot.
    // Starting here avoids historical replay while retaining concurrent changes.
    const cursor = envelope["feedCursor"];
    if (cursor !== undefined && (typeof cursor !== "string" || validCursor(cursor) === undefined)) {
      throw new Error("COCKPIT_PROJECTION_INVALID");
    }
    if (sequence === this.#loadSequence && !signal.aborted) {
      this.#sections = Object.keys(tags).length ? { projectId: projection.loadedProjectId, scope, tags, values } : undefined;
    }
    if (!signal?.aborted && typeof cursor === "string" &&
        sequence > (this.#snapshotCursors.get(projection.loadedProjectId)?.sequence ?? 0)) {
      this.#snapshotCursors.set(projection.loadedProjectId, { cursor, sequence });
    }
    this.#recordPerformance({
      kind: "projectionLoaded",
      durationMs: boundedDuration(this.#monotonicNow() - startedAt),
      responseBytes,
    });
    return projection;
  }

  /** Read the preceding committed chat page, or the newest without a cursor (ADR-375), and validate its identities, attachments and Git references. */
  async loadHistory(
    projectId: string,
    channelId: string,
    before?: string,
    signal?: AbortSignal,
  ): Promise<ChatHistoryPage> {
    const url = new URL("/client/cockpit/history", this.#base);
    url.searchParams.set("projectId", identifier(projectId));
    url.searchParams.set("channelId", identifier(channelId));
    if (before !== undefined) url.searchParams.set("before", identifier(before));
    url.searchParams.set("limit", "200");
    return this.#readHistoryPage(url, signal);
  }

  /** Read the latest human/Agent conversation independently of Task and runtime projections. */
  async loadOpeningChat(projectId: string, signal?: AbortSignal): Promise<ChatHistoryPage> {
    const url = new URL("/client/cockpit/history", this.#base);
    url.searchParams.set("projectId", identifier(projectId));
    url.searchParams.set("view", "opening");
    return this.#readHistoryPage(url, signal, projectId);
  }

  async #readHistoryPage(url: URL, signal?: AbortSignal, openingProjectId?: string): Promise<ChatHistoryPage> {
    const startedAt = openingProjectId === undefined ? undefined : this.#monotonicNow();
    const response = await this.#fetch(url, {
      method: "GET",
      headers: this.#headers(),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    const { value, responseBytes } = await boundedJsonWithSize(response, signal);
    if (!response.ok) {
      throw serviceRequestFailure(response, "COCKPIT_HISTORY_UNAVAILABLE");
    }
    const envelope = object(value, "COCKPIT_HISTORY_INVALID");
    if (openingProjectId !== undefined && envelope["projectId"] !== openingProjectId) {
      throw new Error("COCKPIT_HISTORY_INVALID");
    }
    // One source message can be followed by one separately committed Manager-failure entry.
    const messages = boundedArray(envelope["messages"], 400);
    uniqueEventIds(messages);
    for (const message of messages) validateCommittedEntry(message);
    if (envelope["gitChanges"] !== undefined) validateGitChangeReferences(envelope["gitChanges"]);
    if (envelope["gitChangesTruncated"] !== undefined && typeof envelope["gitChangesTruncated"] !== "boolean") {
      throw new Error("COCKPIT_HISTORY_INVALID");
    }
    const history = validateChatHistoryWindow(envelope["history"], "COCKPIT_HISTORY_INVALID");
    let controls: ChatHistoryPage["controls"];
    if (openingProjectId !== undefined && envelope["controls"] !== undefined) {
      const control = object(envelope["controls"], "COCKPIT_HISTORY_INVALID");
      const state = control["state"];
      if (state !== "ready" && state !== "waiting" && state !== "resume") throw new Error("COCKPIT_HISTORY_INVALID");
      controls = { state, authorizationGeneration: identifier(control["authorizationGeneration"]), channelId: identifier(control["channelId"]),
        channelVersion: positiveInteger(control["channelVersion"], "COCKPIT_HISTORY_INVALID") };
    }
    signal?.throwIfAborted();
    if (startedAt !== undefined) {
      this.#recordPerformance({ kind: "openingChatLoaded", durationMs: boundedDuration(this.#monotonicNow() - startedAt), responseBytes });
    }
    return {
      ...(envelope["gitChanges"] === undefined ? {} : { gitChanges: envelope["gitChanges"] as NonNullable<ChatHistoryPage["gitChanges"]> }),
      ...(envelope["gitChangesTruncated"] === undefined ? {} : { gitChangesTruncated: envelope["gitChangesTruncated"] as boolean }),
      ...(controls === undefined ? {} : { controls }),
      messages: messages as unknown as ChatHistoryPage["messages"],
      history,
    };
  }

  /** Return the accepted command identity; acceptance does not assert that the requested effect has completed. */
  async dispatch(
    command: LiveCockpitCommand,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.#fetch(
      new URL("/client/cockpit/commands", this.#base),
      {
        method: "POST",
        headers: {
          ...this.#headers(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(command),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal,
      },
    );
    const value = await boundedJson(response);
    if (!response.ok) {
      throw serviceRequestFailure(response, "COCKPIT_COMMAND_REFUSED");
    }
    const envelope = object(value, "COCKPIT_COMMAND_INVALID_RESPONSE");
    if (envelope["accepted"] !== true) {
      throw new Error("COCKPIT_COMMAND_INVALID_RESPONSE");
    }
    return identifier(envelope["commandId"]);
  }

  /** Check only the authenticated project room after a lost acknowledgement.
   * CollaborationService derives this message ID from the exact append key.
   * A missing ID (including retired history) never proves the write failed. */
  async confirmMessageReceipt(command: PostChannelMessageCommand, generation: string) {
    return serviceRead(async signal => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("channel-message:" + command.idempotencyKey));
      const messageId = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      const { messages, controls } = await this.loadOpeningChat(command.projectId, signal);
      if (controls?.authorizationGeneration !== generation || controls.channelId !== command.channelId ||
          !messages.some(entry => entry.kind === "message" && entry.author.kind === "human" &&
            entry.channelId === command.channelId && entry.messageId === messageId)) return undefined;
      return { messageId, version: controls.channelVersion };
    }, "COCKPIT_TRANSPORT_FAILED", AbortSignal.timeout(2_000)).catch(() => undefined);
  }

  /** Preserve the version-only API while sharing one authoritative send with receipt callers. */
  async postMessage(
    command: PostChannelMessageCommand,
    signal?: AbortSignal,
  ): Promise<number> {
    return (await this.postMessageReceipt(command, signal)).version;
  }

  /** Return only committed message identity and version; the channel history remains service-owned. */
  async postMessageReceipt(
    command: PostChannelMessageCommand,
    signal?: AbortSignal,
  ): Promise<{ readonly version: number; readonly messageId?: string }> {
    const channelId = identifier(command.channelId);
    const response = await this.#fetch(
      new URL(
        `/phase3/channels/${encodeURIComponent(channelId)}/messages`,
        this.#base,
      ),
      {
        method: "POST",
        headers: {
          ...this.#headers(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          projectId: identifier(command.projectId),
          expectedVersion: positiveInteger(
            command.expectedVersion,
            "COCKPIT_MESSAGE_INVALID",
          ),
          ...(command.mentions === undefined ? {} : { mentions: command.mentions }),
          ...(command.humanCommand === undefined ? {} : { humanCommand: command.humanCommand }),
          ...(command.agentInput === undefined ? {} : { agentInput: command.agentInput }),
          ...(command.design === undefined ? {} : { design: command.design }),
          ...(command.journeyMode === undefined ? {} : { journeyMode: command.journeyMode }),
          ...(command.journeyKind === undefined ? {} : { journeyKind: command.journeyKind }),
          ...(command.preview === undefined ? {} : { preview: command.preview }),
          ...(command.content.length === 0
            ? {}
            : {
                content: boundedString(
                  command.content,
                  64 * 1024,
                  "COCKPIT_MESSAGE_INVALID",
                ),
              }),
          ...(command.attachmentIds === undefined
            ? {}
            : {
                attachmentIds: command.attachmentIds.map((value) =>
                  identifier(value)
                ),
              }),
          idempotencyKey: identifier(command.idempotencyKey),
        }),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal,
      },
    );
    const { value } = await boundedJsonWithSize(response, signal);
    if (!response.ok) {
      if (response.status === 409 && typeof value === "object" && value !== null) {
        const code = (value as Record<string, unknown>)["code"];
        if (code === "PROJECT_ACTIVATION_PENDING" || code === "PROJECT_PAUSED_RESUME_REQUIRED") {
          throw serviceRequestFailure(response, code);
        }
      }
      throw serviceRequestFailure(response, "COCKPIT_MESSAGE_REFUSED");
    }
    const envelope = object(value, "COCKPIT_MESSAGE_INVALID_RESPONSE");
    const channel = object(
      envelope["channel"],
      "COCKPIT_MESSAGE_INVALID_RESPONSE",
    );
    if (identifier(channel["channelId"]) !== channelId) {
      throw new Error("COCKPIT_MESSAGE_INVALID_RESPONSE");
    }
    const version = positiveInteger(
      channel["version"],
      "COCKPIT_MESSAGE_INVALID_RESPONSE",
    );
    const messages = channel["messages"];
    if (messages === undefined) return { version };
    if (!Array.isArray(messages)) throw new Error("COCKPIT_MESSAGE_INVALID_RESPONSE");
    const last = messages.at(-1);
    const messageId = last === undefined ? undefined : identifier(
      object(last, "COCKPIT_MESSAGE_INVALID_RESPONSE")["messageId"],
    );
    return { version, ...(messageId === undefined ? {} : { messageId }) };
  }

  /** Upload a nonempty file within the service's attachment size (30 MiB by default) under the caller’s command identity and validate the stored reference. */
  async uploadChatAttachment(
    projectId: string,
    file: File,
    idempotencyKey: string,
    signal?: AbortSignal,
    maxBytes: number = DEFAULT_ATTACHMENT_BYTES,
  ): Promise<ChatAttachmentReference> {
    if (file.size <= 0 || file.size > maxBytes) {
      throw new Error("COCKPIT_ATTACHMENT_SIZE_INVALID");
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const response = await this.#fetch(
      new URL(
        `/projects/${encodeURIComponent(identifier(projectId))}/chat-attachments`,
        this.#base,
      ),
      {
        method: "POST",
        headers: {
          ...this.#headers(),
          "Content-Type": "application/octet-stream",
          "X-Orchestra-File-Name": encodeURIComponent(file.name),
          "X-Orchestra-Declared-Media-Type": file.type || "application/octet-stream",
          "X-Orchestra-Idempotency-Key": identifier(idempotencyKey),
        },
        body: bytes,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal,
      },
    );
    const value = await boundedJson(response);
    if (!response.ok) {
      throw serviceRequestFailure(response, "COCKPIT_ATTACHMENT_REFUSED");
    }
    const attachment = object(
      object(value, "COCKPIT_ATTACHMENT_INVALID_RESPONSE")["attachment"],
      "COCKPIT_ATTACHMENT_INVALID_RESPONSE",
    );
    return validateAttachmentReference(attachment);
  }

  /** Load supported small images only when response type and byte count match the attachment reference. */
  async loadChatAttachmentPreview(
    projectId: string,
    attachment: ChatAttachmentReference,
    signal?: AbortSignal,
  ): Promise<Blob | undefined> {
    const mediaType = attachment.detectedMediaType.toLowerCase();
    if (
      !PREVIEWABLE_IMAGE_MEDIA_TYPES.has(mediaType) ||
      attachment.byteLength > MAX_ATTACHMENT_PREVIEW_BYTES
    ) {
      return undefined;
    }
    return this.#loadImage(
      `/projects/${encodeURIComponent(identifier(projectId))}/chat-attachments/${encodeURIComponent(identifier(attachment.attachmentId))}/preview`,
      signal,
      mediaType,
      attachment.byteLength,
    );
  }

  /** ADR-350: load a screenshot kept from an agent's browser test; one that was not kept is undefined. */
  async loadEvidenceImage(projectId: string, sha256: string, signal?: AbortSignal): Promise<Blob | undefined> {
    if (!/^[a-f0-9]{64}$/u.test(sha256)) return undefined;
    return this.#loadImage(`/projects/${encodeURIComponent(identifier(projectId))}/evidence/${sha256}`, signal);
  }

  /** Accept only a supported image response, of the expected type and size when known, whose bytes match its declared length. */
  async #loadImage(path: string, signal?: AbortSignal, mediaType?: string, byteLength?: number): Promise<Blob | undefined> {
    const response = await this.#fetch(new URL(path, this.#base), {
      method: "GET",
      headers: this.#headers(),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    if ([404, 413, 415].includes(response.status)) return undefined;
    if (!response.ok) {
      throw serviceRequestFailure(response, "COCKPIT_ATTACHMENT_PREVIEW_REFUSED");
    }
    const responseMediaType = response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() ?? "";
    const declaredLength = Number(response.headers.get("content-length") ?? "0");
    if (
      !PREVIEWABLE_IMAGE_MEDIA_TYPES.has(responseMediaType) ||
      (mediaType !== undefined && responseMediaType !== mediaType) ||
      (byteLength !== undefined && declaredLength !== byteLength) ||
      declaredLength > MAX_ATTACHMENT_PREVIEW_BYTES
    ) {
      throw new Error("COCKPIT_ATTACHMENT_PREVIEW_INVALID_RESPONSE");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== declaredLength) {
      throw new Error("COCKPIT_ATTACHMENT_PREVIEW_INVALID_RESPONSE");
    }
    return new Blob([bytes], { type: responseMediaType });
  }

  /** Read one generated image through the project-authorized chunk route; no workspace path or external URL is accepted. */
  async loadChatImage(projectId: string, image: ChatImageGalleryEntry, signal?: AbortSignal): Promise<Blob> {
    const { loadLocalChatImage } = await import("./chat-images.js");
    return loadLocalChatImage(projectId, image, this.#base, this.#fetch, this.#headers(), signal);
  }

  /** Batch invalidations and checkpoint only after reload. Temporary HTTP refusals back off; transport/session failures reach bootstrap recovery. */
  async watch(
    projectId: string,
    onInvalidated: (views?: readonly string[]) => Promise<void | boolean>,
    signal: AbortSignal,
    onUnavailable?: (error: ServiceRequestError) => void,
  ): Promise<void> {
    let after = this.#snapshotCursors.get(projectId)?.cursor ?? validCursor(this.#cursors.read(projectId));
    let connectionCount = 0;
    let retryDelay = 1_000;
    let recovering = false;
    while (!signal.aborted) {
      const url = new URL(
        `/projects/${encodeURIComponent(identifier(projectId))}/events`,
        this.#base,
      );
      url.searchParams.set("view", "cockpit-v1");
      if (after !== undefined) url.searchParams.set("after", after);
      const response = await serviceRead(readSignal => this.#fetch(url, {
        method: "GET",
        headers: {
          ...this.#headers(),
          Accept: "text/event-stream",
        },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: readSignal,
      }), "COCKPIT_TRANSPORT_FAILED", signal,
        () => this.#recordPerformance({ kind: "readTimeout", stage: "feedConnect" })).catch((error: unknown) => {
        if (signal.aborted) throw error;
        throw new Error("COCKPIT_TRANSPORT_FAILED", { cause: error });
      });
      if (!response.ok || response.body === null) {
        const error = serviceRequestFailure(response, "COCKPIT_FEED_UNAVAILABLE");
        void response.body?.cancel().catch(() => undefined);
        if (signal.aborted) return;
        if (!isRetryableServiceReadFailure(error)) throw error;
        onUnavailable?.(error);
        recovering = true;
        await abortableDelay(Math.max(retryDelay, error.retryAfterMs ?? 0), signal);
        retryDelay = Math.min(retryDelay * 2, 10_000);
        continue;
      }
      if (connectionCount < 2) {
        // One start/resume record and at most one reconnect record make the causal
        // transition visible without turning a flapping connection into a log storm.
        this.#recordPerformance({
          kind: "feedConnection",
          state:
            connectionCount > 0
              ? "reconnected"
              : after === undefined
                ? "initial"
                : "resumed",
        });
      }
      connectionCount += 1;
      const parser = new InvalidationSseParser();
      const reader = response.body.getReader();
      let closed = false;
      let refreshedCursor = false;
      try {
        if (recovering) {
          this.#sections = undefined;
          // Refresh even if no new event arrives after the connection recovers.
          await onInvalidated();
          recovering = false;
        }
        retryDelay = 1_000;
        let pendingRead: ReturnType<typeof reader.read> | undefined;
        while (!signal.aborted) {
          const result = await serviceRead(async readSignal => {
            const cancel = (): void => { void reader.cancel().catch(() => undefined); };
            readSignal.addEventListener("abort", cancel, { once: true });
            try {
              const next = pendingRead ?? reader.read();
              pendingRead = undefined;
              return await next;
            }
            finally { readSignal.removeEventListener("abort", cancel); }
          }, "COCKPIT_TRANSPORT_FAILED", signal,
            () => this.#recordPerformance({ kind: "readTimeout", stage: "feedHeartbeat" })).catch((error: unknown) => {
            if (signal.aborted) throw error;
            throw new Error("COCKPIT_TRANSPORT_FAILED", { cause: error });
          });
          if (result.done) break;
          const invalidations: Exclude<
            InvalidationFrame,
            { readonly kind: "closed" }
          >[] = [];
          // Drain only bytes already queued by the browser. Never wait for the next
          // event to show a permission or refresh a quiet project. One outstanding
          // read carries over to the normal heartbeat and cancellation path.
          let bytes = 0;
          let chunk = result.value;
          for (let chunks = 1; ; chunks++) {
            bytes += chunk.byteLength;
            for (const frame of parser.push(chunk)) {
              if (frame.kind === "closed") {
                this.#cursors.clear(projectId);
                this.#snapshotCursors.delete(projectId);
                closed = true;
                break;
              }
              invalidations.push(frame);
            }
            if (closed || signal.aborted || chunks >= 32 || bytes >= 256 * 1024) break;
            pendingRead = reader.read();
            // If lookahead fails, apply the complete frames first. The retained
            // promise reports its error through the normal transport handler.
            const next = await Promise.race([pendingRead, Promise.resolve(undefined)]).catch(() => undefined);
            if (next === undefined || next.done) break;
            pendingRead = undefined;
            chunk = next.value;
          }
          if (signal.aborted) return;
          if (invalidations.some(frame => frame.kind === "resync")) this.#snapshotCursors.delete(projectId);
          if (invalidations.length > 0) {
            // A browser read may contain thousands of independently bounded SSE
            // frames. They all mean "the projection changed", so one authoritative
            // reload at the last frame boundary is sufficient and avoids turning
            // ordinary catch-up into one HTTP read per historical event.
            const scoped = invalidations.every(frame => frame.kind === "committed" && frame.views !== undefined);
            const changedViews = scoped ? [...new Set(invalidations.flatMap(frame => frame.kind === "committed" ? frame.views ?? [] : []))] : undefined;
            if (!scoped) this.#sections = undefined;
            const priorSnapshot = this.#snapshotCursors.get(projectId);
            const reloaded = await onInvalidated(changedViews);
            if (signal.aborted && reloaded === false) return;
            this.#recordPerformance({
              kind: "invalidationBatch",
              invalidationCount: invalidations.length,
              reloadCount: reloaded === false ? 0 : 1,
            });
            const snapshot = this.#snapshotCursors.get(projectId);
            const lastCommitted = invalidations.findLast(frame => frame.kind === "committed");
            // Cursors use fresh encryption nonces. Inequality alone is not
            // evidence of replay: every connection's projection-only refresh
            // must stay on its stream rather than reconnecting forever at idle.
            const replayBoundary = lastCommitted !== undefined || invalidations.some(frame => frame.kind === "resync");
            if (!closed && replayBoundary && reloaded !== false && snapshot !== undefined && snapshot !== priorSnapshot &&
                snapshot.cursor !== (lastCommitted?.kind === "committed" ? lastCommitted.id : after)) {
              // The snapshot covers the backlog up to its captured cursor. Drop this
              // old network stream and follow changes from that boundary, including
              // commits racing snapshot assembly. Never order opaque cursor values.
              after = snapshot.cursor;
              this.#cursors.write(projectId, after);
              this.#recordPerformance({ kind: "feedCatchup", invalidationCount: invalidations.length });
              refreshedCursor = true;
              break;
            }
          }
          if (closed) break;
          // One durable cursor write per successful batch. Ephemeral notices
          // never advance the cursor, and a failed reload can replay the batch.
          const boundary = invalidations.findLast(frame => frame.kind === "committed" || frame.kind === "resync");
          if (boundary?.kind === "committed") {
            after = boundary.id;
            this.#cursors.write(projectId, after);
          } else if (boundary?.kind === "resync") {
            after = this.#snapshotCursors.get(projectId)?.cursor;
            this.#cursors.clear(projectId);
          }
        }
      } finally {
        // A broken transport must not hold reconnection behind its cleanup promise.
        void reader.cancel().catch(() => undefined);
      }
      if (signal.aborted) return;
      if (closed) throw new Error("COCKPIT_FEED_CLOSED");
      if (!refreshedCursor) await abortableDelay(250, signal);
    }
  }

  /** Use the bootstrap session header rather than browser cookies for service authority. */
  #headers(): Record<string, string> {
    return {
      Accept: "application/json",
      "X-Orchestra-Session": this.#session,
    };
  }

  /** Keep observer failures from changing command or projection outcomes. */
  #recordPerformance(observation: CockpitPerformanceObservation): void {
    try {
      this.#observePerformance?.(observation);
    } catch {
      // Telemetry is evidence about the path, never part of the path's authority.
    }
  }
}

/** Namespace cursors by service instance and project; persistence is an optional cache with an authoritative in-memory fallback. */
function browserCursorCheckpoints(
  instanceId: string,
): FeedCursorCheckpointPort {
  const prefix = `orchestra.feed.${identifier(instanceId)}.`;
  let storage: Storage | undefined;
  try { storage = globalThis.localStorage; } catch { /* A blocked storage getter must not prevent a feed connection. */ }
  const fallback = new Map<string, string>();
  return {

    /** Read the last saved cursor for this instance and project. */
    read(projectId) {
      const key = `${prefix}${identifier(projectId)}`;
      if (fallback.has(key)) return fallback.get(key);
      try {
        const value = storage?.getItem(key) ?? undefined;
        if (value !== undefined) fallback.set(key, value);
        return value;
      } catch { storage = undefined; return undefined; }
    },

    /** Validate the opaque cursor before persisting it for a later watch connection. */
    write(projectId, cursor) {
      const key = `${prefix}${identifier(projectId)}`;
      const value = validCursor(cursor);
      if (value === undefined) throw new Error("COCKPIT_SSE_INVALID");
      fallback.set(key, value);
      try { storage?.setItem(key, value); } catch { storage = undefined; }
    },

    /** Forget replay position when the service requires resynchronization or closes the stream. */
    clear(projectId) {
      const key = `${prefix}${identifier(projectId)}`;
      fallback.delete(key);
      // Disable failed persistence so an old stored cursor cannot reappear after a clear.
      try { storage?.removeItem(key); } catch { storage = undefined; }
    },
  };
}

/** Reject empty, oversized or multiline cursors before reuse in a feed request. */
function validCursor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (
    value.length === 0 ||
    value.length > 8_192 ||
    value.includes("\r") ||
    value.includes("\n")
  ) {
    return undefined;
  }
  return value;
}

type InvalidationFrame =
  | { readonly kind: "committed"; readonly id: string; readonly views?: readonly string[] }
  | { readonly kind: "projection" }
  | { readonly kind: "resync" }
  | { readonly kind: "closed" };

// ADR-022's committed feed accepts frames up to 256 KiB. The desktop consumes
// that same wire contract even though it only uses committed frames as
// invalidations, so a smaller client-only limit would disconnect valid replay.
const MAX_SSE_FRAME_BYTES = 256 * 1024;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;
/** Decode complete UTF-8 SSE frames across arbitrary stream chunks while retaining an unfinished suffix. */
class InvalidationSseParser {
  #bytes = new Uint8Array(4_096);
  #start = 0;
  #end = 0;
  #scanOffset = 0;
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });

  /** Extract complete bounded frames and retain delimiter lookbehind for the next chunk. */
  push(chunk: Uint8Array): readonly InvalidationFrame[] {
    this.#append(chunk);
    const frames: InvalidationFrame[] = [];
    for (;;) {
      const delimiter = findSseDelimiter(
        this.#bytes,
        this.#scanOffset,
        this.#end,
      );
      if (delimiter === undefined) {
        this.#scanOffset = Math.max(this.#start, this.#end - 3);
        break;
      }
      if (delimiter.index - this.#start > MAX_SSE_FRAME_BYTES) {
        throw new Error("COCKPIT_SSE_FRAME_LIMIT");
      }
      const raw = this.#decoder.decode(
        this.#bytes.subarray(this.#start, delimiter.index),
      );
      this.#start = delimiter.index + delimiter.length;
      this.#scanOffset = this.#start;
      const frame = parseInvalidationFrame(raw);
      if (frame !== undefined) frames.push(frame);
    }
    // Bound only the unfinished frame. A single ReadableStream chunk is allowed
    // to contain any number of complete, individually bounded frames.
    if (this.#end - this.#start > MAX_SSE_BUFFER_BYTES) {
      throw new Error("COCKPIT_SSE_BUFFER_LIMIT");
    }
    if (this.#start === this.#end) {
      this.#start = 0;
      this.#end = 0;
      this.#scanOffset = 0;
    }
    return frames;
  }

  /** Compact consumed bytes before growing the buffer, preserving the unfinished frame and scan position. */
  #append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const pending = this.#end - this.#start;
    const required = pending + chunk.byteLength;
    if (this.#start > 0 && this.#end + chunk.byteLength > this.#bytes.byteLength) {
      this.#bytes.copyWithin(0, this.#start, this.#end);
      this.#scanOffset -= this.#start;
      this.#end = pending;
      this.#start = 0;
    }
    if (this.#end + chunk.byteLength > this.#bytes.byteLength) {
      let capacity = this.#bytes.byteLength;
      while (capacity < required) capacity *= 2;
      const grown = new Uint8Array(capacity);
      grown.set(this.#bytes.subarray(this.#start, this.#end));
      this.#scanOffset -= this.#start;
      this.#end = pending;
      this.#start = 0;
      this.#bytes = grown;
    }
    this.#bytes.set(chunk, this.#end);
    this.#end += chunk.byteLength;
  }
}

/** Find either LF or CRLF blank-line framing without decoding an incomplete UTF-8 payload. */
function findSseDelimiter(
  bytes: Uint8Array,
  start: number,
  end: number,
): { readonly index: number; readonly length: number } | undefined {
  for (let index = start; index < end - 1; index += 1) {
    if (bytes[index] === 0x0a && bytes[index + 1] === 0x0a) {
      return { index, length: 2 };
    }
    if (
      index + 3 < end &&
      bytes[index] === 0x0d &&
      bytes[index + 1] === 0x0a &&
      bytes[index + 2] === 0x0d &&
      bytes[index + 3] === 0x0a
    ) {
      return { index, length: 4 };
    }
  }
  return undefined;
}

/** Extract replay and invalidation metadata; validate scoped view lists and ignore unrelated event types. */
function parseInvalidationFrame(raw: string): InvalidationFrame | undefined {
  let event = "message";
  let id: string | undefined;
  for (const line of raw.split(/\r?\n/u)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("id:")) id = line.slice(3).trim();
  }
  if (event === "committed" || event === "cockpit_invalidated") {
    if (id === undefined || id.length === 0 || id.length > 8_192) {
      throw new Error("COCKPIT_SSE_INVALID");
    }
    if (event === "cockpit_invalidated") {
      const data = object(JSON.parse(raw.split(/\r?\n/u).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n")), "COCKPIT_SSE_INVALID");
      if (data.version !== 1 || !Array.isArray(data.views) || data.views.length > 4 ||
        data.views.some(view => !["summary", "memory", "review", "output"].includes(view))) throw new Error("COCKPIT_SSE_INVALID");
      return { kind: "committed", id, views: data.views };
    }
    return { kind: "committed", id };
  }
  if (event === "resync_required") return { kind: "resync" };
  if (event === "projection_invalidated") return { kind: "projection" };
  if (event === "stream_closed") return { kind: "closed" };
  return undefined;
}

/** Wait between clean reconnects, resolving promptly when the watch is cancelled. */
async function abortableDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(finish, milliseconds);

    const onAbort = (): void => finish();

    /** Release both timer and abort listener whichever completes the delay first. */
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * ADR-375: the largest response read from the local service, a memory guard only. The service keeps the
 * project view below it (limits.json `projectViewMegabytes`, at most 24 MiB) by shortening messages.
 */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** ADR-327: the service names the attachment size in the projection; this is its default. */
const DEFAULT_ATTACHMENT_BYTES = 30 * 1024 * 1024;
/** ADR-327: the service applies the human's preview size; this caps a response at the largest one a person can set. */
const MAX_ATTACHMENT_PREVIEW_BYTES = 64 * 1024 * 1024;
const PREVIEWABLE_IMAGE_MEDIA_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const MAX_DIAGNOSTIC_DURATION_MS = 10 * 60 * 1_000;

/** Decode cockpit JSON with the shared declared-size and buffered-body checks. */
export async function boundedJson(response: Response): Promise<unknown> {
  return (await boundedJsonWithSize(response)).value;
}

/** Reject excessive declared sizes before buffering, then check actual bytes and normalize malformed JSON errors. */
async function boundedJsonWithSize(
  response: Response,
  signal?: AbortSignal,
): Promise<{ readonly value: unknown; readonly responseBytes: number }> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (
    !Number.isSafeInteger(declared) ||
    declared < 0 ||
    declared > MAX_RESPONSE_BYTES
  ) {
    throw new Error("COCKPIT_RESPONSE_TOO_LARGE");
  }
  const bytes = await readResponseBytes(response, MAX_RESPONSE_BYTES, "COCKPIT_RESPONSE_TOO_LARGE", signal);
  if (bytes.byteLength > MAX_RESPONSE_BYTES) {
    throw new Error("COCKPIT_RESPONSE_TOO_LARGE");
  }
  try {
    return {
      value: JSON.parse(new TextDecoder().decode(bytes)) as unknown,
      responseBytes: bytes.byteLength,
    };
  } catch {
    throw new Error("COCKPIT_RESPONSE_INVALID");
  }
}

/** Clamp diagnostic timings to a finite nonnegative ten-minute range. */
function boundedDuration(value: number): number {
  if (!Number.isFinite(value)) return MAX_DIAGNOSTIC_DURATION_MS;
  return Math.min(
    MAX_DIAGNOSTIC_DURATION_MS,
    Math.max(0, Math.round(value)),
  );
}

/** Require credential-free IPv4 loopback HTTP with no query or fragment before using bootstrap authority. */
export function validateLoopbackBase(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("COCKPIT_BOOTSTRAP_INVALID");
  }
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("COCKPIT_BOOTSTRAP_INVALID");
  }
  return url;
}
