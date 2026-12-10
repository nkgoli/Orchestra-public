/** Provider-neutral AgentBackend contracts bind runtime observations to an exact Task attempt, session and input receipt. */
import {
  validateAgentTaskManifest,
  validateAgentTaskResultEvidenceEnvelope,
  type AgentTaskManifest,
  type AgentTaskResultEvidence,
} from "./agent-task-evidence.js";
import { ADJUSTABLE_LIMITS } from "./adjustable-limits.js";

export const AGENT_BACKEND_PROTOCOL_VERSION = "orchestra.agent-backend.v1";
export const AGENT_CAPABILITY_ADMISSION_VERSION =
  "orchestra.agent-capability-admission.v1";

/** Separates executor families for capability validation without selecting a provider or model. */
export type AgentRuntimeFamily =
  | "nativeCodingAgent"
  | "externalHarness"
  | "localModel";

/** Operations supported by the common backend boundary and recorded in typed failures. */
export type AgentBackendOperation =
  | "health"
  | "capabilities"
  | "start"
  | "send"
  | "events"
  | "cancel"
  | "resume"
  | "close";

/** Stable transport/runtime failure categories; retry policy also considers the operation and retryable flag. */
export type AgentBackendErrorCode =
  | "BACKEND_UNAVAILABLE"
  | "AUTHENTICATION_REQUIRED"
  | "CAPABILITY_UNSUPPORTED"
  | "INVALID_REQUEST"
  | "SESSION_NOT_FOUND"
  | "SESSION_BUSY"
  | "SESSION_CLOSED"
  | "RESUME_UNSUPPORTED"
  | "CANCEL_UNSUPPORTED"
  | "TRANSPORT_FAILURE"
  | "PROTOCOL_FAILURE";

/**
 * Content-addressed evidence that an exact local model was measured and
 * approved for bounded execution on one worker hardware profile. Provider
 * configuration remains infrastructure-owned; this is the normalized fact
 * visible at the AgentBackend boundary (FR-RUNTIME-007).
 */
export interface AgentCapabilityAdmissionEvidence {
  readonly schemaVersion: typeof AGENT_CAPABILITY_ADMISSION_VERSION;
  readonly evidenceId: string;
  readonly evidenceDigest: string;
  readonly evaluatedAt: string;
  readonly expiresAt: string;
  readonly model: {
    readonly artifactDigest: string;
    readonly configurationDigest: string;
  };
  readonly quality: {
    readonly suiteId: string;
    readonly rating: "certified" | "experimental";
    readonly score: number;
    readonly minimumScore: number;
  };
  readonly toolUse: {
    readonly requiredTools: readonly string[];
    readonly verifiedTools: readonly string[];
  };
  readonly context: {
    readonly requiredTokens: number;
    readonly verifiedTokens: number;
  };
  readonly hardware: {
    readonly profileId: string;
    readonly evidenceDigest: string;
    readonly requirements: {
      readonly memoryBytes: number;
      readonly acceleratorMemoryBytes: number | null;
    };
    readonly observed: {
      readonly platform: string;
      readonly architecture: string;
      readonly logicalProcessors: number;
      readonly memoryBytes: number;
      readonly acceleratorModel: string | null;
      readonly acceleratorMemoryBytes: number | null;
    };
  };
}

/** Point-in-time backend readiness; degraded or unavailable observations must carry a reason. */
export interface BackendHealth {
  readonly backendId: string;
  readonly status: "ready" | "degraded" | "unavailable";
  readonly checkedAt: string;
  readonly reasonCode?: string;
}

/** Observed executor capabilities and optional measured local-model admission evidence, separate from Task authorization. */
export interface AgentCapability {
  readonly capabilityId: string;
  readonly backendId: string;
  readonly runtime: {
    readonly family: AgentRuntimeFamily;
    readonly runtimeId: string;
    readonly version: string;
  };
  readonly modelId: string | null;
  readonly observedAt: string;
  readonly contextWindowTokens: number | null;
  readonly tools: readonly string[];
  readonly permissions: readonly (
    | "workspaceRead"
    | "workspaceWrite"
    | "processExecute"
    | "networkAccess"
    | "approvalRequest"
  )[];
  readonly approvalModes: readonly (
    | "never"
    | "onRequest"
    | "always"
  )[];
  readonly workspace: {
    readonly access: "none" | "readOnly" | "readWrite";
    readonly isolatedWorktree: boolean;
  };
  readonly supports: {
    readonly send: boolean;
    readonly cancel: boolean;
    readonly resume: boolean;
    readonly toolEvents: boolean;
    readonly approvals: boolean;
    readonly usage: boolean;
    readonly artifacts: boolean;
  };
  readonly readiness: "ready" | "degraded" | "unavailable";
  readonly quality: "certified" | "experimental" | "unverified";
  readonly admission?: AgentCapabilityAdmissionEvidence;
}

/** Stable authority coordinates for one Orchestra-owned Task Attempt. */
export interface AgentTaskBinding {
  readonly tenantId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly workReceiptId: string;
}

/** Exact private HTTP request evidence committed with an accepted owner submission. */
export interface AgentTerminalRequestReceipt {
  readonly binding: AgentTaskBinding;
  readonly requestIdentityHash: string;
  readonly requestDigest: string;
}

/**
 * Content-plane receipt coordinates for one bounded input. A resumed native
 * provider session is only a cache: these receipts remain authoritative.
 */
export interface AgentReceiptBinding {
  readonly contextReceiptId: string;
  readonly correlationId: string;
  readonly causationId: string;
}

/**
 * Integrity-bound workspace reference for binary media admitted to one agent
 * prompt. The private runtime host reads the bytes inside the assigned
 * workspace so large payloads never cross Orchestra's bounded control frame.
 */
export interface AgentPromptAttachment {
  readonly relativePath: string;
  readonly mediaType: "image/gif" | "image/jpeg" | "image/png" | "image/webp";
  readonly byteLength: number;
  readonly contentDigest: string;
}

/** Initial request binds instruction content, selected capability and runner manifest to the authoritative attempt and context receipt. */
export interface AgentTaskRequest {
  readonly requestId: string;
  readonly idempotencyKey: string;
  readonly capabilityId: string;
  readonly binding: AgentTaskBinding;
  readonly receipt: AgentReceiptBinding;
  readonly manifest: AgentTaskManifest;
  readonly instruction: string;
  readonly instructionDigest: string;
  readonly promptAttachments?: readonly AgentPromptAttachment[];
  /** Defaults to structuredProtocol when absent so older callers fail closed. */
  readonly responseVisibility?: "structuredProtocol" | "assistantVisible";
}

/** Subsequent instruction, steering or approval input with its own receipt and idempotency key. */
export type AgentInput =
  | {
      readonly inputId: string;
      readonly idempotencyKey: string;
      readonly kind: "instruction" | "steer";
      readonly receipt: AgentReceiptBinding;
      readonly content: string;
      readonly contentDigest: string;
    }
  | {
      readonly inputId: string;
      readonly idempotencyKey: string;
      readonly kind: "approvalDecision";
      readonly receipt: AgentReceiptBinding;
      readonly approvalId: string;
      readonly decision: "approved" | "denied";
    };

/** Backend session identity and lifecycle retain the initial Task and receipt bindings for later event checks. */
export interface AgentSession {
  readonly sessionId: string;
  readonly backendId: string;
  readonly capabilityId: string;
  readonly binding: AgentTaskBinding;
  readonly initialReceipt: AgentReceiptBinding;
  readonly lifecycle:
    | "active"
    | "completed"
    | "failed"
    | "cancelled"
    | "closed";
}

/** Runtime observation only; an AgentEvent never advances authoritative work. */
interface AgentEventBase {
  /** Transport replay restores observations without repeating automatic steering. */
  readonly replayed?: boolean;
  /** Stable source cursor when a reconnectable runtime replays this observation. */
  readonly runtimeSequence?: number;
  readonly schemaVersion: typeof AGENT_BACKEND_PROTOCOL_VERSION;
  readonly eventId: string;
  readonly backendId: string;
  readonly sessionId: string;
  readonly sequence: number;
  readonly observedAt: string;
  readonly binding: AgentTaskBinding;
  readonly receipt: AgentReceiptBinding;
}

/** Typed runtime observations distinguish visible text, provider reconnects, tools, usage and terminal evidence; consumers settle work separately. */
export type AgentEvent =
  | (AgentEventBase & { readonly type: "InputDelivered"; readonly inputId: string; readonly delivery: "prompt" | "steered" })
  | (AgentEventBase & {
      readonly type: "SessionStarted";
      readonly capabilityId: string;
    })
  | (AgentEventBase & {
      readonly type: "MessageDelta";
      readonly inputId: string;
      /** Provider-neutral logical output-message boundary when the backend exposes one. */
      readonly messageId?: string;
      readonly text: string;
      readonly provisional: boolean;
    })
  | (AgentEventBase & {
      /** Provider-classified visible output from an explicitly visible turn. */
      readonly type: "AssistantVisibleDelta";
      readonly inputId: string;
      readonly messageId: string;
      readonly text: string;
      readonly provisional: true;
    })
  | (AgentEventBase & {
      /** Deliberately published, user-visible progress; never ACP thought. */
      readonly type: "PublicCommentaryDelta";
      readonly inputId: string;
      readonly messageId: string;
      readonly text: string;
      readonly provisional: true;
    })
  | (AgentEventBase & {
      /** Content-free provider transport observation, never agent-authored prose. */
      readonly type: "ProviderConnectionStatus";
      readonly inputId: string;
      readonly status: "retrying" | "restored";
      readonly reasonCode:
        | "PROVIDER_STREAM_DISCONNECTED"
        | "PROVIDER_CONNECTION_FAILED"
        | "PROVIDER_RETRYING";
    })
  | (AgentEventBase & {
      /** ADR-400: the runtime compacted this conversation, so a later turn's delta has lost its baseline. Content-free. */
      readonly type: "ContextCompacted";
      readonly inputId: string;
    })
  | (AgentEventBase & {
      readonly type: "ToolStarted";
      readonly inputId: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly toolCategory?:
        | "read"
        | "edit"
        | "execute"
        | "search"
        | "fetch"
        | "other";
      /** ADR-346: for an MCP call, whether Orchestra gave the session its server or the agent brought it. */
      readonly toolSource?: "orchestra" | "agent";
    })
  | (AgentEventBase & {
      readonly type: "ToolCompleted";
      readonly inputId: string;
      readonly toolCallId: string;
      readonly outcome: "succeeded" | "failed";
      readonly artifactRefs: readonly string[];
      /** Why a failed call failed, when its runtime could tell. */
      readonly failure?: AgentToolFailure;
    })
  | (AgentEventBase & {
      /** Authoritative accepted bridge receipt, independent of ACP tool-event delivery. */
      readonly type: "TerminalNotificationAccepted";
      readonly inputId: string;
      readonly kind: "submission" | "blocked";
    })
  | (AgentEventBase & {
      readonly type: "ApprovalRequested";
      readonly inputId: string;
      readonly approvalId: string;
      readonly category: string;
      readonly summary: string;
      readonly actionDigest: string;
    })
  | (AgentEventBase & {
      readonly type: "UsageReported";
      readonly inputId: string;
      /** Uncached input tokens (ADR-256). Each event is an increment: one model request or one whole turn. */
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly cacheReadTokens: number | null;
      readonly cacheWriteTokens?: number | null;
      /** Reasoning tokens, already included in `outputTokens`. */
      readonly reasoningTokens?: number | null;
      /** Aggregate active-context use when ACP reports `usage_update.used`. */
      readonly contextUsedTokens?: number | null;
      /** REQ-1/FR-COST-003: provider-reported cost in USD, when the provider supplies it. */
      readonly costUsd?: string | null;
      /** Provenance label for `costUsd`; never collapsed into a guessed zero. */
      readonly costProvenance?: "providerReported" | "estimated" | "unknown" | "localZero";
      /** Ollama nanosecond durations normalized to milliseconds. */
      readonly totalDurationMs?: number | null;
      readonly loadDurationMs?: number | null;
      readonly promptEvalDurationMs?: number | null;
      readonly evalDurationMs?: number | null;
    })
  | (AgentEventBase & {
      readonly type: "ArtifactProduced";
      readonly inputId: string;
      readonly artifactRef: string;
      readonly mediaType: string;
      readonly digest: string;
    })
  | (AgentEventBase & {
      readonly type: "TaskCompleted";
      readonly inputId: string;
      readonly summaryCode: string;
      readonly result: AgentTaskResultEvidence;
    })
  | (AgentEventBase & {
      readonly type: "TaskFailed";
      readonly inputId?: string;
      readonly code: string;
      readonly retryable: boolean;
      readonly summaryCode: string;
      readonly counters?: Readonly<{ eventFrameBytes: number; eventFrameByteLimit: number }>;
    });

/** Carries operation-specific failure metadata without including prompt, tool or provider response content. */
export class AgentBackendError extends Error {
  override readonly name = "AgentBackendError";
  readonly code: AgentBackendErrorCode;
  readonly operation: AgentBackendOperation;
  readonly retryable: boolean;
  readonly sessionId?: string;
  readonly correlationId?: string;
  readonly detailCode?: "REQUEST_FRAME_TOO_LARGE";
  readonly counters?: Readonly<Record<string, number>>;

  /** Copies bounded failure metadata and optional numeric counters into the shared backend error shape. */
  constructor(input: {
    readonly code: AgentBackendErrorCode;
    readonly operation: AgentBackendOperation;
    readonly retryable: boolean;
    readonly sessionId?: string;
    readonly correlationId?: string;
    readonly detailCode?: "REQUEST_FRAME_TOO_LARGE";
    readonly counters?: Readonly<Record<string, number>>;
  }) {
    super(`Agent backend ${input.operation} failed: ${input.code}`);
    this.code = input.code;
    this.operation = input.operation;
    this.retryable = input.retryable;
    if (input.detailCode !== undefined) this.detailCode = input.detailCode;
    if (input.counters !== undefined) this.counters = { ...input.counters };
    if (input.sessionId !== undefined) this.sessionId = input.sessionId;
    if (input.correlationId !== undefined) {
      this.correlationId = input.correlationId;
    }
  }
}

/** Signals malformed or cross-boundary backend data before application state consumes it. */
/**
 * Why a failed tool call failed, as its runtime read it from the result (DIAGNOSTICS.md): a
 * closed reason code, such as TOOL_ARGUMENT_TOO_BIG for arguments the tool refused, and for
 * Orchestra's own tools the argument's name and how many problems there were. Never an
 * argument value or the tool's output.
 */
export interface AgentToolFailure {
  readonly reasonCode: string;
  /** A schema path without indices, such as diagram.nodes.id. */
  readonly field?: string;
  readonly issues?: number;
}

const TOOL_FAILURE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/u;
const TOOL_FAILURE_FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,31}(?:\.[A-Za-z_][A-Za-z0-9_]{0,31}){0,5}$/u;

/** A tool failure from a runtime, or undefined when any part of it is not the bounded shape Orchestra admits. */
export function parseAgentToolFailure(value: unknown): AgentToolFailure | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { reasonCode, field, issues, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof reasonCode !== "string" || !TOOL_FAILURE_CODE.test(reasonCode)) return undefined;
  if (field !== undefined && (typeof field !== "string" || !TOOL_FAILURE_FIELD.test(field))) return undefined;
  if (issues !== undefined && (!Number.isSafeInteger(issues) || (issues as number) < 1 || (issues as number) > 999)) return undefined;
  return { reasonCode, ...(field === undefined ? {} : { field }), ...(issues === undefined ? {} : { issues: issues as number }) };
}

export class AgentBackendInvariantError extends Error {
  override readonly name = "AgentBackendInvariantError";
}

/** Requires a reason exactly when health is degraded or unavailable, plus a backend identity and UTC observation time. */
export function validateBackendHealth(health: BackendHealth): void {
  requireText(health.backendId, "backendId");
  requireInstant(health.checkedAt, "checkedAt");
  if (
    !["ready", "degraded", "unavailable"].includes(health.status) ||
    (health.status === "ready") !== (health.reasonCode === undefined)
  ) {
    throw new AgentBackendInvariantError("invalid backend health");
  }
  if (health.reasonCode !== undefined) {
    requireText(health.reasonCode, "reasonCode");
  }
}

/** Checks capability claims and local-model evidence consistency; observation-time validity does not replace a current execution admission check. */
export function validateAgentCapability(capability: AgentCapability): void {
  for (const [name, value] of [
    ["capabilityId", capability.capabilityId],
    ["backendId", capability.backendId],
    ["runtime.runtimeId", capability.runtime.runtimeId],
    ["runtime.version", capability.runtime.version],
  ] as const) {
    requireText(value, name);
  }
  if (
    !["nativeCodingAgent", "externalHarness", "localModel"].includes(
      capability.runtime.family,
    ) ||
    !["ready", "degraded", "unavailable"].includes(capability.readiness) ||
    !["certified", "experimental", "unverified"].includes(capability.quality)
  ) {
    throw new AgentBackendInvariantError("invalid capability classification");
  }
  if (
    capability.contextWindowTokens !== null &&
    (!Number.isSafeInteger(capability.contextWindowTokens) ||
      capability.contextWindowTokens < 1)
  ) {
    throw new AgentBackendInvariantError("invalid contextWindowTokens");
  }
  if (capability.modelId !== null) {
    requireText(capability.modelId, "modelId");
  }
  requireInstant(capability.observedAt, "observedAt");
  requireUniqueText(capability.tools, "tools");
  requireUniqueText(capability.permissions, "permissions");
  requireUniqueText(capability.approvalModes, "approvalModes");
  if (
    capability.permissions.some(
      (permission) =>
        ![
          "workspaceRead",
          "workspaceWrite",
          "processExecute",
          "networkAccess",
          "approvalRequest",
        ].includes(permission),
    ) ||
    capability.approvalModes.some(
      (mode) => !["never", "onRequest", "always"].includes(mode),
    ) ||
    !["none", "readOnly", "readWrite"].includes(
      capability.workspace.access,
    ) ||
    typeof capability.workspace.isolatedWorktree !== "boolean" ||
    Object.values(capability.supports).some(
      (supported) => typeof supported !== "boolean",
    )
  ) {
    throw new AgentBackendInvariantError("invalid capability support claim");
  }
  if (capability.admission !== undefined) {
    validateAgentCapabilityAdmissionEvidence(capability.admission);
  }
  if (capability.runtime.family === "localModel") {
    if (capability.admission === undefined) {
      if (
        capability.quality !== "unverified"
      ) {
        throw new AgentBackendInvariantError(
          "a local model without admission evidence must remain unverified",
        );
      }
      return;
    }
    if (
      capability.quality !== capability.admission.quality.rating ||
      Date.parse(capability.admission.expiresAt) <=
        Date.parse(capability.observedAt) ||
      capability.contextWindowTokens === null ||
      capability.contextWindowTokens <
        capability.admission.context.verifiedTokens ||
      !isSubset(
        capability.admission.toolUse.verifiedTools,
        capability.tools,
      )
    ) {
      throw new AgentBackendInvariantError(
        "local model capability does not satisfy its admission evidence",
      );
    }
  } else if (capability.admission !== undefined) {
    throw new AgentBackendInvariantError(
      "local model admission evidence cannot classify another runtime family",
    );
  }
}

/** Checks evidence shape and internal quality, tool, context and hardware thresholds; digest fields are syntax-checked here, not recomputed. */
export function validateAgentCapabilityAdmissionEvidence(
  evidence: AgentCapabilityAdmissionEvidence,
): void {
  if (evidence.schemaVersion !== AGENT_CAPABILITY_ADMISSION_VERSION) {
    throw new AgentBackendInvariantError("invalid admission evidence schemaVersion");
  }
  for (const [name, value] of [
    ["admission.evidenceId", evidence.evidenceId],
    ["admission.quality.suiteId", evidence.quality.suiteId],
    ["admission.hardware.profileId", evidence.hardware.profileId],
    [
      "admission.hardware.observed.platform",
      evidence.hardware.observed.platform,
    ],
    [
      "admission.hardware.observed.architecture",
      evidence.hardware.observed.architecture,
    ],
  ] as const) {
    requireText(value, name);
  }
  requireSha256(evidence.evidenceDigest, "admission.evidenceDigest");
  requireSha256(
    evidence.model.artifactDigest,
    "admission.model.artifactDigest",
  );
  requireSha256(
    evidence.model.configurationDigest,
    "admission.model.configurationDigest",
  );
  requireSha256(
    evidence.hardware.evidenceDigest,
    "admission.hardware.evidenceDigest",
  );
  requireInstant(evidence.evaluatedAt, "admission.evaluatedAt");
  requireInstant(evidence.expiresAt, "admission.expiresAt");
  if (
    Date.parse(evidence.expiresAt) <= Date.parse(evidence.evaluatedAt) ||
    !["certified", "experimental"].includes(evidence.quality.rating) ||
    !isBoundedNumber(evidence.quality.score, 0, 1) ||
    !isBoundedNumber(evidence.quality.minimumScore, 0, 1) ||
    evidence.quality.score < evidence.quality.minimumScore
  ) {
    throw new AgentBackendInvariantError("invalid admission quality evidence");
  }
  requireUniqueText(
    evidence.toolUse.requiredTools,
    "admission.toolUse.requiredTools",
  );
  requireUniqueText(
    evidence.toolUse.verifiedTools,
    "admission.toolUse.verifiedTools",
  );
  if (
    evidence.toolUse.requiredTools.length === 0 ||
    !isSubset(
      evidence.toolUse.requiredTools,
      evidence.toolUse.verifiedTools,
    )
  ) {
    throw new AgentBackendInvariantError("invalid admission tool-use evidence");
  }
  if (
    !isPositiveInteger(evidence.context.requiredTokens) ||
    !isPositiveInteger(evidence.context.verifiedTokens) ||
    evidence.context.verifiedTokens < evidence.context.requiredTokens
  ) {
    throw new AgentBackendInvariantError("invalid admission context evidence");
  }
  const { requirements, observed } = evidence.hardware;
  if (
    !isPositiveInteger(requirements.memoryBytes) ||
    !isNullablePositiveInteger(requirements.acceleratorMemoryBytes) ||
    !isPositiveInteger(observed.logicalProcessors) ||
    !isPositiveInteger(observed.memoryBytes) ||
    !isNullablePositiveInteger(observed.acceleratorMemoryBytes) ||
    observed.memoryBytes < requirements.memoryBytes ||
    (requirements.acceleratorMemoryBytes !== null &&
      (observed.acceleratorModel === null ||
        observed.acceleratorMemoryBytes === null ||
        observed.acceleratorMemoryBytes < requirements.acceleratorMemoryBytes))
  ) {
    throw new AgentBackendInvariantError("invalid admission hardware evidence");
  }
  if (observed.acceleratorModel === null) {
    if (observed.acceleratorMemoryBytes !== null) {
      throw new AgentBackendInvariantError("invalid accelerator evidence");
    }
  } else {
    requireText(
      observed.acceleratorModel,
      "admission.hardware.observed.acceleratorModel",
    );
  }
}

/** Validates the request and manifest, then requires their context receipt and attempt bindings to agree. */
export function validateAgentTaskRequest(request: AgentTaskRequest): void {
  for (const [name, value] of [
    ["requestId", request.requestId],
    ["idempotencyKey", request.idempotencyKey],
    ["capabilityId", request.capabilityId],
    ["instruction", request.instruction],
    ["instructionDigest", request.instructionDigest],
  ] as const) {
    requireText(value, name);
  }
  validateTaskBinding(request.binding);
  validateReceiptBinding(request.receipt);
  validateAgentTaskManifest(request.manifest);
  validatePromptAttachments(request.promptAttachments);
  if (
    request.responseVisibility !== undefined &&
    !["structuredProtocol", "assistantVisible"].includes(
      request.responseVisibility,
    )
  ) {
    throw new AgentBackendInvariantError("invalid responseVisibility");
  }
  if (
    request.manifest.contextReceiptId !== request.receipt.contextReceiptId ||
    request.manifest.workspace.attemptId !== request.binding.attemptId
  ) {
    throw new AgentBackendInvariantError(
      "Task manifest crossed its attempt or context receipt boundary",
    );
  }
}

/** Reject unbounded, traversal-capable or non-image prompt attachment references. */
function validatePromptAttachments(
  attachments: readonly AgentPromptAttachment[] | undefined,
): void {
  if (attachments === undefined) return;
  // ADR-327: the human's per-message limit applies when a message is posted; this bounds the request shape.
  if (!Array.isArray(attachments) || attachments.length === 0 || attachments.length > ADJUSTABLE_LIMITS.attachmentsPerMessage.maximum) {
    throw new AgentBackendInvariantError("invalid prompt attachments");
  }
  const paths = new Set<string>();
  for (const attachment of attachments) {
    if (
      typeof attachment.relativePath !== "string" ||
      attachment.relativePath.length === 0 ||
      attachment.relativePath.length > 4_096 ||
      attachment.relativePath.includes("\0") ||
      attachment.relativePath.includes("\\") ||
      attachment.relativePath.startsWith("/") ||
      /^[A-Za-z]:/u.test(attachment.relativePath) ||
      attachment.relativePath.split("/").some((segment: string) => segment === "" || segment === "." || segment === "..") ||
      !["image/gif", "image/jpeg", "image/png", "image/webp"].includes(attachment.mediaType) ||
      !Number.isSafeInteger(attachment.byteLength) ||
      attachment.byteLength < 1 ||
      attachment.byteLength > 25 * 1024 * 1024 ||
      !/^sha256:[a-f0-9]{64}$/u.test(attachment.contentDigest) ||
      paths.has(attachment.relativePath)
    ) {
      throw new AgentBackendInvariantError("invalid prompt attachment");
    }
    paths.add(attachment.relativePath);
  }
}

/** Validates receipt-bound steering/instruction content or an explicit approval decision without interpreting prose as authority. */
export function validateAgentInput(input: AgentInput): void {
  requireText(input.inputId, "inputId");
  requireText(input.idempotencyKey, "idempotencyKey");
  validateReceiptBinding(input.receipt);
  if (input.kind === "approvalDecision") {
    requireText(input.approvalId, "approvalId");
    if (!(["approved", "denied"] as const).includes(input.decision)) {
      throw new AgentBackendInvariantError("invalid approval decision");
    }
    return;
  }
  if (!(["instruction", "steer"] as const).includes(input.kind)) {
    throw new AgentBackendInvariantError("invalid input kind");
  }
  requireText(input.content, "content");
  requireText(input.contentDigest, "contentDigest");
}

/** Checks session identifiers, retained Task/receipt coordinates and the declared lifecycle value. */
export function validateAgentSession(session: AgentSession): void {
  for (const [name, value] of [
    ["sessionId", session.sessionId],
    ["backendId", session.backendId],
    ["capabilityId", session.capabilityId],
  ] as const) {
    requireText(value, name);
  }
  validateTaskBinding(session.binding);
  validateReceiptBinding(session.initialReceipt);
  if (
    !["active", "completed", "failed", "cancelled", "closed"].includes(
      session.lifecycle,
    )
  ) {
    throw new AgentBackendInvariantError("invalid session lifecycle");
  }
}

/** Validates event shape and type-specific bounds; ordering against previous events and current session binding are separate checks. */
export function validateAgentEvent(event: AgentEvent): void {
  if (event.schemaVersion !== AGENT_BACKEND_PROTOCOL_VERSION) {
    throw new AgentBackendInvariantError("invalid event schemaVersion");
  }
  for (const [name, value] of [
    ["eventId", event.eventId],
    ["backendId", event.backendId],
    ["sessionId", event.sessionId],
  ] as const) {
    requireText(value, name);
  }
  requireInstant(event.observedAt, "observedAt");
  if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) {
    throw new AgentBackendInvariantError("invalid event sequence");
  }
  validateTaskBinding(event.binding);
  validateReceiptBinding(event.receipt);
  switch (event.type) {
    case "InputDelivered":
      requireText(event.inputId, "inputId");
      if (event.delivery !== "prompt" && event.delivery !== "steered") throw new AgentBackendInvariantError("invalid input delivery");
      break;
    case "SessionStarted":
      requireText(event.capabilityId, "capabilityId");
      break;
    case "MessageDelta":
      requireText(event.inputId, "inputId");
      if (event.messageId !== undefined) {
        requireText(event.messageId, "messageId");
      }
      requireText(event.text, "text");
      if (typeof event.provisional !== "boolean") {
        throw new AgentBackendInvariantError("invalid message delta provisional value");
      }
      break;
    case "AssistantVisibleDelta":
      requireText(event.inputId, "inputId");
      requireText(event.messageId, "messageId");
      requireText(event.text, "text");
      if (event.text.length > 16_000 || event.provisional !== true) {
        throw new AgentBackendInvariantError("invalid assistant visible delta");
      }
      break;
    case "PublicCommentaryDelta":
      requireText(event.inputId, "inputId");
      requireText(event.messageId, "messageId");
      requireText(event.text, "text");
      if (event.text.length > 4_000 || event.provisional !== true) {
        throw new AgentBackendInvariantError("invalid public commentary delta");
      }
      break;
    case "ProviderConnectionStatus":
      requireText(event.inputId, "inputId");
      if (
        !["retrying", "restored"].includes(event.status) ||
        !["PROVIDER_STREAM_DISCONNECTED", "PROVIDER_CONNECTION_FAILED", "PROVIDER_RETRYING"].includes(event.reasonCode)
      ) throw new AgentBackendInvariantError("invalid provider connection status");
      break;
    case "ContextCompacted":
      requireText(event.inputId, "inputId");
      break;
    case "ToolStarted":
      requireText(event.inputId, "inputId");
      requireText(event.toolCallId, "toolCallId");
      requireText(event.toolName, "toolName");
      if (
        event.toolCategory !== undefined &&
        !["read", "edit", "execute", "search", "fetch", "other"].includes(
          event.toolCategory,
        )
      ) {
        throw new AgentBackendInvariantError("invalid tool category");
      }
      if (event.toolSource !== undefined && event.toolSource !== "orchestra" && event.toolSource !== "agent") {
        throw new AgentBackendInvariantError("invalid tool source");
      }
      break;
    case "ToolCompleted":
      requireText(event.inputId, "inputId");
      requireText(event.toolCallId, "toolCallId");
      requireUniqueText(event.artifactRefs, "artifactRefs");
      if (!(["succeeded", "failed"] as const).includes(event.outcome)) {
        throw new AgentBackendInvariantError("invalid tool outcome");
      }
      if (event.failure !== undefined && (event.outcome !== "failed" || parseAgentToolFailure(event.failure) === undefined)) {
        throw new AgentBackendInvariantError("invalid tool failure");
      }
      break;
    case "TerminalNotificationAccepted":
      requireText(event.inputId, "inputId");
      if (!["submission", "blocked"].includes(event.kind)) {
        throw new AgentBackendInvariantError("invalid terminal notification kind");
      }
      break;
    case "ApprovalRequested":
      requireText(event.inputId, "inputId");
      requireText(event.approvalId, "approvalId");
      requireText(event.category, "category");
      requireText(event.summary, "summary");
      requireText(event.actionDigest, "actionDigest");
      break;
    case "UsageReported":
      requireText(event.inputId, "inputId");
      requireTokenCount(event.inputTokens, "inputTokens");
      requireTokenCount(event.outputTokens, "outputTokens");
      requireTokenCount(event.cacheReadTokens, "cacheReadTokens");
      if (event.cacheWriteTokens !== undefined) requireTokenCount(event.cacheWriteTokens, "cacheWriteTokens");
      if (event.reasoningTokens !== undefined) requireTokenCount(event.reasoningTokens, "reasoningTokens");
      if (event.contextUsedTokens !== undefined) {
        requireTokenCount(event.contextUsedTokens, "contextUsedTokens");
      }
      if (event.costUsd !== undefined && event.costUsd !== null &&
          !/^-?[0-9]+(\.[0-9]+)?$/u.test(event.costUsd)) {
        throw new AgentBackendInvariantError("invalid usage cost");
      }
      if (event.costProvenance !== undefined &&
          !["providerReported", "estimated", "unknown", "localZero"].includes(event.costProvenance)) {
        throw new AgentBackendInvariantError("invalid usage cost provenance");
      }
      for (const duration of [event.totalDurationMs, event.loadDurationMs, event.promptEvalDurationMs, event.evalDurationMs]) {
        if (duration !== undefined) requireTokenCount(duration, "durationMs");
      }
      break;
    case "ArtifactProduced":
      requireText(event.inputId, "inputId");
      requireText(event.artifactRef, "artifactRef");
      requireText(event.mediaType, "mediaType");
      requireText(event.digest, "digest");
      break;
    case "TaskCompleted":
      requireText(event.inputId, "inputId");
      requireText(event.summaryCode, "summaryCode");
      validateAgentTaskResultEvidenceEnvelope(event.result);
      break;
    case "TaskFailed":
      if (event.inputId !== undefined) requireText(event.inputId, "inputId");
      requireText(event.code, "code");
      requireText(event.summaryCode, "summaryCode");
      if (event.counters !== undefined && (
        !Number.isSafeInteger(event.counters.eventFrameBytes) || event.counters.eventFrameBytes < 0 ||
        !Number.isSafeInteger(event.counters.eventFrameByteLimit) || event.counters.eventFrameByteLimit <= 0 ||
        Object.keys(event.counters).some((key) => key !== "eventFrameBytes" && key !== "eventFrameByteLimit")
      )) throw new AgentBackendInvariantError("invalid failure counters");
      if (typeof event.retryable !== "boolean") {
        throw new AgentBackendInvariantError("invalid retryable value");
      }
      break;
    default:
      throw new AgentBackendInvariantError("invalid agent event type");
  }
}

/** Requires exact backend, session, Task attempt and receipt equality after structural event validation. */
export function validateAgentEventBinding(
  event: AgentEvent,
  expected: {
    readonly backendId: string;
    readonly sessionId: string;
    readonly binding: AgentTaskBinding;
    readonly receipt: AgentReceiptBinding;
  },
): void {
  validateAgentEvent(event);
  if (
    event.backendId !== expected.backendId ||
    event.sessionId !== expected.sessionId ||
    !sameTaskBinding(event.binding, expected.binding) ||
    !sameReceiptBinding(event.receipt, expected.receipt)
  ) {
    throw new AgentBackendInvariantError(
      "agent event crossed its session or receipt boundary",
    );
  }
}

/** Requires all tenant, project, Task, attempt and work-receipt coordinates to be nonblank. */
function validateTaskBinding(binding: AgentTaskBinding): void {
  for (const [name, value] of [
    ["tenantId", binding.tenantId],
    ["projectId", binding.projectId],
    ["taskId", binding.taskId],
    ["attemptId", binding.attemptId],
    ["workReceiptId", binding.workReceiptId],
  ] as const) {
    requireText(value, name);
  }
}

/** Requires context, correlation and causation IDs for each bounded input. */
function validateReceiptBinding(receipt: AgentReceiptBinding): void {
  for (const [name, value] of [
    ["contextReceiptId", receipt.contextReceiptId],
    ["correlationId", receipt.correlationId],
    ["causationId", receipt.causationId],
  ] as const) {
    requireText(value, name);
  }
}

/** Compares every authority coordinate so a session cannot consume another attempt's observations. */
function sameTaskBinding(a: AgentTaskBinding, b: AgentTaskBinding): boolean {
  return (
    a.tenantId === b.tenantId &&
    a.projectId === b.projectId &&
    a.taskId === b.taskId &&
    a.attemptId === b.attemptId &&
    a.workReceiptId === b.workReceiptId
  );
}

/** Keeps both context provenance and causal input identity exact. */
function sameReceiptBinding(
  a: AgentReceiptBinding,
  b: AgentReceiptBinding,
): boolean {
  return (
    a.contextReceiptId === b.contextReceiptId &&
    a.correlationId === b.correlationId &&
    a.causationId === b.causationId
  );
}

/** Rejects blank typed strings; individual protocol fields apply any additional bounds. */
function requireText(value: string, name: string): void {
  if (value.trim().length === 0) {
    throw new AgentBackendInvariantError(`${name} must not be empty`);
  }
}

/** Rejects duplicate values after trimming while preserving the original capability or evidence list. */
function requireUniqueText(values: readonly string[], name: string): void {
  const normalized = values.map((value) => {
    requireText(value, name);
    return value.trim();
  });
  if (new Set(normalized).size !== normalized.length) {
    throw new AgentBackendInvariantError(`${name} must not contain duplicates`);
  }
}

/** Preserves null for unknown usage and accepts only nonnegative safe integer measurements. */
function requireTokenCount(value: number | null, name: string): void {
  if (
    value !== null &&
    (!Number.isSafeInteger(value) || value < 0)
  ) {
    throw new AgentBackendInvariantError(`${name} must be null or non-negative`);
  }
}

/** Requires the canonical sha256-prefixed digest syntax used by admission evidence. */
function requireSha256(value: string, name: string): void {
  if (!/^sha256:[a-f0-9]{64}$/u.test(value)) {
    throw new AgentBackendInvariantError(`${name} must be a SHA-256 digest`);
  }
}

/** Requires every evidenced or required tool name to be present in the candidate capability set. */
function isSubset(
  values: readonly string[],
  candidates: readonly string[],
): boolean {
  const candidateSet = new Set(candidates);
  return values.every((value) => candidateSet.has(value));
}

/** Checks positive safe integer context and hardware quantities. */
function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** Allows unknown accelerator memory while validating any reported positive quantity. */
function isNullablePositiveInteger(value: number | null): boolean {
  return value === null || isPositiveInteger(value);
}

/** Checks finite quality scores against inclusive minimum and maximum values. */
function isBoundedNumber(
  value: number,
  minimum: number,
  maximum: number,
): boolean {
  return Number.isFinite(value) && value >= minimum && value <= maximum;
}

/** Requires parseable UTC text ending in Z; it does not normalize timestamp precision. */
function requireInstant(value: string, name: string): void {
  requireText(value, name);
  if (!value.endsWith("Z") || Number.isNaN(Date.parse(value))) {
    throw new AgentBackendInvariantError(`${name} must be an RFC 3339 UTC instant`);
  }
}
