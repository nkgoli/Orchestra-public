/** Prepare Manager conversation workspaces, execute persistent ACP turns and validate structured decisions. Native MCP command turns return prose; this module does not dispatch their work or infer authority from that prose. */
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, validPreviewArtifactPolicy, type AdjustableLimitsPort } from "../../domain/index.js";
import { MANAGER_WORKSPACE_INSTRUCTIONS, managerMcpPrompt, managerMcpOverviewJson } from "./manager-mcp-prompt.js";

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseChatroomContract } from "../../domain/index.js";
import { parseGitHubWriteOperations } from "../../domain/index.js";
import { parseTaskGitUpstreamRefresh } from "../../domain/index.js";
import { ExecutionFailureError, executionFailureOf, executionFailureReason, executionFailureRetryable, type ExecutionFailure } from "../../ports/index.js";
import { runtimeExecutionFailure } from "./execution-failure.js";

import {
  isTaskDesignSkill,
  createRequirementSet,
  parseReviewTaskContract,
  parseTaskGitContract,
  parseProjectOutputPromotion,
  TaskReviewInvariantError,
  validateForecastScenario,
  validateRemoteTaskExecutionPlacement,
  WORK_ITEM_KINDS,
  type AgentDeliberationContract,
  type ForecastScenario,
  type RequirementSetContent,
  type RemoteTaskExecutionPlacement,
  type ReviewTaskContract,
  type TaskGitContract,
  type AgentPromptAttachment,
} from "../../domain/index.js";
import type {
  ManagerTurnConversationMessage,
  ManagerConsultantResponse,
  ManagerTurnDecision,
  ManagerTurnRequest,
  ManagerProjectContext,
  ManagerFeatureAssignment,
  ManagerConsultationAction,
  ManagerJiraAction,
  ManagerMemoryWrite,
  ManagerRequirementAction,
  ManagerPlanAction,
  ManagerPlanContent,
  OperationalDiagnosticsPort,
} from "../../ports/index.js";
import {
  CLAUDE_WORKSPACE_POINTER,
  resolveCodingAgentTurnWallClockMs,
  type CodingAgentTurnCompletion,
  type CodingAgentProfile,
} from "./coding-agent-profile.js";
import {
  captureDebugPersistentRuntimeFailure,
} from "./debug-runtime-capture.js";
import {
  MANAGER_CONSULTATION_ACTION_KINDS,
  MANAGER_REQUIREMENT_ACTION_KINDS,
  MANAGER_PLAN_ACTION_KINDS,
} from "./manager-turn-decision-schema.js";
import {
  persistentCodingAgentDebugCapture,
  persistentCodingAgentFailureDiagnostic,
  type PersistentCodingAgentSession,
} from "./persistent-coding-agent-session.js";
import { installOrchestraAgentSkills } from "./orchestra-agent-skills.js";

const MAX_REPLY_CHARACTERS = 12_000;

/** Bound Manager/team context, persistent transport and caller-owned session continuity callbacks for one conversational turn. */
export interface CodingAgentManagerTurnOptions {
  readonly onInputDelivered?: (sourceId: string, delivery: "prompt" | "steered",
    receipt?: { readonly causationId: string; readonly contextReceiptId: string }) => Promise<void>;
  readonly profile: CodingAgentProfile;
  readonly workspace: string;
  readonly projectId: string;
  readonly sessionKind?: "human" | "project";
  readonly sourceMessageId: string;
  /** Images from the source message after workspace materialization and integrity checks. */
  readonly promptAttachments?: readonly AgentPromptAttachment[];
  readonly manager: {
    readonly id: string;
    readonly name: string;
    readonly role: string;
  };
  readonly consultants: readonly {
    readonly id: string;
    readonly name: string;
    readonly role: string;
    readonly runtimeReady: boolean;
    readonly remoteRuntime?: {
      readonly executionBackendId: string;
      readonly workerNodeId: string;
      readonly workerPeerId: string;
      readonly runtimeId: string;
      readonly capabilityId: string;
    };
  }[];
  readonly trigger: ManagerTurnRequest["trigger"];
  /** ADR-377: the human waits on this turn; a humanMessage turn always does. */
  readonly answersHuman?: boolean;
  /** ADR-379: their message was steered into an earlier run of this wake-up, which keeps its own work. */
  readonly humanSteered?: boolean;
  readonly replyReconciliation?: ManagerTurnRequest["replyReconciliation"];
  readonly conversation: readonly ManagerTurnConversationMessage[];
  /**
   * ADR-393: the whole conversation, on a turn whose `conversation` holds only what this native conversation has not seen. It
   * builds the full prompt the session sends instead of the delta when the runtime replaced the native conversation.
   */
  readonly freshConversation?: readonly ManagerTurnConversationMessage[];
  readonly projectContext: ManagerProjectContext;
  readonly preparedMcpOverview?: string;
  /** Last delivered overview from this same provider session, used only for lossless transport deltas. */
  readonly previousMcpOverview?: string;
  /** Shared workspace files have already been installed by the session owner. */
  readonly workspacePrepared?: boolean;
  readonly contextReceipt?: {
    readonly id: string;
    readonly hash: string;
  };
  readonly parentEnvironment: Readonly<Record<string, string | undefined>>;
  readonly diagnostics?: OperationalDiagnosticsPort;
  readonly wallClockMs?: number;
  /** ADR-327: the human-set limits, such as the longest turn. */
  readonly limits?: AdjustableLimitsPort;
  /** Provider conversation identity; never used as project authority. */
  readonly sessionId?: string;
  /** True when Orchestra deliberately omitted an older provider session at a safe bound. */
  readonly sessionScopeRotated?: boolean;
  readonly sessionObserved?: (sessionId: string) => void;
  readonly sessionInvalidated?: (sessionId: string) => void;
  /** ACP-backed persistent transport for every installed Manager turn. */
  readonly persistentSession: PersistentCodingAgentSession;
  /** Human holds are checked after preparation, before entering the provider. */
  readonly beforeTurn?: () => Promise<void>;
}

/**
 * A healthy Manager runtime returned a decision that the JSON decision API rejected.
 * The caller preserves the provider session and delivers the typed failure through
 * durable `@manager` attention instead of treating it as runtime loss or retrying it.
 */
export class ManagerTurnDecisionRejectedError extends ExecutionFailureError {
  override readonly name = "ManagerTurnDecisionRejectedError";
  readonly reasonCode: string;
  readonly failureDetail?: string;

  /** Mark an already completed turn as a reporting rejection with no automatic recovery, retaining its typed reason and optional safe syntax detail. */
  constructor(
    reasonCode: string,
    cause: unknown,
    failureDetail?: string,
  ) {
    super({ version: 1, cause: reasonCode, stage: "reporting", effect: "completed", recovery: "none", identity: {} }, cause);
    this.reasonCode = reasonCode;
    if (failureDetail !== undefined) this.failureDetail = failureDetail;
  }
}

/** Distinguish a rejected decision from runtime loss so callers can preserve the provider conversation. */
export function isManagerTurnDecisionRejectedError(
  error: unknown,
): error is ManagerTurnDecisionRejectedError {
  return error instanceof ManagerTurnDecisionRejectedError;
}

/** Expose diagnostic detail only from the typed decision-rejection wrapper. */
export function managerTurnDecisionFailureDetail(
  error: unknown,
): string | undefined {
  return isManagerTurnDecisionRejectedError(error)
    ? error.failureDetail
    : undefined;
}

/** Closed review-validation categories survive envelope parsing; no rejected text is copied. */
class ManagerReviewContractError extends Error {
  /** Keep review authorization failures distinct from general envelope validation failures. */
  constructor(
    reasonCode:
      | "MANAGER_TURN_REVIEW_AUTHORIZATION_INVALID"
      | "MANAGER_TURN_REVIEW_CONTRACT_INVALID",
  ) {
    super(reasonCode);
  }
}

/**
 * Runs one Manager turn through the supplied persistent ACP session.
 *
 * Native MCP turns return ordinary prose; structured turns validate a decision envelope.
 * Commands still pass through their application authority and lifecycle checks.
 */
export async function executeCodingAgentManagerTurn(
  options: CodingAgentManagerTurnOptions,
): Promise<ManagerTurnDecision> {
  const operationId = `manager-turn:${options.sourceMessageId}`;
  const correlationId = `correlation:${operationId}`;
  const preparationStartedAt = Date.now();
  try {
    if (options.workspacePrepared !== true) {
      await prepareCodingAgentManagerWorkspace(options.workspace);
    }
  } catch (error) {
    const reasonCode = managerWorkspaceFailureReason(error);
    await recordManagerDiagnostic(options.diagnostics, {
      severity: "error",
      code: "MANAGER_TURN_PREPARATION_FAILED",
      reasonCode,
      subsystem: "runtime",
      stage: "managerPreparation",
      projectId: options.projectId,
      operationId,
      correlationId,
      outcome: "failed",
      durationMs: Date.now() - preparationStartedAt,
      retryable: false,
    });
    throw stableManagerTurnError(reasonCode, "admission", options, error);
  }
  const prompt = managerMcpPrompt(options);
  // ADR-393: a delta turn carries the full prompt too: role instructions, the whole conversation and a CURRENT_CONTEXT baseline.
  const { previousMcpOverview, freshConversation, ...baseline } = options;
  const freshPrompt = previousMcpOverview === undefined && freshConversation === undefined ? undefined
    : managerMcpPrompt({ ...baseline, conversation: freshConversation ?? options.conversation });
  const wallClockMs = resolveCodingAgentTurnWallClockMs(
    options.wallClockMs,
    limitAmount(options.limits ?? DEFAULT_ADJUSTABLE_LIMITS, "turnHours"),
  );
  await recordManagerDiagnostic(options.diagnostics, {
    severity: "info",
    code: "MANAGER_TURN_DISPATCHED",
    subsystem: "runtime",
    stage: "managerDecision",
    projectId: options.projectId,
    operationId,
    correlationId,
    outcome: "started",
  });
  const startedAt = Date.now();
  const timeoutMs = wallClockMs;
  let completion: CodingAgentTurnCompletion;
  await options.beforeTurn?.();
  try {
    if (options.promptAttachments !== undefined) {
      await recordManagerDiagnostic(options.diagnostics, {
        severity: "info", code: "ACP_IMAGE_PROMPT_DISPATCHED", subsystem: "runtime",
        stage: "managerDecision", projectId: options.projectId, operationId, correlationId,
        outcome: "started", counters: { attachmentCount: options.promptAttachments.length,
          attachmentBytes: options.promptAttachments.reduce((sum, attachment) => sum + attachment.byteLength, 0) },
      });
    }
    // Reuse the supplied conversation; native MCP commands carry their own typed results and need no final JSON envelope.
    completion = await options.persistentSession.runTurn({
      prompt,
      ...(freshPrompt === undefined ? {} : { freshPrompt }),
      ...(options.promptAttachments === undefined
        ? {}
        : { promptAttachments: options.promptAttachments }),
      clientTurnId: options.sourceMessageId,
      ...(options.onInputDelivered === undefined ? {} : { onInputDelivered: options.onInputDelivered }),
      timeoutMs,
      ...(options.contextReceipt === undefined
        ? {}
        : { contextReceiptId: options.contextReceipt.id }),
    });
    if (options.promptAttachments !== undefined) {
      await recordManagerDiagnostic(options.diagnostics, {
        severity: "info", code: "ACP_IMAGE_PROMPT_SETTLED", subsystem: "runtime",
        stage: "managerDecision", projectId: options.projectId, operationId, correlationId,
        outcome: "succeeded", counters: { attachmentCount: options.promptAttachments.length,
          attachmentBytes: options.promptAttachments.reduce((sum, attachment) => sum + attachment.byteLength, 0) },
      });
    }
  } catch (error) {
    invalidateResumedSession(options);
    const reasonCode = managerProcessThrownFailureReason(error);
    const failure = stableManagerTurnError(reasonCode, "transport", options, error);
    const failureDiagnostic = persistentCodingAgentFailureDiagnostic(error);
    const diagnostic = await recordManagerDiagnostic(options.diagnostics, {
      severity: "error",
      code: "MANAGER_TURN_PROCESS_FAILED",
      reasonCode,
      subsystem: "runtime",
      stage: "managerDecision",
      projectId: options.projectId,
      operationId,
      correlationId,
      outcome: "failed",
      durationMs: Date.now() - startedAt,
      retryable: executionFailureRetryable(failure.failure),
      ...(failureDiagnostic?.runtimeSessionId === undefined
        ? {}
        : { runtimeSessionId: failureDiagnostic.runtimeSessionId }),
      ...(failureDiagnostic?.runtimeTurnId === undefined
        ? {}
        : { runtimeTurnId: failureDiagnostic.runtimeTurnId }),
      ...(failureDiagnostic?.statusCode === undefined
        ? {}
        : { statusCode: failureDiagnostic.statusCode }),
      ...(failureDiagnostic?.counters === undefined
        ? {}
        : { counters: failureDiagnostic.counters }),
    });
    await capturePersistentManagerFailure(
      options,
      error,
      diagnostic?.diagnosticId,
      failureDiagnostic,
    );
    throw failure;
  }
  try {
    observeCompletionSession(options, completion.sessionId);
  } catch (error) {
    invalidateResumedSession(options);
    const reasonCode = managerCompletionFailureReason(error);
    await recordManagerDiagnostic(options.diagnostics, {
      severity: "error",
      code: "MANAGER_TURN_COMPLETION_FAILED",
      reasonCode,
      subsystem: "runtime",
      stage: "managerDecision",
      projectId: options.projectId,
      operationId,
      correlationId,
      outcome: "failed",
      durationMs: Date.now() - startedAt,
      retryable: false,
    });
    throw stableManagerTurnError(reasonCode, "reporting", options, error);
  }
  // Native MCP commands carry their own typed receipts; the final message is conversation prose.
  // Reconciliation may find that the human already heard the result. Only its typed human-session input can finish silently.
  const silentReconciliation = options.sessionKind === "human" && options.trigger === "replyReconciliation" &&
    typeof options.replyReconciliation?.rootSourceMessageId === "string" && options.replyReconciliation.rootSourceMessageId.length > 0 &&
    typeof options.replyReconciliation.resultMessageId === "string" && options.replyReconciliation.resultMessageId.length > 0 &&
    typeof options.replyReconciliation.draftReply === "string";
  const reply = completion.finalMessage?.trim() ?? "";
  const decision: ManagerTurnDecision = { kind: "conversation",
    reply: reply || (silentReconciliation ? "" : "I'm done for now. The dashboard shows what happened.") };
  await recordManagerDiagnostic(options.diagnostics, {
    severity: "info",
    code: "MANAGER_TURN_COMPLETED",
    subsystem: "runtime",
    stage: "managerDecision",
    projectId: options.projectId,
    operationId,
    correlationId,
    outcome: "succeeded",
    durationMs: Date.now() - startedAt,
    counters: completionDiagnosticCounters(
      completion,
      options.sessionId !== undefined,
      options.sessionScopeRotated === true,
      {
        promptBytes: Buffer.byteLength(prompt, "utf8"),
        conversationBytes: Buffer.byteLength(
          JSON.stringify(options.conversation),
          "utf8",
        ),
        projectContextBytes: Buffer.byteLength(managerMcpOverviewJson(options), "utf8"),
      },
    ),
    ...(completion.sessionId === undefined
      ? {}
      : { runtimeSessionId: completion.sessionId }),
  });
  return decision;
}

/** Both Agent sessions share static guidance, including optional Git instructions; installing it grants no repository authority and needs no source inspection. */
export async function prepareCodingAgentManagerWorkspace(workspace: string): Promise<void> {
  await mkdir(workspace, { recursive: true });
  await Promise.all([
    writeFile(join(workspace, "AGENTS.md"), MANAGER_WORKSPACE_INSTRUCTIONS, "utf8"),
    writeFile(join(workspace, "CLAUDE.md"), CLAUDE_WORKSPACE_POINTER, "utf8"),
    installOrchestraAgentSkills(workspace, true, true),
  ]);
}

/** Report the provider session observed on completion to the caller’s continuity store. */
function observeCompletionSession(
  options: CodingAgentManagerTurnOptions,
  sessionId: string | undefined,
): void {
  if (sessionId !== undefined) options.sessionObserved?.(sessionId);
}

/** Invalidate the session supplied for this turn when preparation or transport can no longer support its reuse. */
function invalidateResumedSession(options: CodingAgentManagerTurnOptions): void {
  if (options.sessionId !== undefined) {
    options.sessionInvalidated?.(options.sessionId);
  }
}


/** Record envelope sizes, reuse flags and available provider usage without including prompt or response bodies. */
function completionDiagnosticCounters(
  completion: CodingAgentTurnCompletion,
  resumed: boolean,
  sessionScopeRotated: boolean,
  envelope: {
    readonly promptBytes: number;
    readonly conversationBytes: number;
    readonly projectContextBytes: number;
  },
): Readonly<Record<string, number>> {
  return {
    sessionResumed: resumed ? 1 : 0,
    sessionScopeRotated: sessionScopeRotated ? 1 : 0,
    promptBytes: envelope.promptBytes,
    conversationBytes: envelope.conversationBytes,
    projectContextBytes: envelope.projectContextBytes,
    ...(completion.usage?.inputTokens === undefined
      ? {}
      : { providerInputTokens: completion.usage.inputTokens }),
    ...(completion.usage?.cacheReadInputTokens === undefined
      ? {}
      : { providerCacheReadInputTokens: completion.usage.cacheReadInputTokens }),
    ...(completion.usage?.cacheCreationInputTokens === undefined
      ? {}
      : {
          providerCacheCreationInputTokens:
            completion.usage.cacheCreationInputTokens,
        }),
    ...(completion.usage?.outputTokens === undefined
      ? {}
      : { providerOutputTokens: completion.usage.outputTokens }),
    ...(completion.usage?.totalCostMicros === undefined
      ? {}
      : { providerTotalCostMicros: completion.usage.totalCostMicros }),
  };
}


/** Preserve recognized runtime codes and translate process errno values without exposing arbitrary exception messages. */
function managerProcessThrownFailureReason(error: unknown): string {
  const failure = executionFailureOf(error);
  if (failure !== undefined) return executionFailureReason(failure);
  if (!(error instanceof Error)) return "MANAGER_TURN_PROCESS_START_FAILED";
  if (/^(?:CLAUDE|CODEX|PERSISTENT)_[A-Z0-9_]{1,96}$/u.test(error.message)) {
    return error.message;
  }
  if (
    error.message === "MANAGER_TURN_OUTPUT_LIMIT" ||
    error.message === "MANAGER_TURN_TIMEOUT" ||
    error.message === "MANAGER_TURN_STDIN_FAILED"
  ) {
    return error.message;
  }

  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return "RUNTIME_EXECUTABLE_NOT_FOUND";
  if (code === "EACCES" || code === "EPERM") {
    return "RUNTIME_EXECUTABLE_ACCESS_DENIED";
  }
  if (code === "EINVAL") return "RUNTIME_PROCESS_ARGUMENT_INVALID";
  if (code === "EPIPE") return "MANAGER_TURN_STDIN_FAILED";
  return "MANAGER_TURN_PROCESS_START_FAILED";
}

/** Distinguish workspace permissions and exhausted storage from other preparation failures. */
function managerWorkspaceFailureReason(error: unknown): string {
  if (error instanceof Error) {

    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      return "MANAGER_WORKSPACE_ACCESS_DENIED";
    }
    if (code === "ENOSPC") return "MANAGER_WORKSPACE_STORAGE_EXHAUSTED";
    if (/^MANAGER_[A-Z0-9_]{1,96}$/u.test(error.message)) {
      return error.message;
    }
  }
  return "MANAGER_WORKSPACE_PREPARATION_FAILED";
}


/** Separate a rejected prompt input from other invalid completion/session observations. */
function managerCompletionFailureReason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "CodingAgentProtocolError") {
      return "MANAGER_TURN_PROTOCOL_INVALID";
    }
    if (/^MANAGER_TURN_[A-Z0-9_]{1,96}$/u.test(error.message)) {
      return error.message;
    }
  }
  return "MANAGER_TURN_COMPLETION_INVALID";
}


/**
 * Preserve adapter failures; classify only failures first observed at this boundary.
 */
function stableManagerTurnError(reasonCode: string, stage: ExecutionFailure["stage"], options: CodingAgentManagerTurnOptions, cause?: unknown): ExecutionFailureError {
  return runtimeExecutionFailure(cause, { cause: reasonCode, stage,
    effect: stage === "admission" ? "notStarted" : stage === "reporting" ? "completed" : "uncertain",
    recovery: stage === "transport" ? "reconcile" : "none",
    identity: { ...(options.persistentSession.sessionId === undefined ? {} : { sessionId: options.persistentSession.sessionId }) },
  });
}

/** Record optional operational evidence without allowing a diagnostic write failure to replace the turn outcome. */
async function recordManagerDiagnostic(
  diagnostics: OperationalDiagnosticsPort | undefined,
  event: Parameters<OperationalDiagnosticsPort["record"]>[0],
): Promise<{ readonly diagnosticId: string } | undefined> {
  return diagnostics?.record(event).catch(() => undefined);
}

/** Forward available adapter failure capture to the opt-in debug facility with its diagnostic and runtime identities. */
async function capturePersistentManagerFailure(
  options: Pick<
    CodingAgentManagerTurnOptions,
    "parentEnvironment" | "profile"
  >,
  error: unknown,
  diagnosticId: string | undefined,
  failureDiagnostic: ReturnType<typeof persistentCodingAgentFailureDiagnostic>,
): Promise<void> {
  const debugCapture = persistentCodingAgentDebugCapture(error);
  if (debugCapture === undefined) return;
  await captureDebugPersistentRuntimeFailure({
    environment: options.parentEnvironment,
    diagnosticId,
    runtimeKind: options.profile.runtimeKind,
    terminalFailure: debugCapture.terminalFailure,
    ...(failureDiagnostic?.runtimeSessionId === undefined
      ? {}
      : { runtimeSessionId: failureDiagnostic.runtimeSessionId }),
    ...(failureDiagnostic?.runtimeTurnId === undefined
      ? {}
      : { runtimeTurnId: failureDiagnostic.runtimeTurnId }),
  });
}

/** Carry content-safe JSON grammar detail separately from the original parser exception. */
class ManagerTurnDecisionJsonError extends Error {
  override readonly name = "ManagerTurnDecisionJsonError";
  readonly failureDetail: string;

  /** Pair a stable JSON rejection code with grammar-only detail and the original in-process cause. */
  constructor(failureDetail: string, cause: unknown) {
    super("MANAGER_TURN_DECISION_INVALID_JSON", { cause });
    this.failureDetail = failureDetail;
  }
}

/** Identify errors authored by the diagnostic grammar scanner, whose messages never quote source values. */
class ContentSafeJsonSyntaxError extends Error {
  override readonly name = "ContentSafeJsonSyntaxError";
}

/**
 * Reports grammar and UTF-16 position without copying rejected model output.
 * Native JSON.parse messages can contain a source excerpt, so they cannot be
 * persisted or delivered directly through Manager attention.
 */
function contentSafeJsonSyntaxDetail(source: string): string {
  let position = 0;

  const fail = (summary: string, at = position): never => {
    throw new ContentSafeJsonSyntaxError(`${summary} at position ${at}`);
  };

  const skipWhitespace = (): void => {
    while (
      position < source.length &&
      (source[position] === " " ||
        source[position] === "\t" ||
        source[position] === "\n" ||
        source[position] === "\r")
    ) position += 1;
  };

  const unexpected = (at = position): never => {
    if (at >= source.length) return fail("Unexpected end of JSON input", at);
    const token = source[at];
    if (token !== undefined && "{}[],:".includes(token)) {
      return fail(`Unexpected token '${token}'`, at);
    }
    if (token === '"') return fail("Unexpected token '\"'", at);
    return fail("Unexpected character", at);
  };

  // Scan syntax only: source string contents are never interpolated into diagnostic detail.
  const parseString = (): void => {
    if (source[position] !== '"') fail("Expected string");
    position += 1;
    while (position < source.length) {
      const character = source[position];
      if (character === '"') {
        position += 1;
        return;
      }
      if (character === "\\") {
        position += 1;
        if (position >= source.length) {
          fail("Unexpected end of JSON input", position);
        }
        const escape = source[position];
        if (escape === "u") {
          for (let offset = 1; offset <= 4; offset += 1) {
            const digit = source[position + offset];
            if (digit === undefined) {
              fail("Unexpected end of JSON input", source.length);
            } else if (!/[0-9a-f]/iu.test(digit)) {
              fail("Invalid Unicode escape", position + offset);
            }
          }
          position += 5;
          continue;
        }
        if (escape === undefined || !'"\\/bfnrt'.includes(escape)) {
          fail("Invalid escape sequence", position);
        }
        position += 1;
        continue;
      }
      if (character !== undefined && character.charCodeAt(0) < 0x20) {
        fail("Invalid control character in string", position);
      }
      position += 1;
    }
    fail("Unexpected end of JSON input", source.length);
  };

  const parseLiteral = (literal: "true" | "false" | "null"): void => {
    for (let offset = 0; offset < literal.length; offset += 1) {
      if (source[position + offset] !== literal[offset]) {
        fail("Invalid literal", position + offset);
      }
    }
    position += literal.length;
  };

  const parseNumber = (): void => {
    if (source[position] === "-") {
      position += 1;
      if (position >= source.length) {
        fail("Unexpected end of JSON input", position);
      }
    }
    if (source[position] === "0") {
      position += 1;
      if (/[0-9]/u.test(source[position] ?? "")) {
        fail("Unexpected number", position);
      }
    } else {
      if (!/[1-9]/u.test(source[position] ?? "")) unexpected();
      while (/[0-9]/u.test(source[position] ?? "")) position += 1;
    }
    if (source[position] === ".") {
      position += 1;
      if (!/[0-9]/u.test(source[position] ?? "")) {
        if (position >= source.length) {
          fail("Unexpected end of JSON input", position);
        }
        fail("Expected digit", position);
      }
      while (/[0-9]/u.test(source[position] ?? "")) position += 1;
    }
    if (source[position] === "e" || source[position] === "E") {
      position += 1;
      if (source[position] === "+" || source[position] === "-") position += 1;
      if (!/[0-9]/u.test(source[position] ?? "")) {
        if (position >= source.length) {
          fail("Unexpected end of JSON input", position);
        }
        fail("Expected exponent digit", position);
      }
      while (/[0-9]/u.test(source[position] ?? "")) position += 1;
    }
  };

  // The diagnostic scanner has its own depth cap; JSON.parse remains the actual decision decoder.
  const parseValue = (depth: number): void => {
    if (depth > 256) fail("JSON nesting exceeds diagnostic limit", position);
    skipWhitespace();
    if (position >= source.length) {
      fail("Unexpected end of JSON input", position);
    }
    const character = source[position];
    if (character === '"') return parseString();
    if (character === "t") return parseLiteral("true");
    if (character === "f") return parseLiteral("false");
    if (character === "n") return parseLiteral("null");
    if (character === "-" || /[0-9]/u.test(character ?? "")) {
      return parseNumber();
    }
    if (character === "{") {
      position += 1;
      skipWhitespace();
      if (source[position] === "}") {
        position += 1;
        return;
      }
      while (position < source.length) {
        if (source[position] !== '"') {
          fail("Expected property name", position);
        }
        parseString();
        skipWhitespace();
        if (source[position] !== ":") {
          if (position >= source.length) {
            fail("Unexpected end of JSON input", position);
          }
          fail("Expected ':'", position);
        }
        position += 1;
        parseValue(depth + 1);
        skipWhitespace();
        if (source[position] === "}") {
          position += 1;
          return;
        }
        if (source[position] !== ",") {
          if (position >= source.length) {
            fail("Unexpected end of JSON input", position);
          }
          fail("Expected ',' or '}'", position);
        }
        position += 1;
        skipWhitespace();
      }
      fail("Unexpected end of JSON input", position);
    }
    if (character === "[") {
      position += 1;
      skipWhitespace();
      if (source[position] === "]") {
        position += 1;
        return;
      }
      while (position < source.length) {
        parseValue(depth + 1);
        skipWhitespace();
        if (source[position] === "]") {
          position += 1;
          return;
        }
        if (source[position] !== ",") {
          if (position >= source.length) {
            fail("Unexpected end of JSON input", position);
          }
          fail("Expected ',' or ']'", position);
        }
        position += 1;
      }
      fail("Unexpected end of JSON input", position);
    }
    unexpected();
  };

  try {
    parseValue(0);
    skipWhitespace();
    if (position < source.length) {
      fail("Unexpected non-whitespace character after JSON", position);
    }
  } catch (error) {
    if (error instanceof ContentSafeJsonSyntaxError) return error.message;
    return "Invalid JSON at an unavailable position";
  }
  return "Invalid JSON at an unavailable position";
}

/** Parse a structured Manager response into bounded commands and references; downstream services still enforce current authority, versions and lifecycle. */
export function parseManagerTurnDecision(message: string): ManagerTurnDecision {
  let value: unknown;
  const normalized = message.trim();
  try {
    value = JSON.parse(normalized);
  } catch (error) {
    throw new ManagerTurnDecisionJsonError(
      contentSafeJsonSyntaxDetail(normalized),
      error,
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("MANAGER_TURN_DECISION_INVALID");
  }
  const record = value as Record<string, unknown>;
  const reply =
    typeof record.reply === "string" ? record.reply.trim() : "";
  if (
    reply.length === 0 ||
    reply.length > MAX_REPLY_CHARACTERS ||
    reply.includes("\0")
  ) {
    throw new Error("MANAGER_TURN_REPLY_INVALID");
  }
  assertManagerDecisionShape(record);
  const memoryWrites = parseManagerMemoryWrites(record.memoryWrites);
  const memoryFields = memoryWrites === undefined ? {} : { memoryWrites };
  if (record.kind === "statusAnswer") {
    if (reply !== "renderFromStatusProjection") {
      throw new Error("MANAGER_STATUS_ANSWER_INVALID");
    }
    const observedClaimKeys = statusStringArray(
      record.observedClaimKeys,
      128,
      1_024,
    );
    const forecast = record.forecast === undefined
      ? undefined
      : parseManagerForecastScenario(record.forecast);
    if (observedClaimKeys.length === 0 && forecast === undefined) {
      throw new Error("MANAGER_STATUS_ANSWER_INVALID");
    }
    return assertManagerDecisionResponseCompatibility({
      kind: "statusAnswer",
      reply: "renderFromStatusProjection",
      observedClaimKeys,
      ...memoryFields,
      ...(forecast === undefined ? {} : { forecast }),
    });
  }
  const consultantResponses = parseManagerConsultantResponses(
    record.consultantResponses,
  );
  const responseFields =
    consultantResponses === undefined
      ? memoryFields
      : { consultantResponses, ...memoryFields };
  if (record.kind === "conversation") {
    return assertManagerDecisionResponseCompatibility({
      kind: "conversation",
      reply,
      ...responseFields,
    });
  }
  const intent =
    typeof record.intent === "string" ? record.intent.trim() : "";
  if (
    intent.length === 0 ||
    intent.length > MAX_REPLY_CHARACTERS ||
    intent.includes("\0") ||
    intent === reply
  ) {
    throw new Error("MANAGER_TURN_INTENT_INVALID");
  }
  if (record.kind === "outputActions") {
    if (!Array.isArray(record.actions)) throw new Error("MANAGER_TURN_OUTPUT_ACTIONS_INVALID");
    const actions = record.actions.map(parseProjectOutputPromotion);
    if (actions.length === 0 || actions.length > 16 || new Set(actions.map(({ clientRef }) => clientRef)).size !== actions.length) {
      throw new Error("MANAGER_TURN_OUTPUT_ACTIONS_INVALID");
    }
    return assertManagerDecisionResponseCompatibility({ kind: "outputActions", intent, reply, actions, ...responseFields });
  }
  if (record.kind === "jiraActions") {
    if (!Array.isArray(record.actions)) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    const actions = record.actions.map((action, index) =>
      parseManagerJiraAction(action, intent, index)
    );
    if (
      actions.length === 0 ||
      actions.length > 16 ||
      new Set(actions.map(({ clientRef }) => clientRef)).size !== actions.length
    ) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    return assertManagerDecisionResponseCompatibility({
      kind: "jiraActions",
      intent,
      reply,
      actions,
      ...responseFields,
    });
  }
  if (record.kind === "requirementActions") {
    if (!Array.isArray(record.actions)) {
      throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
    }
    const actions = record.actions.map((action, index) =>
      parseManagerRequirementAction(action, index)
    );
    if (
      actions.length === 0 ||
      actions.length > 16 ||
      new Set(actions.map(({ clientRef }) => clientRef)).size !== actions.length
    ) {
      throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
    }
    return assertManagerDecisionResponseCompatibility({
      kind: "requirementActions",
      intent,
      reply,
      actions,
      ...responseFields,
    });
  }
  if (record.kind === "consultationActions") {
    if (!Array.isArray(record.actions)) {
      throw new Error("MANAGER_TURN_CONSULTATION_ACTIONS_INVALID");
    }
    const actions = record.actions.map((action, index) =>
      parseManagerConsultationAction(action, index)
    );
    if (
      actions.length === 0 ||
      actions.length > 16 ||
      new Set(actions.map(({ clientRef }) => clientRef)).size !== actions.length
    ) {
      throw new Error("MANAGER_TURN_CONSULTATION_ACTIONS_INVALID");
    }
    return assertManagerDecisionResponseCompatibility({
      kind: "consultationActions",
      intent,
      reply,
      actions,
      ...responseFields,
    });
  }
  if (record.kind === "planActions") {
    if (!Array.isArray(record.actions)) {
      throw new Error("MANAGER_TURN_PLAN_ACTIONS_INVALID");
    }
    const actions = record.actions.map((action, index) =>
      parseManagerPlanAction(action, index)
    );
    if (
      actions.length === 0 ||
      actions.length > 16 ||
      new Set(actions.map(({ clientRef }) => clientRef)).size !== actions.length
    ) {
      throw new Error("MANAGER_TURN_PLAN_ACTIONS_INVALID");
    }
    return assertManagerDecisionResponseCompatibility({
      kind: "planActions",
      intent,
      reply,
      actions,
      ...responseFields,
    });
  }
  if (record.kind === "projectWork") {
    if (record.workKind !== undefined) {
      throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
    }
    if (
      typeof record.iteration !== "object" ||
      record.iteration === null ||
      Array.isArray(record.iteration) ||
      typeof record.requirements !== "object" ||
      record.requirements === null ||
      Array.isArray(record.requirements) ||
      !Array.isArray(record.features)
    ) {
      throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
    }
    const iterationRecord = record.iteration as Record<string, unknown>;
    const iteration = {
      title: boundedText(iterationRecord.title, 256),
      description: boundedText(iterationRecord.description, 4_096),
    };
    const requirementsRecord = record.requirements as Record<string, unknown>;
    if (!Array.isArray(requirementsRecord.requirements)) {
      throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
    }
    const requirements = {
      desiredOutcome: boundedText(requirementsRecord.desiredOutcome, 4_096),
      requirements: requirementsRecord.requirements.map((value) => {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
        }
        const requirement = value as Record<string, unknown>;
        const priority = String(requirement.priority);
        if (!MANAGER_PRIORITIES.has(priority)) {
          throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
        }
        return {
          clientRef: boundedIdentifier(requirement.clientRef, 128),
          text: boundedText(requirement.text, 2_048),
          priority: priority as "P0" | "P1" | "P2" | "P3" | "P4",
          priorityRationale: boundedText(requirement.priorityRationale, 1_024),
        };
      }),
      assumptions: boundedTexts(requirementsRecord.assumptions, 32, 1_024),
      openQuestions: boundedTexts(requirementsRecord.openQuestions, 32, 1_024),
    };
    if (
      requirements.requirements.length === 0 ||
      requirements.requirements.length > 64 ||
      new Set(requirements.requirements.map(({ clientRef }) => clientRef)).size !==
        requirements.requirements.length
    ) {
      throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
    }
    const requirementRefs = new Set(
      requirements.requirements.map(({ clientRef }) => clientRef),
    );
    const features = record.features.map((value) => {
      if (
        typeof value !== "object" ||
        value === null ||
        Array.isArray(value)
      ) {
        throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
      }
      const assignment = value as Record<string, unknown>;
      const designSkill = assignment.designSkill;
      if (designSkill !== undefined && !isTaskDesignSkill(designSkill)) throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
      const taskDependencyWorkItemIds = optionalUniqueIdentifiers(
        assignment.taskDependencyWorkItemIds, 32, 512, "MANAGER_TURN_ASSIGNMENTS_INVALID",
      );
      const clientRef = boundedIdentifier(assignment.clientRef, 128);
      const kind = MANAGER_TASK_KINDS.has(String(assignment.kind))
        ? assignment.kind as ManagerFeatureAssignment["kind"]
        : null;
      const action: ManagerFeatureAssignment["action"] | null =
        assignment.action === "work" ||
        assignment.action === "publishPreview" ||
        assignment.action === "verifyPreview"
          ? assignment.action
          : null;
      const artifactPolicy = requiredArtifactPolicy(
        assignment.artifactPolicy,
        "MANAGER_TURN_ASSIGNMENTS_INVALID",
      );
      const previewOperationBudget = optionalPositiveInteger(
        assignment.previewOperationBudget,
        "MANAGER_TURN_ASSIGNMENTS_INVALID",
      );
      const title = boundedText(assignment.title, 256);
      const description = boundedText(assignment.description, 4_096);
      const agentId = boundedIdentifier(assignment.agentId, 512);
      const acceptanceCriteria = Array.isArray(
        assignment.acceptanceCriteria,
      )
        ? assignment.acceptanceCriteria.map((criterion) =>
            typeof criterion === "string" ? criterion.trim() : "",
          )
        : [];
      const featureRequirementRefs = Array.isArray(assignment.requirementRefs)
        ? assignment.requirementRefs.map((requirementRef) =>
            boundedIdentifier(requirementRef, 128)
          )
        : [];
      const evidenceRequirements = requiredBoundedTexts(
        assignment.evidenceRequirements,
        32,
        512,
      );
      const stopCondition = boundedText(assignment.stopCondition, 512);
      const dependsOn =
        assignment.dependsOn === undefined
          ? undefined
          : Array.isArray(assignment.dependsOn)
            ? assignment.dependsOn.map((dependency) =>
                boundedIdentifier(dependency, 128),
              )
            : null;
      const supersedesFeatureId =
        assignment.supersedesFeatureId === undefined
          ? undefined
          : boundedIdentifier(assignment.supersedesFeatureId, 512);
      const attachmentIds =
        assignment.attachmentIds === undefined
          ? undefined
          : Array.isArray(assignment.attachmentIds)
            ? assignment.attachmentIds.map((attachmentId) =>
                typeof attachmentId === "string"
                  ? attachmentId.trim()
                  : "",
              )
            : null;
      const git = optionalTaskGitContract(assignment.git, "MANAGER_TURN_ASSIGNMENTS_INVALID");
      const githubOperations = parseGitHubWriteOperations(assignment.githubOperations);
      const gitUpstreamRefresh = parseTaskGitUpstreamRefresh(assignment.gitUpstreamRefresh, assignment.action, git, assignment.remoteExecution);
      const remoteExecution = optionalRemoteExecutionPlacement(
        assignment.remoteExecution,
        "MANAGER_TURN_ASSIGNMENTS_INVALID",
      );
      if (assignment.completion !== undefined && assignment.completion !== "ownerSubmission" && assignment.completion !== "managerReview") throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
      const completion = assignment.completion as "ownerSubmission" | "managerReview" | undefined;
      const reviewTask = optionalReviewTaskContract(assignment.reviewTask);
      const deliberation = optionalAgentDeliberationContract(
        assignment.deliberation,
        "MANAGER_TURN_ASSIGNMENTS_INVALID",
      );
      if (deliberation?.chatroom !== undefined &&
        (action !== "work" || artifactPolicy !== "evidenceOnly" ||
          (dependsOn?.length ?? 0) + (taskDependencyWorkItemIds?.length ?? 0) > 0)) {
        throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
      }
      if (
        kind === null ||
        action === null ||
        acceptanceCriteria.length === 0 ||
        acceptanceCriteria.length > 32 ||
        acceptanceCriteria.some(
          (criterion) =>
            criterion.length === 0 ||
            criterion.length > 512 ||
            criterion.includes("\0"),
        ) ||
        featureRequirementRefs.length === 0 ||
        featureRequirementRefs.length > 32 ||
        new Set(featureRequirementRefs).size !== featureRequirementRefs.length ||
        featureRequirementRefs.some((requirementRef) =>
          !requirementRefs.has(requirementRef)
        ) ||
        dependsOn === null ||
        (dependsOn?.length ?? 0) + (taskDependencyWorkItemIds?.length ?? 0) > 32 ||
        (dependsOn !== undefined &&
          (dependsOn.length > 32 ||
            new Set(dependsOn).size !== dependsOn.length ||
            dependsOn.includes(clientRef))) ||
        attachmentIds === null ||
        (attachmentIds !== undefined &&
          (attachmentIds.length > 10 ||
            new Set(attachmentIds).size !== attachmentIds.length ||
            attachmentIds.some(
              (attachmentId) =>
                !/^attachment:[a-f0-9]{64}$/u.test(attachmentId),
            )))
      ) {
        throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
      }
      requirePreviewArtifactPolicy(
        action,
        artifactPolicy,
        "MANAGER_TURN_ASSIGNMENTS_INVALID",
      );
      return {
        clientRef,
        ...(completion === undefined ? {} : { completion }),
        ...(designSkill === undefined ? {} : { designSkill }),
        kind,
        action,
        artifactPolicy,
        ...(previewOperationBudget === undefined
          ? {}
          : { previewOperationBudget }),
        title,
        description,
        agentId,
        acceptanceCriteria,
        requirementRefs: featureRequirementRefs,
        evidenceRequirements,
        stopCondition,
        ...(dependsOn === undefined ? {} : { dependsOn }),
        ...(taskDependencyWorkItemIds === undefined ? {} : { taskDependencyWorkItemIds }),
        ...(supersedesFeatureId === undefined
          ? {}
          : { supersedesFeatureId }),
        ...(attachmentIds === undefined ? {} : { attachmentIds }),
        ...(reviewTask === undefined ? {} : { reviewTask }),
        ...(git === undefined ? {} : { git }),
        ...(githubOperations === undefined ? {} : { githubOperations }),
        ...(gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh }),
        ...(remoteExecution === undefined ? {} : { remoteExecution }),
        ...(deliberation === undefined ? {} : { deliberation }),
      };
    });
    const featureRefs = new Set(features.map(({ clientRef }) => clientRef));
    if (
      features.length === 0 ||
      featureRefs.size !== features.length ||
      features.some(({ dependsOn = [] }) =>
        dependsOn.some((dependency) => !featureRefs.has(dependency)),
      ) ||
      !validDeliberationAssignments(features)
    ) {
      throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
    }
    return assertManagerDecisionResponseCompatibility({
      kind: "projectWork",
      intent,
      reply,
      ...responseFields,
      requirements,
      iteration,
      features: features as readonly ManagerFeatureAssignment[],
    });
  }
  throw new Error("MANAGER_TURN_DECISION_INVALID");
}

const MANAGER_DECISION_COMMON_FIELDS = new Set([
  "kind",
  "reply",
  "consultantResponses",
  "memoryWrites",
]);

/** Reject populated fields outside the chosen decision kind, permitting null placeholders from strict provider schemas. */
function assertManagerDecisionShape(record: Readonly<Record<string, unknown>>): void {
  const kindFields: Readonly<Record<string, ReadonlySet<string>>> = {
    conversation: MANAGER_DECISION_COMMON_FIELDS,
    statusAnswer: new Set(["kind", "reply", "observedClaimKeys", "forecast", "memoryWrites"]),
    jiraActions: new Set([...MANAGER_DECISION_COMMON_FIELDS, "intent", "actions"]),
    outputActions: new Set([...MANAGER_DECISION_COMMON_FIELDS, "intent", "actions"]),
    requirementActions: new Set([...MANAGER_DECISION_COMMON_FIELDS, "intent", "actions"]),
    consultationActions: new Set([...MANAGER_DECISION_COMMON_FIELDS, "intent", "actions"]),
    planActions: new Set([...MANAGER_DECISION_COMMON_FIELDS, "intent", "actions"]),
    projectWork: new Set([
      ...MANAGER_DECISION_COMMON_FIELDS,
      "intent",
      "requirements",
      "iteration",
      "features",
    ]),
  };
  const allowed = typeof record.kind === "string" ? kindFields[record.kind] : undefined;
  if (allowed === undefined) throw new Error("MANAGER_TURN_DECISION_INVALID");
  for (const [field, value] of Object.entries(record)) {
    if (value !== undefined && value !== null && !allowed.has(field)) {
      throw new Error("MANAGER_TURN_DECISION_INVALID");
    }
  }
}

/** Accept at most eight unique memory keys with bounded content and optional positive head-version preconditions. */
function parseManagerMemoryWrites(value: unknown): readonly ManagerMemoryWrite[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 8) {
    throw new Error("MANAGER_MEMORY_WRITES_INVALID");
  }
  const writes = value.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error("MANAGER_MEMORY_WRITES_INVALID");
    }
    const record = entry as Readonly<Record<string, unknown>>;
    requireExactFields(record, [
      "key",
      "content",
      ...(record.expectedHeadVersion === undefined ? [] : ["expectedHeadVersion"]),
    ]);
    const expectedHeadVersion = record.expectedHeadVersion === undefined
      ? undefined
      : optionalPositiveInteger(record.expectedHeadVersion, "MANAGER_MEMORY_WRITES_INVALID");
    return {
      key: boundedIdentifier(record.key, 128),
      content: boundedText(record.content, 16_384),
      ...(expectedHeadVersion === undefined ? {} : { expectedHeadVersion }),
    };
  });
  if (new Set(writes.map(({ key }) => key)).size !== writes.length) {
    throw new Error("MANAGER_MEMORY_WRITES_INVALID");
  }
  return writes;
}

/** Require the forecast’s exact wire fields and bounded references, then delegate semantic validation to the domain. */
function parseManagerForecastScenario(value: unknown): ForecastScenario {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("invalid");
    }
    const record = value as Readonly<Record<string, unknown>>;
    requireExactFields(record, [
      "scenarioId",
      "version",
      "projectId",
      "inputBoundary",
      "affectedWorkRefs",
      "assumptions",
      "excludedUncertainties",
      "methodVersion",
      "confidenceClass",
      "range",
      "budgetInputRef",
      "capacityInputRef",
      "dependencyInputRefs",
      "riskRefs",
      "invalidationSubjects",
    ]);
    if (
      typeof record.range !== "object" ||
      record.range === null ||
      Array.isArray(record.range)
    ) {
      throw new Error("invalid");
    }
    const range = record.range as Readonly<Record<string, unknown>>;
    requireExactFields(range, ["earliest", "latest"]);
    const version = record.version;
    if (!Number.isSafeInteger(version)) throw new Error("invalid");
    return validateForecastScenario({
      scenarioId: statusString(record.scenarioId, 512),
      version: version as number,
      projectId: statusString(record.projectId, 512),
      inputBoundary: statusString(record.inputBoundary, 1_024),
      affectedWorkRefs: statusStringArray(record.affectedWorkRefs, 128, 1_024),
      assumptions: statusStringArray(record.assumptions, 64, 1_024),
      excludedUncertainties: statusStringArray(
        record.excludedUncertainties,
        64,
        1_024,
      ),
      methodVersion: statusString(record.methodVersion, 128),
      confidenceClass: statusString(record.confidenceClass, 128),
      range: {
        earliest: statusString(range.earliest, 128),
        latest: statusString(range.latest, 128),
      },
      budgetInputRef: statusString(record.budgetInputRef, 1_024),
      capacityInputRef: statusString(record.capacityInputRef, 1_024),
      dependencyInputRefs: statusStringArray(
        record.dependencyInputRefs,
        128,
        1_024,
      ),
      riskRefs: statusStringArray(record.riskRefs, 128, 1_024),
      invalidationSubjects: statusStringArray(
        record.invalidationSubjects,
        128,
        1_024,
      ),
    });
  } catch {
    throw new Error("MANAGER_STATUS_ANSWER_INVALID");
  }
}

/** Require the expected property count and field presence before interpreting an exact-shape payload. */
function requireExactFields(
  value: Readonly<Record<string, unknown>>,
  fields: readonly string[],
): void {
  if (
    Object.keys(value).length !== fields.length ||
    fields.some((field) => !(field in value))
  ) {
    throw new Error("invalid");
  }
}

/** Bound and deduplicate normalized strings used as status or forecast references. */
function statusStringArray(
  value: unknown,
  limit: number,
  maxLength: number,
): readonly string[] {
  if (!Array.isArray(value) || value.length > limit) {
    throw new Error("MANAGER_STATUS_ANSWER_INVALID");
  }
  const result = value.map((entry) => statusString(entry, maxLength));
  if (new Set(result).size !== result.length) {
    throw new Error("MANAGER_STATUS_ANSWER_INVALID");
  }
  return result;
}

/** Require a nonempty trimmed status value within the character limit and without NUL. */
function statusString(value: unknown, maximum: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0 || text.length > maximum || text.includes("\0")) {
    throw new Error("MANAGER_STATUS_ANSWER_INVALID");
  }
  return text;
}

/** Reject consultant follow-ups that overlap an agent activation or work-item mutation in the same decision. */
export function assertManagerDecisionResponseCompatibility<
  T extends ManagerTurnDecision,
>(
  decision: T,
): T {
  const responses = decision.consultantResponses;
  if (responses === undefined) return decision;

  const activatedAgents = new Set<string>();
  const mutatedWorkItems = new Set<string>();
  if (decision.kind === "projectWork") {
    decision.features.forEach(({ agentId }) => activatedAgents.add(agentId));
  } else if (decision.kind === "consultationActions") {
    decision.actions.forEach(({ participants }) =>
      participants.forEach(({ agentId }) => activatedAgents.add(agentId)),
    );
  } else if (decision.kind === "jiraActions") {
    decision.actions.forEach((action) => {
      if (
        action.action === "assign" ||
        action.action === "start" ||
        action.action === "handover"
      ) {
        activatedAgents.add(action.agentId);
      }
      if ("workItemId" in action) mutatedWorkItems.add(action.workItemId);
    });
  }

  if (
    responses.some(
      ({ agentId, workItemId }) =>
        activatedAgents.has(agentId) || mutatedWorkItems.has(workItemId),
    )
  ) {
    throw new Error("MANAGER_TURN_CONSULTANT_RESPONSES_INVALID");
  }
  return decision;
}

/** Parse proposal, revision or materialization references while preserving specific review-contract rejection codes. */
function parseManagerPlanAction(value: unknown, index: number): ManagerPlanAction {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("invalid");
    }
    const action = value as Record<string, unknown>;
    if (!(MANAGER_PLAN_ACTION_KINDS as readonly unknown[]).includes(action.action)) {
      throw new Error("invalid");
    }
    if (action.action === "materialize") {
      return {
        clientRef: mechanicalClientRef(action.clientRef, index, "plan-action"),
        action: "materialize",
        planId: boundedIdentifier(action.planId, 512),
        planVersionId: boundedIdentifier(action.planVersionId, 512),
        expectedVersion: positivePlanVersion(action.expectedVersion),
      };
    }
    const expectedRequirementSetVersion = positivePlanVersion(
      action.expectedRequirementSetVersion,
    );
    const common = {
      clientRef: mechanicalClientRef(action.clientRef, index, "plan-action"),
      requirementSetId: boundedIdentifier(action.requirementSetId, 512),
      requirementSetVersionId: boundedIdentifier(action.requirementSetVersionId, 512),
      expectedRequirementSetVersion,
      content: parseManagerPlanContent(action.plan),
    };
    if (action.action === "propose") {
      return { ...common, action: "propose" };
    }
    return {
      ...common,
      action: "revise",
      planId: boundedIdentifier(action.planId, 512),
      expectedVersion: positivePlanVersion(action.expectedVersion),
      parentVersionId: boundedIdentifier(action.parentVersionId, 512),
    };
  } catch (error) {
    if (error instanceof ManagerReviewContractError) throw error;
    throw new Error("MANAGER_TURN_PLAN_ACTIONS_INVALID");
  }
}

/** Validate authored iterations, work contracts and internal references without creating work or choosing owners. */
function parseManagerPlanContent(value: unknown): ManagerPlanContent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid");
  }
  const plan = value as Record<string, unknown>;
  if (!Array.isArray(plan.iterations) || !Array.isArray(plan.features)) {
    throw new Error("invalid");
  }
  const templateKind = String(plan.templateKind);
  if (!['softwareDelivery', 'research', 'managerAuthored'].includes(templateKind)) {
    throw new Error("invalid");
  }
  const iterations = plan.iterations.map((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("invalid");
    }
    const iteration = value as Record<string, unknown>;
    return {
      clientRef: boundedIdentifier(iteration.clientRef, 128),
      title: boundedText(iteration.title, 256),
      description: boundedText(iteration.description, 4_096),
    };
  });
  if (
    iterations.length === 0 ||
    new Set(iterations.map(({ clientRef }) => clientRef)).size !== iterations.length
  ) throw new Error("invalid");
  const iterationRefs = new Set(iterations.map(({ clientRef }) => clientRef));
  const features = plan.features.map((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("invalid");
    }
    const feature = value as Record<string, unknown>;
    if (feature.taskDependencyWorkItemIds !== undefined) {
      throw new Error("invalid");
    }
    const kind = String(feature.kind);
    const action = String(feature.action);
    if (
      !MANAGER_TASK_KINDS.has(kind) ||
      !["work", "publishPreview", "verifyPreview"].includes(action)
    ) throw new Error("invalid");
    const dependsOn = optionalPlanIdentifiers(feature.dependsOn, 32, 128);
    const supersedesFeatureId = feature.supersedesFeatureId === undefined
      ? undefined
      : boundedIdentifier(feature.supersedesFeatureId, 512);
    const expectedArtifacts = optionalPlanTexts(feature.expectedArtifacts, 32, 512);
    const riskRefs = optionalPlanIdentifiers(feature.riskRefs, 32, 128);
    const designSkill = feature.designSkill;
    if (designSkill !== undefined && !isTaskDesignSkill(designSkill)) throw new Error("invalid");
    const artifactPolicy = requiredArtifactPolicy(feature.artifactPolicy, "invalid");
    requirePreviewArtifactPolicy(action, artifactPolicy, "invalid");
    const previewOperationBudget = optionalPositiveInteger(
      feature.previewOperationBudget,
      "invalid",
    );
    const git = optionalTaskGitContract(feature.git, "invalid");
    const githubOperations = parseGitHubWriteOperations(feature.githubOperations);
    const gitUpstreamRefresh = parseTaskGitUpstreamRefresh(feature.gitUpstreamRefresh, feature.action, git, feature.remoteExecution);
    const remoteExecution = optionalRemoteExecutionPlacement(
      feature.remoteExecution,
      "invalid",
    );
    const reviewTask = optionalReviewTaskContract(feature.reviewTask);
    return {
      clientRef: boundedIdentifier(feature.clientRef, 128),
      iterationRef: boundedIdentifier(feature.iterationRef, 128),
      kind: kind as ManagerPlanContent["features"][number]["kind"],
      action: action as ManagerPlanContent["features"][number]["action"],
      ...(designSkill === undefined ? {} : { designSkill }),
      artifactPolicy,
      ...(previewOperationBudget === undefined
        ? {}
        : { previewOperationBudget }),
      title: boundedText(feature.title, 256),
      description: boundedText(feature.description, 4_096),
      agentId: boundedIdentifier(feature.agentId, 512),
      requirementRefs: requiredPlanIdentifiers(feature.requirementRefs, 32, 128),
      acceptanceCriterionRefs: requiredPlanIdentifiers(
        feature.acceptanceCriterionRefs,
        32,
        128,
      ),
      acceptanceCriteria: requiredPlanTexts(feature.acceptanceCriteria, 32, 1_024),
      evidenceRequirements: requiredPlanTexts(feature.evidenceRequirements, 32, 512),
      stopCondition: boundedText(feature.stopCondition, 512),
      ...(reviewTask === undefined ? {} : { reviewTask }),
      ...(dependsOn === undefined ? {} : { dependsOn }),
      ...(supersedesFeatureId === undefined ? {} : { supersedesFeatureId }),
      ...(expectedArtifacts === undefined ? {} : { expectedArtifacts }),
      ...(riskRefs === undefined ? {} : { riskRefs }),
      ...(git === undefined ? {} : { git }),
      ...(githubOperations === undefined ? {} : { githubOperations }),
      ...(gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh }),
      ...(remoteExecution === undefined ? {} : { remoteExecution }),
    };
  });
  const featureRefs = new Set(features.map(({ clientRef }) => clientRef));
  if (
    features.length === 0 ||
    featureRefs.size !== features.length ||
    features.some(({ clientRef, iterationRef, dependsOn = [] }) =>
      !iterationRefs.has(iterationRef) ||
      dependsOn.includes(clientRef) ||
      dependsOn.some((ref) => !featureRefs.has(ref))
    )
  ) throw new Error("invalid");
  return {
    templateKind: templateKind as ManagerPlanContent["templateKind"],
    templateVersion: boundedText(plan.templateVersion, 256),
    iterations,
    features,
    assumptions: planTexts(plan.assumptions, 64, 1_024),
    openQuestions: planTexts(plan.openQuestions, 64, 1_024),
    risks: planTexts(plan.risks, 64, 1_024),
  };
}

/** Require a positive safe integer for a plan’s optimistic version precondition. */
function positivePlanVersion(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error("invalid");
  return Number(value);
}

/** Normalize a bounded list of plan text entries, allowing an empty list. */
function planTexts(value: unknown, limit: number, maxLength: number): readonly string[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error("invalid");
  return value.map((entry) => boundedText(entry, maxLength));
}

/** Require at least one bounded entry for mandatory plan evidence or acceptance text. */
function requiredPlanTexts(value: unknown, limit: number, maxLength: number): readonly string[] {
  const values = planTexts(value, limit, maxLength);
  if (values.length === 0) throw new Error("invalid");
  return values;
}

/** Preserve an omitted plan text field instead of synthesizing an empty list. */
function optionalPlanTexts(value: unknown, limit: number, maxLength: number): readonly string[] | undefined {
  return value === undefined ? undefined : planTexts(value, limit, maxLength);
}

/** Require a nonempty, bounded and unique set of plan references. */
function requiredPlanIdentifiers(value: unknown, limit: number, maxLength: number): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > limit) throw new Error("invalid");
  const values = value.map((entry) => boundedIdentifier(entry, maxLength));
  if (new Set(values).size !== values.length) throw new Error("invalid");
  return values;
}

/** Validate supplied plan references while keeping omission distinct from an explicit empty list. */
function optionalPlanIdentifiers(value: unknown, limit: number, maxLength: number): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > limit) throw new Error("invalid");
  const values = value.map((entry) => boundedIdentifier(entry, maxLength));
  if (new Set(values).size !== values.length) throw new Error("invalid");
  return values;
}

/** Translate any malformed requirement action to its stable command-family rejection code. */
function parseManagerRequirementAction(
  value: unknown,
  index: number,
): ManagerRequirementAction {
  try {
    return parseManagerRequirementActionValue(value, index);
  } catch {
    throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
  }
}

/** Decode create, revise, propose or withdraw with the references and version preconditions each operation needs. */
function parseManagerRequirementActionValue(
  value: unknown,
  index: number,
): ManagerRequirementAction {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
  }
  const action = value as Record<string, unknown>;
  const clientRef = mechanicalClientRef(
    action.clientRef,
    index,
    "requirement-action",
  );
  if (!(MANAGER_REQUIREMENT_ACTION_KINDS as readonly unknown[]).includes(action.action)) {
    throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
  }
  if (action.action === "create") {
    return {
      clientRef,
      action: "create",
      content: parseRequirementSetContent(action.content),
    };
  }
  const requirementSetId = boundedIdentifier(action.requirementSetId, 512);
  if (!Number.isInteger(action.expectedVersion) || Number(action.expectedVersion) < 1) {
    throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
  }
  const expectedVersion = Number(action.expectedVersion);
  if (action.action === "revise") {
    const impactAssessment = action.impactAssessment === undefined
      ? undefined
      : parseRequirementImpactAssessment(action.impactAssessment);
    return {
      clientRef,
      action: "revise",
      requirementSetId,
      expectedVersion,
      parentVersionId: boundedIdentifier(action.parentVersionId, 512),
      content: parseRequirementSetContent(action.content),
      ...(impactAssessment === undefined ? {} : { impactAssessment }),
    };
  }
  const versionId = boundedIdentifier(action.versionId, 512);
  if (action.action === "propose") {
    return {
      clientRef,
      action: "propose",
      requirementSetId,
      expectedVersion,
      versionId,
    };
  }
  return {
    clientRef,
    action: "withdraw",
    requirementSetId,
    expectedVersion,
    versionId,
    reasonRef: boundedIdentifier(action.reasonRef, 512),
  };
}

/** Require bounded, unique entries for every declared impact category, including unknowns and safe-boundary holds. */
function parseRequirementImpactAssessment(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
  }
  const assessment = value as Record<string, unknown>;

  const values = (field: string): readonly string[] => {
    const entries = assessment[field];
    if (!Array.isArray(entries) || entries.length > 128) {
      throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
    }
    const parsed = entries.map((entry) => boundedText(entry, 1_024));
    if (new Set(parsed).size !== parsed.length) {
      throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
    }
    return parsed;
  };
  return {
    scheduleEffects: values("scheduleEffects"),
    budgetEffects: values("budgetEffects"),
    reworkRefs: values("reworkRefs"),
    riskRefs: values("riskRefs"),
    approvalRefs: values("approvalRefs"),
    safeBoundaryHolds: values("safeBoundaryHolds"),
    unknownCategories: values("unknownCategories"),
  };
}

/** Validate the exact participants, independent-response contract and authored limits, including Planning Studio’s minimum participation. */
function parseManagerConsultationAction(
  value: unknown,
  index: number,
): ManagerConsultationAction {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("invalid");
    }
    const action = value as Record<string, unknown>;
    if (!(MANAGER_CONSULTATION_ACTION_KINDS as readonly unknown[]).includes(action.action)) {
      throw new Error("invalid");
    }
    if (!Array.isArray(action.participants) || action.participants.length === 0 || action.participants.length > 8) {
      throw new Error("invalid");
    }
    const participants = action.participants.map((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid");
      const participant = value as Record<string, unknown>;
      return {
        agentId: boundedIdentifier(participant.agentId, 512),
        perspectives: requiredBoundedTexts(
          participant.perspectives,
          32,
          256,
          "MANAGER_TURN_CONSULTATION_ACTIONS_INVALID",
        ),
      };
    });
    if (new Set(participants.map(({ agentId }) => agentId)).size !== participants.length) {
      throw new Error("invalid");
    }
    const bounds = action.bounds as Record<string, unknown> | undefined;
    if (
      bounds === undefined ||
      typeof bounds !== "object" ||
      Array.isArray(bounds) ||
      !Number.isSafeInteger(bounds.maxParticipants) ||
      !Number.isSafeInteger(bounds.maxRounds) ||
      !Number.isSafeInteger(bounds.maxTokens) ||
      !Number.isSafeInteger(bounds.maxCostMinor) ||
      !Number.isSafeInteger(bounds.maxWallTimeMs) ||
      Number(bounds.maxParticipants) < participants.length ||
      Number(bounds.maxParticipants) > 8 ||
      Number(bounds.maxRounds) < 1 || Number(bounds.maxRounds) > 3 ||
      Number(bounds.maxTokens) < 1 ||
      Number(bounds.maxCostMinor) < 0 ||
      Number(bounds.maxWallTimeMs) < 1 ||
      action.independentResponses !== true ||
      (action.action === "startPlanningStudio" &&
        (participants.length < 2 || Number(bounds.maxRounds) < 2))
    ) throw new Error("invalid");
    if (!["softwareDelivery", "research", "managerAuthored"].includes(String(action.templateKind))) {
      throw new Error("invalid");
    }
    const optionalPlanVersionId = action.planVersionId === undefined
      ? {}
      : { planVersionId: boundedIdentifier(action.planVersionId, 512) };
    return {
      clientRef: mechanicalClientRef(
        action.clientRef,
        index,
        "consultation-action",
      ),
      action: action.action as ManagerConsultationAction["action"],
      purpose: boundedText(action.purpose, 2_048),
      question: boundedText(action.question, 4_096),
      requirementSetId: boundedIdentifier(action.requirementSetId, 512),
      requirementSetVersionId: boundedIdentifier(action.requirementSetVersionId, 512),
      ...optionalPlanVersionId,
      templateKind: action.templateKind as ManagerConsultationAction["templateKind"],
      requiredPerspectives: requiredBoundedTexts(action.requiredPerspectives, 32, 256),
      participants,
      evidenceRequirements: requiredBoundedTexts(action.evidenceRequirements, 32, 512),
      outputSchemaId: boundedIdentifier(action.outputSchemaId, 512),
      evidenceSchemaId: boundedIdentifier(action.evidenceSchemaId, 512),
      bounds: {
        maxParticipants: Number(bounds.maxParticipants),
        maxRounds: Number(bounds.maxRounds),
        maxTokens: Number(bounds.maxTokens),
        maxCostMinor: Number(bounds.maxCostMinor),
        maxWallTimeMs: Number(bounds.maxWallTimeMs),
      },
      stopCondition: boundedText(action.stopCondition, 512),
      independentResponses: true,
    };
  } catch {
    throw new Error("MANAGER_TURN_CONSULTATION_ACTIONS_INVALID");
  }
}

/** Apply wire-size constraints and construct a validation-only domain aggregate; no requirement set is persisted here. */
function parseRequirementSetContent(value: unknown): RequirementSetContent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
  }
  const record = value as Record<string, unknown>;
  const arrayFields = [
    "functionalRequirements",
    "nonfunctionalRequirements",
    "constraints",
    "exclusions",
    "priorities",
    "assumptions",
    "openQuestions",
    "acceptanceCriteria",
    "risks",
    "dependencies",
    "sources",
  ] as const;
  if (
    typeof record.desiredOutcome !== "string" ||
    record.desiredOutcome.trim().length === 0 ||
    record.desiredOutcome.length > 4_096 ||
    arrayFields.some((field) =>
      !Array.isArray(record[field]) || (record[field] as unknown[]).length > 64
    ) ||
    typeof record.extension !== "object" ||
    record.extension === null ||
    Array.isArray(record.extension)
  ) {
    throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
  }
  assertRequirementJsonBounds(value);
  const content = value as RequirementSetContent;
  try {
    createRequirementSet({
      requirementSetId: "requirement-set:parser-validation",
      tenantId: "parser",
      projectId: "parser",
      versionId: "requirement-version:parser-validation",
      contentHash: "parser-validation",
      content,
      authoredBy: { kind: "agent", id: "agent:parser-validation" },
      contextReceiptId: "context-receipt:parser-validation",
      classification: ["internal"],
      retentionPolicyId: "retention:parser-validation",
      policyVersion: "policy:parser-validation",
      createdAt: "1970-01-01T00:00:00.000Z",
    });
  } catch {
    throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
  }
  return content;
}

/** Recursively bound requirement values and array sizes; this walk does not impose a nesting-depth or object-property limit. */
function assertRequirementJsonBounds(value: unknown): void {
  if (typeof value === "string") {
    if (value.trim().length === 0 || value.length > 4_096 || value.includes("\0")) {
      throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
    }
    return;
  }
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 64) {
      throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
    }
    value.forEach(assertRequirementJsonBounds);
    return;
  }
  if (typeof value !== "object") {
    throw new Error("MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID");
  }
  Object.values(value as Record<string, unknown>).forEach(
    assertRequirementJsonBounds,
  );
}

/** Keep omitted responses optional and normalize malformed response batches to a stable rejection. */
function parseManagerConsultantResponses(
  value: unknown,
): readonly ManagerConsultantResponse[] | undefined {
  if (value === undefined) return undefined;
  try {
    return parseManagerConsultantResponsesValue(value);
  } catch {
    throw new Error("MANAGER_TURN_CONSULTANT_RESPONSES_INVALID");
  }
}

/** Validate up to eight versioned work references with unique client references and one response per agent. */
function parseManagerConsultantResponsesValue(
  value: unknown,
): readonly ManagerConsultantResponse[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    throw new Error("invalid");
  }
  const responses = value.map((candidate, index) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new Error("MANAGER_TURN_CONSULTANT_RESPONSES_INVALID");
    }
    const response = candidate as Record<string, unknown>;
    if (
      !Number.isInteger(response.expectedVersion) ||
      Number(response.expectedVersion) < 0
    ) {
      throw new Error("MANAGER_TURN_CONSULTANT_RESPONSES_INVALID");
    }
    return {
      clientRef: mechanicalClientRef(
        response.clientRef,
        index,
        "consultant-response",
      ),
      agentId: boundedIdentifier(response.agentId, 512),
      workItemId: boundedIdentifier(response.workItemId, 512),
      expectedVersion: Number(response.expectedVersion),
    };
  });
  if (
    new Set(responses.map(({ clientRef }) => clientRef)).size !==
      responses.length ||
    new Set(responses.map(({ agentId }) => agentId)).size !== responses.length
  ) {
    throw new Error("MANAGER_TURN_CONSULTANT_RESPONSES_INVALID");
  }
  return responses;
}

/** Normalize Jira parsing failures while retaining distinct review authorization and review-contract errors. */
function parseManagerJiraAction(
  value: unknown,
  fallbackReason: string,
  index: number,
): ManagerJiraAction {
  try {
    return parseManagerJiraActionValue(value, fallbackReason, index);
  } catch (error) {
    if (error instanceof ManagerReviewContractError) throw error;
    throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
  }
}

/** Decode work mutations with action-specific contracts and preconditions; parsing does not execute or authorize the mutation. */
function parseManagerJiraActionValue(
  value: unknown,
  fallbackReason: string,
  index: number,
): ManagerJiraAction {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
  }
  const action = value as Record<string, unknown>;
  if ((action.githubOperations !== undefined || action.gitUpstreamRefresh !== undefined) &&
      !["update", "start", "handover"].includes(String(action.action))) {
    throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
  }
  const clientRef = mechanicalClientRef(action.clientRef, index, "jira-action");
  const reason = managerJiraActionReason(action.reason, fallbackReason);
  // ADR-270: work is created only as flat plan Tasks; jiraActions mutate existing Tasks.
  if (action.taskDependencyWorkItemIds !== undefined || action.action === "createFeature" || action.action === "createTask") {
    throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
  }
  const workItemId = boundedIdentifier(action.workItemId, 512);
  const expectedVersion = action.expectedVersion;
  if (!Number.isInteger(expectedVersion) || Number(expectedVersion) < 0) {
    throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
  }
  const base = {
    clientRef,
    workItemId,
    expectedVersion: Number(expectedVersion),
    reason,
  };
  if (action.action === "update") {
    const title = action.title === undefined
      ? undefined
      : boundedText(action.title, 256);
    const description = action.description === undefined
      ? undefined
      : boundedText(action.description, 4_096);
    const priority = action.priority === undefined
      ? undefined
      : ["P0", "P1", "P2", "P3", "P4"].includes(String(action.priority))
        ? action.priority as "P0" | "P1" | "P2" | "P3" | "P4"
        : null;
    // Updating any execution-contract field requires the complete core contract, preventing partial scope rewrites.
    const requiredContractFields = [
      action.taskAction,
      action.acceptanceCriteria,
      action.evidenceRequirements,
      action.stopCondition,
    ];
    const hasAnyContractField = [
      ...requiredContractFields,
      action.artifactPolicy,
      action.previewOperationBudget,
      action.remoteExecution,
      action.git,
      action.githubOperations,
      action.gitUpstreamRefresh,
    ].some((field) => field !== undefined);
    const hasEveryContractField = requiredContractFields.every(
      (field) => field !== undefined,
    );
    const taskAction = !hasAnyContractField
      ? undefined
      : ["work", "publishPreview", "verifyPreview"].includes(
          String(action.taskAction),
        )
        ? action.taskAction as "work" | "publishPreview" | "verifyPreview"
        : null;
    const artifactPolicy = optionalArtifactPolicy(
      action.artifactPolicy,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const previewOperationBudget = optionalPositiveInteger(
      action.previewOperationBudget,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const git = optionalTaskGitContract(action.git, "MANAGER_TURN_JIRA_ACTIONS_INVALID");
    const githubOperations = parseGitHubWriteOperations(action.githubOperations);
    const gitUpstreamRefresh = parseTaskGitUpstreamRefresh(action.gitUpstreamRefresh, action.taskAction, git, action.remoteExecution);
    const remoteExecution = optionalRemoteExecutionPlacement(
      action.remoteExecution,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const acceptanceCriteria = !hasAnyContractField
      ? undefined
      : requiredBoundedTexts(
          action.acceptanceCriteria,
          32,
          1_024,
          "MANAGER_TURN_JIRA_ACTIONS_INVALID",
        );
    const evidenceRequirements = !hasAnyContractField
      ? undefined
      : requiredBoundedTexts(
          action.evidenceRequirements,
          32,
          512,
          "MANAGER_TURN_JIRA_ACTIONS_INVALID",
        );
    const stopCondition = !hasAnyContractField
      ? undefined
      : boundedText(action.stopCondition, 512);
    if (
      priority === null ||
      taskAction === null ||
      (hasAnyContractField && !hasEveryContractField) ||
      (hasAnyContractField && artifactPolicy === undefined) ||
      (title === undefined &&
        description === undefined &&
        priority === undefined &&
        !hasAnyContractField)
    ) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    if (taskAction !== undefined && artifactPolicy !== undefined) {
      requirePreviewArtifactPolicy(
        taskAction,
        artifactPolicy,
        "MANAGER_TURN_JIRA_ACTIONS_INVALID",
      );
    }
    return {
      ...base,
      action: "update",
      ...(title === undefined ? {} : { title }),
      ...(description === undefined ? {} : { description }),
      ...(priority === undefined ? {} : { priority }),
      ...(taskAction === undefined
        ? {}
        : {
            taskAction,
            ...(artifactPolicy === undefined ? {} : { artifactPolicy }),
            ...(previewOperationBudget === undefined
              ? {}
              : { previewOperationBudget }),
            ...(git === undefined ? {} : { git }),
            ...(githubOperations === undefined ? {} : { githubOperations }),
            ...(gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh }),
            ...(remoteExecution === undefined ? {} : { remoteExecution }),
            acceptanceCriteria: acceptanceCriteria!,
            evidenceRequirements: evidenceRequirements!,
            stopCondition: stopCondition!,
          }),
    };
  }
  if (action.action === "assign") {
    return {
      ...base,
      action: "assign",
      agentId: boundedIdentifier(action.agentId, 512),
    };
  }
  if (action.action === "start") {
    const artifactPolicy = requiredArtifactPolicy(
      action.artifactPolicy,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const previewOperationBudget = optionalPositiveInteger(
      action.previewOperationBudget,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const git = optionalTaskGitContract(action.git, "MANAGER_TURN_JIRA_ACTIONS_INVALID");
    const githubOperations = parseGitHubWriteOperations(action.githubOperations);
    const gitUpstreamRefresh = parseTaskGitUpstreamRefresh(action.gitUpstreamRefresh, action.taskAction, git, action.remoteExecution);
    const remoteExecution = optionalRemoteExecutionPlacement(
      action.remoteExecution,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    if (
      !["work", "publishPreview", "verifyPreview"].includes(
        String(action.taskAction),
      ) ||
      !MANAGER_TASK_KINDS.has(String(action.kind)) ||
      !Array.isArray(action.acceptanceCriteria) ||
      action.acceptanceCriteria.length === 0 ||
      action.acceptanceCriteria.length > 32 ||
      !Array.isArray(action.evidenceRequirements) ||
      action.evidenceRequirements.length === 0 ||
      action.evidenceRequirements.length > 32
    ) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    requirePreviewArtifactPolicy(
      action.taskAction,
      artifactPolicy,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const acceptanceCriteria = action.acceptanceCriteria.map((criterion) =>
      boundedText(criterion, 1_024)
    );
    const evidenceRequirements = requiredBoundedTexts(
      action.evidenceRequirements,
      32,
      512,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const stopCondition = boundedText(action.stopCondition, 512);
    const dependencyWorkItemIds = optionalUniqueIdentifiers(
      action.dependencyWorkItemIds,
      32,
      512,
    );
    if (dependencyWorkItemIds === undefined) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    return {
      ...base,
      action: "start",
      agentId: boundedIdentifier(action.agentId, 512),
      taskAction: action.taskAction as
        | "work"
        | "publishPreview"
        | "verifyPreview",
      artifactPolicy,
      ...(previewOperationBudget === undefined
        ? {}
        : { previewOperationBudget }),
      kind: action.kind as Extract<ManagerJiraAction, {
        readonly action: "start";
      }>["kind"],
      acceptanceCriteria,
      evidenceRequirements,
      stopCondition,
      dependencyWorkItemIds,
      ...(git === undefined ? {} : { git }),
      ...(githubOperations === undefined ? {} : { githubOperations }),
      ...(gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh }),
      ...(remoteExecution === undefined ? {} : { remoteExecution }),
    };
  }
  if (action.action === "handover") {
    const artifactPolicy = requiredArtifactPolicy(
      action.artifactPolicy,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const previewOperationBudget = optionalPositiveInteger(
      action.previewOperationBudget,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const git = optionalTaskGitContract(action.git, "MANAGER_TURN_JIRA_ACTIONS_INVALID");
    const githubOperations = parseGitHubWriteOperations(action.githubOperations);
    const gitUpstreamRefresh = parseTaskGitUpstreamRefresh(action.gitUpstreamRefresh, action.taskAction, git, action.remoteExecution);
    const remoteExecution = optionalRemoteExecutionPlacement(
      action.remoteExecution,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    if (
      !["work", "publishPreview", "verifyPreview"].includes(
        String(action.taskAction),
      ) ||
      !MANAGER_TASK_KINDS.has(String(action.kind)) ||
      !Array.isArray(action.acceptanceCriteria) ||
      action.acceptanceCriteria.length === 0 ||
      action.acceptanceCriteria.length > 32 ||
      !Array.isArray(action.evidenceRequirements) ||
      action.evidenceRequirements.length === 0 ||
      action.evidenceRequirements.length > 32
    ) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    requirePreviewArtifactPolicy(
      action.taskAction,
      artifactPolicy,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const acceptanceCriteria = action.acceptanceCriteria.map((criterion) =>
      boundedText(criterion, 1_024),
    );
    const evidenceRequirements = requiredBoundedTexts(
      action.evidenceRequirements,
      32,
      512,
      "MANAGER_TURN_JIRA_ACTIONS_INVALID",
    );
    const stopCondition = boundedText(action.stopCondition, 512);
    return {
      ...base,
      action: "handover",
      agentId: boundedIdentifier(action.agentId, 512),
      taskAction: action.taskAction as
        | "work"
        | "publishPreview"
        | "verifyPreview",
      artifactPolicy,
      ...(previewOperationBudget === undefined
        ? {}
        : { previewOperationBudget }),
      kind: action.kind as Extract<ManagerJiraAction, {
        readonly action: "handover";
      }>["kind"],
      acceptanceCriteria,
      evidenceRequirements,
      stopCondition,
      ...(git === undefined ? {} : { git }),
      ...(githubOperations === undefined ? {} : { githubOperations }),
      ...(gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh }),
      ...(remoteExecution === undefined ? {} : { remoteExecution }),
    };
  }
  if (action.action === "block") {
    if (!MANAGER_BLOCK_WAIT_KINDS.has(String(action.waitKind))) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    return {
      ...base,
      action: "block",
      waitKind: action.waitKind as Extract<ManagerJiraAction, {
        readonly action: "block";
      }>["waitKind"],
    };
  }
  if (action.action === "clearBlock") {
    return { ...base, action: "clearBlock" };
  }
  if (action.action === "link") {
    if (
      !MANAGER_RELATIONSHIP_KINDS.has(String(action.relationshipKind)) ||
      typeof action.hard !== "boolean"
    ) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    return {
      ...base,
      action: "link",
      targetWorkItemId: boundedIdentifier(action.targetWorkItemId, 512),
      relationshipKind: action.relationshipKind as Extract<ManagerJiraAction, {
        readonly action: "link";
      }>["relationshipKind"],
      hard: action.hard,
    };
  }
  if (action.action === "requestChanges") {
    if (
      !Array.isArray(action.affectedCheckKeys) ||
      action.affectedCheckKeys.length === 0 ||
      action.affectedCheckKeys.length > 32
    ) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    const affectedCheckKeys = action.affectedCheckKeys.map((key) =>
      boundedIdentifier(key, 256),
    );
    if (new Set(affectedCheckKeys).size !== affectedCheckKeys.length) {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    return { ...base, action: "requestChanges", affectedCheckKeys };
  }
  if (action.action === "reopen") {
    if (action.target !== "READY" && action.target !== "IN_PROGRESS") {
      throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
    }
    return { ...base, action: "reopen", target: action.target };
  }
  if (action.action === "cancel" && action.effectsReconciled === true) {
    return { ...base, action: "cancel", effectsReconciled: true };
  }
  if (action.action === "close" && action.downstreamAcknowledged === true) {
    return { ...base, action: "close", downstreamAcknowledged: true };
  }
  throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
}

/** Use the Manager-authored intent when a reason is absent, otherwise require bounded explicit reason text. */
function managerJiraActionReason(value: unknown, fallbackReason: string): string {
  if (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim().length === 0)
  ) {
    return fallbackReason;
  }
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason.length === 0 || reason.length > 512 || reason.includes("\0")) {
    throw new Error("MANAGER_TURN_JIRA_ACTIONS_INVALID");
  }
  return reason;
}

const MANAGER_TASK_KINDS = new Set<string>(
  WORK_ITEM_KINDS.filter((kind) => kind !== "epic" && kind !== "feature"),
);

const MANAGER_BLOCK_WAIT_KINDS = new Set<string>([
  "DEPENDENCY",
  "WORK_ITEM",
  "REVIEW",
  "APPROVAL",
  "USER_INPUT",
  "EXTERNAL_SYSTEM",
  "TIME",
  "CAPACITY",
  "HANDOFF",
  "RECONCILIATION",
]);

const MANAGER_RELATIONSHIP_KINDS = new Set<string>([
  "depends_on",
  "blocks",
  "relates_to",
  "duplicates",
  "produces_for",
  "reviews",
  "validates",
  "supersedes",
]);

const MANAGER_PRIORITIES = new Set<string>(["P0", "P1", "P2", "P3", "P4"]);

/** Normalize optional-content assignment lists with a maximum entry count and per-entry text bound. */
function boundedTexts(
  value: unknown,
  limit: number,
  maxLength: number,
): readonly string[] {
  if (!Array.isArray(value) || value.length > limit) {
    throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
  }
  return value.map((entry) => boundedText(entry, maxLength));
}

/** Require a nonempty list for authored acceptance or evidence requirements and bound each entry. */
function requiredBoundedTexts(
  value: unknown,
  limit: number,
  maxLength: number,
  errorCode = "MANAGER_TURN_ASSIGNMENTS_INVALID",
): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > limit) {
    throw new Error(errorCode);
  }
  return value.map((entry) => boundedText(entry, maxLength));
}

/** Validate supplied reference lists without converting omission into an explicit empty dependency set. */
function optionalUniqueIdentifiers(
  value: unknown,
  limit: number,
  maxLength: number,
  errorCode = "MANAGER_TURN_JIRA_ACTIONS_INVALID",
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > limit) {
    throw new Error(errorCode);
  }
  const entries = value.map((entry) => boundedIdentifier(entry, maxLength));
  if (new Set(entries).size !== entries.length) {
    throw new Error(errorCode);
  }
  return entries;
}

/** Trim authored text and reject empty, overlong or NUL-containing values. */
function boundedText(value: unknown, maximum: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0 || text.length > maximum || text.includes("\0")) {
    throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
  }
  return text;
}

/** Restrict bounded references to the identifier alphabet used by decision contracts. */
function boundedIdentifier(value: unknown, maximum: number): string {
  const identifier = boundedText(value, maximum);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(identifier)) {
    throw new Error("MANAGER_TURN_ASSIGNMENTS_INVALID");
  }
  return identifier;
}

/** Generate only a missing batch-local reference from its position; preserve and validate an explicitly supplied reference. */
function mechanicalClientRef(
  value: unknown,
  index: number,
  prefix: string,
): string {
  if (value === undefined || value === null || value === "") {
    return `${prefix}-${index + 1}`;
  }
  if (typeof value === "string" && value.trim().length === 0) {
    return `${prefix}-${index + 1}`;
  }
  return boundedIdentifier(value, 128);
}

/** Accept only a declared artifact policy, preserving absence for callers that permit it. */
function optionalArtifactPolicy(
  value: unknown,
  reasonCode: string,
): "evidenceOnly" | "workspaceChanges" | "projectOutput" | undefined {
  if (value === undefined) return undefined;
  if (
    value !== "evidenceOnly" &&
    value !== "workspaceChanges" &&
    value !== "projectOutput"
  ) {
    throw new Error(reasonCode);
  }
  return value;
}

/** Require the author to choose an artifact policy rather than inferring it from the work description. */
function requiredArtifactPolicy(
  value: unknown,
  reasonCode: string,
): "evidenceOnly" | "workspaceChanges" | "projectOutput" {
  const policy = optionalArtifactPolicy(value, reasonCode);
  if (policy === undefined) throw new Error(reasonCode);
  return policy;
}

/** Apply the domain’s compatibility rule between Preview actions and their artifact policy. */
function requirePreviewArtifactPolicy(
  action: unknown,
  policy: "evidenceOnly" | "workspaceChanges" | "projectOutput",
  reasonCode: string,
): void {
  if (
    !validPreviewArtifactPolicy(typeof action === "string" ? action : undefined, policy)
  ) {
    throw new Error(reasonCode);
  }
}

/** Validate an optional positive safe-integer budget or version without inventing a default. */
function optionalPositiveInteger(
  value: unknown,
  reasonCode: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error(reasonCode);
  }
  return Number(value);
}

/** Delegate review parsing and distinguish an invalid authorization reference from other invalid review fields. */
function optionalReviewTaskContract(
  value: unknown,
): ReviewTaskContract | undefined {
  if (value === undefined) return undefined;
  try {
    return parseReviewTaskContract(value);
  } catch (error) {
    throw new ManagerReviewContractError(
      error instanceof TaskReviewInvariantError &&
      error.reasonCode === "REVIEW_AUTHORIZATION_REF_INVALID"
        ? "MANAGER_TURN_REVIEW_AUTHORIZATION_INVALID"
        : "MANAGER_TURN_REVIEW_CONTRACT_INVALID",
    );
  }
}

/** Validate explicit participants, contribution bounds and chatroom roles, normalizing supported null schema placeholders. */
function optionalAgentDeliberationContract(
  value: unknown,
  reasonCode: string,
): AgentDeliberationContract | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(reasonCode);
  }
  const record = value as Record<string, unknown>;
  if (
    !Array.isArray(record.participantAgentIds) ||
    record.participantAgentIds.length < 1 ||
    record.participantAgentIds.length > 16
  ) throw new Error(reasonCode);
  const participantAgentIds = record.participantAgentIds.map((agentId) =>
    boundedIdentifier(agentId, 512)
  );
  const maxContributionsPerParticipant = Number(
    record.maxContributionsPerParticipant,
  );
  const maxContributionBytes = Number(record.maxContributionBytes);
  let chatroom;
  try {
    const wireRoom = record.chatroom;
    const normalizedRoom = wireRoom && typeof wireRoom === "object" && !Array.isArray(wireRoom)
      ? Object.fromEntries(Object.entries(wireRoom).filter(([key, entry]) =>
        !(entry === null && ["mode", "participantBriefs", "summarizerAgentId", "requirePeerReply"].includes(key)))) : wireRoom;
    chatroom = normalizedRoom == null ? undefined : parseChatroomContract(normalizedRoom);
  }
  catch { throw new Error(reasonCode); }
  if (participantAgentIds.length < (chatroom?.mode === "research" ? 1 : 2) ||
    (chatroom?.summarizerAgentId !== undefined && !participantAgentIds.includes(chatroom.summarizerAgentId)) ||
    (chatroom?.participantBriefs !== undefined && (chatroom.participantBriefs.length !== participantAgentIds.length ||
      new Set(chatroom.participantBriefs.map((item) => item.agentId)).size !== participantAgentIds.length ||
      chatroom.participantBriefs.some((item) => !participantAgentIds.includes(item.agentId))))) throw new Error(reasonCode);
  if (chatroom !== undefined && (record.technicalCollaboration === true || maxContributionsPerParticipant < 2)) {
    throw new Error(reasonCode);
  }
  if (record.technicalCollaboration != null &&
      typeof record.technicalCollaboration !== "boolean") throw new Error(reasonCode);
  if (
    new Set(participantAgentIds).size !== participantAgentIds.length ||
    !Number.isSafeInteger(maxContributionsPerParticipant) ||
    maxContributionsPerParticipant < 1 ||
    maxContributionsPerParticipant > 8 ||
    !Number.isSafeInteger(maxContributionBytes) ||
    maxContributionBytes < 256 ||
    maxContributionBytes > 4_096
  ) throw new Error(reasonCode);
  return {
    sessionId: boundedIdentifier(record.sessionId, 128),
    topic: boundedText(record.topic, 1_024),
    participantAgentIds,
    maxContributionsPerParticipant,
    maxContributionBytes,
    ...(chatroom === undefined ? {} : { chatroom }),
    ...(record.technicalCollaboration == null ? {} : {
      technicalCollaboration: record.technicalCollaboration as boolean,
    }),
  };
}

/** Require matching contracts for each shared session and an assignment for every declared participant. */
function validDeliberationAssignments(
  features: readonly {
    readonly agentId: string;
    readonly deliberation?: AgentDeliberationContract;
  }[],
): boolean {
  const sessions = new Map<string, AgentDeliberationContract>();
  for (const feature of features) {
    const contract = feature.deliberation;
    if (contract === undefined) continue;
    if (!contract.participantAgentIds.includes(feature.agentId)) return false;
    const existing = sessions.get(contract.sessionId);
    if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(contract)) {
      return false;
    }
    sessions.set(contract.sessionId, contract);
  }
  for (const contract of sessions.values()) {
    for (const participant of contract.participantAgentIds) {
      if (!features.some((feature) =>
        feature.agentId === participant &&
        feature.deliberation?.sessionId === contract.sessionId
      )) return false;
    }
  }
  return true;
}

/** Parse a supplied Git contract through the domain and report failures using the enclosing command’s code. */
function optionalTaskGitContract(value: unknown, reasonCode: string): TaskGitContract | undefined {
  if (value === undefined) return undefined;
  try { return parseTaskGitContract(value); } catch { throw new Error(reasonCode); }
}

/** Validate explicit worker identities, context paths and placement policy; runtime admission still decides which context modes are available. */
function optionalRemoteExecutionPlacement(
  value: unknown,
  reasonCode: string,
): RemoteTaskExecutionPlacement | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(reasonCode);
  }
  const record = value as Record<string, unknown>;
  const contextMode = String(record.contextMode);
  if (![
    "partial",
    "fullProject",
    "gitNative",
    "incremental",
  ].includes(contextMode)) {
    throw new Error(reasonCode);
  }

  // These are bounded wire values; the domain placement validator enforces the path policy.
  const uniquePaths = (field: string, required: boolean): readonly string[] | undefined => {
    const raw = record[field];
    if (raw === undefined && !required) return undefined;
    if (!Array.isArray(raw) || (required && raw.length === 0) || raw.length > 2_048) {
      throw new Error(reasonCode);
    }
    const paths = raw.map((entry) => boundedText(entry, 1_024));
    if (new Set(paths).size !== paths.length) throw new Error(reasonCode);
    return paths;
  };
  const placement: RemoteTaskExecutionPlacement = {
    executionBackendId: boundedText(record.executionBackendId, 512),
    workerNodeId: boundedText(record.workerNodeId, 512),
    workerPeerId: boundedText(record.workerPeerId, 512),
    runtimeId: boundedText(record.runtimeId, 512),
    capabilityId: boundedText(record.capabilityId, 512),
    contextMode: contextMode as RemoteTaskExecutionPlacement["contextMode"],
    contextModeReasonRef: boundedText(record.contextModeReasonRef, 2_048),
    ...(record.packagePaths === undefined
      ? {}
      : { packagePaths: uniquePaths("packagePaths", false)! }),
    readPaths: uniquePaths("readPaths", true)!,
    writePaths: uniquePaths("writePaths", true)!,
    ...(record.repositoryRef === undefined
      ? {}
      : { repositoryRef: boundedText(record.repositoryRef, 2_048) }),
    baseRevision: boundedText(record.baseRevision, 2_048),
    ...(record.parentPackageId === undefined
      ? {}
      : { parentPackageId: boundedText(record.parentPackageId, 2_048) }),
    selectionExplanation: boundedText(record.selectionExplanation, 2_048),
    policyVersion: boundedText(record.policyVersion, 512),
  };
  try {
    validateRemoteTaskExecutionPlacement(placement);
  } catch {
    throw new Error(reasonCode);
  }
  return placement;
}
