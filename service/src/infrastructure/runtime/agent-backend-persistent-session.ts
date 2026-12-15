/** Adapt conversational turns to the selected execution backend. Retain provider history while binding each turn, steering input and checkpoint to its current Orchestra authority. */
import { createHash } from "node:crypto";

import {
  AGENT_TASK_MANIFEST_VERSION,
  AgentBackendError,
  providerSessionResetAt,
  type AgentCapability,
  type AgentEvent,
  type AgentReceiptBinding,
  type AgentTaskManifest,
  type AgentTaskRequest,
} from "../../domain/index.js";
import type { AgentBackend } from "../../ports/index.js";
import { executionFailureOf } from "../../ports/index.js";
import { backendExecutionFailure } from "./execution-failure.js";
import type { AgentPublicActivityObserverPort } from "../../ports/index.js";
import type { CodingAgentTurnCompletion } from "./coding-agent-profile.js";
import {
  PersistentCodingAgentSessionError,
  type PersistentCodingAgentSession,
  type PersistentCodingAgentSessionConfig,
  type PersistentCodingAgentSessionFactory,
  type PersistentCodingAgentTurn,
  type PersistentTurnCompletion,
} from "./persistent-coding-agent-session.js";
import {
  TaskWorkingSetRuntimeSupervisor,
  type TaskWorkingSetRuntimeSupervisorDecision,
  type TaskWorkingSetRuntimeSupervisorPolicy,
} from "./task-working-set-runtime-supervisor.js";
import { MAX_MANAGED_WORKSPACE_BYTES } from "./managed-workspace-limits.js";

const DEFAULT_CONTROLLED_SHUTDOWN_CHECKPOINT_TIMEOUT_MS = 15_000;
const DEFAULT_BACKEND_SESSION_CLOSE_TIMEOUT_MS = 5_000;
const ROUTINE_CHECKPOINT_REQUEST_TIMEOUT_MS = 5_000;

type ControlledShutdownCheckpointOutcome =
  | { readonly status: "checkpointed" | "terminal" }
  | {
      readonly status: "failed";
      readonly reasonCode: string;
    };

interface ControlledShutdownCheckpointWaiter {
  readonly promise: Promise<ControlledShutdownCheckpointOutcome>;
  readonly resolve: (outcome: ControlledShutdownCheckpointOutcome) => void;
}

export interface AgentBackendPersistentSessionFactoryOptions {
  readonly backendId: string;
  /** Persisted backend ids that route to the same replacement implementation. */
  readonly acceptedBackendIds?: readonly string[];
  readonly backend: AgentBackend;
  readonly publicActivity?: AgentPublicActivityObserverPort;
  readonly workingSetPolicy?: TaskWorkingSetRuntimeSupervisorPolicy;
  /** Bound graceful provider-session close before the owning transport is closed. */
  readonly backendSessionCloseTimeoutMs?: number;
  /** ADR-395: the backend opens a new native conversation for each attempt (an enrolled remote worker's does). */
  readonly conversationPerAttempt?: boolean;
  /** Remote prompts spend the originating project's allowance. Local ACP sessions meter at their host boundary. */
  readonly originBudget?: {
    readonly check?: (binding: AgentTaskRequest["binding"]) => Promise<void>;
    readonly record: (event: Extract<AgentEvent, { type: "UsageReported" }>, model: string | null) => void;
  };
}

/**
 * Presents one explicitly selected AgentBackend through the existing conversational
 * Manager/consultant turn seam. Each Orchestra turn is a bounded backend Task while
 * the backend's attempt-bound native session remains only a continuation cache.
 */
export class AgentBackendPersistentSessionFactory implements PersistentCodingAgentSessionFactory {
  readonly #acceptedBackendIds: ReadonlySet<string>;
  readonly #backend: AgentBackend;
  readonly #publicActivity: AgentPublicActivityObserverPort | undefined;
  readonly #workingSetPolicy: TaskWorkingSetRuntimeSupervisorPolicy | undefined;
  readonly #backendSessionCloseTimeoutMs: number;
  readonly #conversationPerAttempt: boolean;
  readonly #originBudget: AgentBackendPersistentSessionFactoryOptions["originBudget"];

  /** Capture the admitted backend routes and copy checkpoint policy; reject an unbounded or invalid close timeout. */
  constructor(options: AgentBackendPersistentSessionFactoryOptions) {
    this.#acceptedBackendIds = new Set([
      options.backendId,
      ...(options.acceptedBackendIds ?? []),
    ]);
    this.#backend = options.backend;
    this.#publicActivity = options.publicActivity;
    this.#workingSetPolicy =
      options.workingSetPolicy === undefined
        ? undefined
        : structuredClone(options.workingSetPolicy);
    this.#backendSessionCloseTimeoutMs =
      options.backendSessionCloseTimeoutMs ??
      DEFAULT_BACKEND_SESSION_CLOSE_TIMEOUT_MS;
    this.#conversationPerAttempt = options.conversationPerAttempt === true;
    this.#originBudget = options.originBudget;
    if (
      !Number.isSafeInteger(this.#backendSessionCloseTimeoutMs) ||
      this.#backendSessionCloseTimeoutMs < 1 ||
      this.#backendSessionCloseTimeoutMs > 60_000
    ) {
      throw new Error("backendSessionCloseTimeoutMs is invalid");
    }
  }

  /** Require an admitted backend route and explicit execution authority before constructing the conversation adapter. */
  open(
    config: PersistentCodingAgentSessionConfig,
  ): PersistentCodingAgentSession {
    if (
      config.executionBackendId === undefined ||
      !this.#acceptedBackendIds.has(config.executionBackendId)
    ) {
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_EXECUTION_BACKEND_ROUTE_INVALID",
      );
    }
    if (config.authority === undefined) {
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_EXECUTION_AUTHORITY_MISSING",
      );
    }
    return new AgentBackendPersistentSession(
      this.#backend,
      config,
      this.#publicActivity,
      this.#workingSetPolicy,
      this.#backendSessionCloseTimeoutMs,
      this.#conversationPerAttempt,
      this.#originBudget,
    );
  }
}

/** Serialize turns and supervise their event streams, retaining provider identity separately from active turn authority. */
class AgentBackendPersistentSession implements PersistentCodingAgentSession {
  readonly runtimeKind: PersistentCodingAgentSessionConfig["profile"]["runtimeKind"];
  readonly #backend: AgentBackend;
  readonly #config: PersistentCodingAgentSessionConfig;
  readonly #publicActivity: AgentPublicActivityObserverPort | undefined;
  readonly #workingSetPolicy: TaskWorkingSetRuntimeSupervisorPolicy | undefined;
  readonly #backendSessionCloseTimeoutMs: number;
  readonly #conversationPerAttempt: boolean;
  readonly #originBudget: AgentBackendPersistentSessionFactoryOptions["originBudget"];
  #providerSessionId: string | undefined;
  /** ADR-393: the native conversation this session's last turn ran in, as its backend names it. */
  #conversationIdentity: string | undefined;
  /** ADR-400: the runtime compacted the conversation since it last received a full prompt. */
  #compactedSinceFullPrompt = false;
  #activeSessionId: string | undefined;
  #activeTurnSettlement: Promise<void> | undefined;
  #failedSessionId: string | undefined;
  #activeReceipt: AgentReceiptBinding | undefined;
  #activeWorkingSetSupervisor: TaskWorkingSetRuntimeSupervisor | undefined;
  #activeTurnClientId: string | undefined;
  #activeCheckpointRequestOrdinal = 0;
  #controlledShutdownWaiter: ControlledShutdownCheckpointWaiter | undefined;
  #controlledShutdownFailureReasonCode: string | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;
  #closePromise: Promise<void> | undefined;

  /** Bind the selected backend, session configuration and observers without starting provider work. */
  constructor(
    backend: AgentBackend,
    config: PersistentCodingAgentSessionConfig,
    publicActivity: AgentPublicActivityObserverPort | undefined,
    workingSetPolicy: TaskWorkingSetRuntimeSupervisorPolicy | undefined,
    backendSessionCloseTimeoutMs: number,
    conversationPerAttempt: boolean,
    originBudget: AgentBackendPersistentSessionFactoryOptions["originBudget"],
  ) {
    this.#originBudget = originBudget;
    this.#backend = backend;
    this.#config = config;
    this.#publicActivity = publicActivity;
    this.#workingSetPolicy = workingSetPolicy;
    this.#backendSessionCloseTimeoutMs = backendSessionCloseTimeoutMs;
    this.#conversationPerAttempt = conversationPerAttempt;
    // ADR-394: a later attempt in a retained conversation patches what an earlier attempt's turn delivered there.
    this.#conversationIdentity = config.providerConversation?.conversationIdentity;
    this.runtimeKind = config.profile.runtimeKind;
  }

  /** Expose the last provider session identity for continuation and diagnostics, including between turns. */
  get sessionId(): string | undefined {
    return this.#providerSessionId;
  }

  /** Queue an authored turn and preserve typed failure identity; a rejected turn does not poison later explicit requests. */
  runTurn(turn: PersistentCodingAgentTurn): Promise<PersistentTurnCompletion> {
    const run = () => this.#execute(turn);
    const delivery = this.#queue.then(run, run).catch((error) => {
      // Local workspace admission has its own typed refusals and repair path.
      // It must not become a provider transport failure merely by crossing here.
      if (
        !(error instanceof AgentBackendError) &&
        !(error instanceof PersistentCodingAgentSessionError) &&
        executionFailureOf(error) === undefined
      )
        throw error;
      const authority = this.#config.authority!;
      const diagnostic =
        error instanceof PersistentCodingAgentSessionError
          ? error.diagnostic
          : undefined;
      const failure =
        executionFailureOf(error) ??
        backendExecutionFailure({
          cause:
            error instanceof AgentBackendError
              ? `PERSISTENT_BACKEND_${error.detailCode ?? error.code}`
              : "PERSISTENT_BACKEND_TURN_FAILED",
          category:
            error instanceof AgentBackendError
              ? (error.detailCode ?? error.code)
              : "UNKNOWN",
          accepted: this.#providerSessionId !== undefined,
          identity: {},
        });
      throw new PersistentCodingAgentSessionError(
        failure.cause,
        error,
        diagnostic,
        undefined,
        {
          ...failure,
          identity: {
            taskId: authority.taskId,
            attemptId: authority.attemptId,
            ...(this.#providerSessionId === undefined
              ? {}
              : { sessionId: this.#providerSessionId }),
            ...failure.identity,
          },
        },
      );
    });
    this.#queue = delivery.catch(() => undefined);
    return delivery;
  }

  /** Deliver an idempotent follow-up against the active receipt; reject steering when no turn is active. */
  /** Native-only input against the exact active receipt; unsupported or settled sessions decline without sending. */
  async trySteer(prompt: string, clientMessageId: string): Promise<boolean> {
    const sessionId = this.#activeSessionId, receipt = this.#activeReceipt;
    if (sessionId === undefined || receipt === undefined || this.#backend.trySteer === undefined) return false;
    return this.#backend.trySteer(sessionId, { inputId: clientMessageId, idempotencyKey: `steer:${clientMessageId}`,
      kind: "steer", receipt, content: prompt, contentDigest: sha256(prompt) });
  }

  /** Deliver an idempotent follow-up against the active receipt; reject steering when no turn is active. */
  async steer(prompt: string, clientMessageId: string): Promise<void> {
    const sessionId = this.#activeSessionId;
    const receipt = this.#activeReceipt;
    if (sessionId === undefined || receipt === undefined) {
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_STEER_SESSION_MISSING",
      );
    }
    if (this.#originBudget?.check) await this.#originBudget.check(this.#config.authority!);
    await this.#backend.send(sessionId, {
      inputId: clientMessageId,
      idempotencyKey: `steer:${clientMessageId}`,
      kind: "steer",
      receipt,
      content: prompt,
      contentDigest: sha256(prompt),
    });
  }

  /** Ask the active supervisor for a safe checkpoint boundary and return its disposition without choosing Task recovery. */
  async requestWorkingSetCheckpoint(
    reason:
      "providerSessionReplacement" | "projectLeadHandover" | "agentRequested",
  ): Promise<"requested" | "deferred" | "notNeeded" | "alreadyPending"> {
    const supervisor = this.#activeWorkingSetSupervisor;
    if (this.#activeSessionId === undefined || supervisor === undefined) {
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_WORKING_SET_CHECKPOINT_SESSION_MISSING",
      );
    }
    const decision = supervisor.requestCheckpoint(reason);
    if (decision.status === "requestCheckpoint") {
      try {
        await this.#sendWorkingSetCheckpointRequest(decision);
      } catch (error) {
        supervisor.checkpointRequestFailed();
        throw new PersistentCodingAgentSessionError(
          "PERSISTENT_WORKING_SET_CHECKPOINT_REQUEST_FAILED",
          error,
          { runtimeSessionId: this.#activeSessionId },
        );
      }
      return "requested";
    }
    if (decision.status === "deferredUntilSafeBoundary") return "deferred";
    if (decision.status === "checkpointNotNeeded") return "notNeeded";
    if (decision.status === "notRequired") return "alreadyPending";
    throw new PersistentCodingAgentSessionError(
      decision.status === "capacityBlocked"
        ? "PERSISTENT_WORKING_SET_CAPACITY_BLOCKED"
        : "PERSISTENT_WORKING_SET_CHECKPOINT_UNAVAILABLE",
      undefined,
      { runtimeSessionId: this.#activeSessionId },
    );
  }

  /** Cancel the captured native turn and join its event consumer, never a later queued turn. */
  async interrupt(): Promise<void> {
    const sessionId = this.#activeSessionId ?? this.#failedSessionId;
    const settlement = this.#activeTurnSettlement;
    if (sessionId === undefined) return;
    await this.#backend.cancel(sessionId);
    if (this.#failedSessionId === sessionId) this.#failedSessionId = undefined;
    if (settlement === undefined) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([settlement, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PersistentCodingAgentSessionError(
          "PERSISTENT_BACKEND_CANCEL_SETTLEMENT_UNCONFIRMED", undefined, { runtimeSessionId: sessionId },
        )), this.#backendSessionCloseTimeoutMs);
      })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** ADR-394: the digest naming the native conversation the last turn ran in, so a later attempt can patch it. */
  get conversationIdentity(): string | undefined {
    return this.#conversationIdentity;
  }

  /**
   * ADR-393: open or reuse the native conversation without a model turn and compare it with the one this session's last turn ran
   * in. An identity the backend cannot read proves nothing, so the full prompt, which is always safe, goes instead.
   */
  async #conversationReplaced(binding: AgentTaskRequest["binding"]): Promise<boolean> {
    // ADR-395: a backend that opens a new conversation for each attempt holds nothing of an earlier attempt's.
    const retained = this.#config.providerConversation;
    if (this.#conversationPerAttempt && retained !== undefined && retained.attemptId !== binding.attemptId) return true;
    const read = this.#backend.conversationIdentity;
    if (read === undefined) return false;
    const identity = await read.call(this.#backend, { binding, cwd: this.#config.cwd, open: true }).catch(() => null);
    return identity !== this.#conversationIdentity;
  }

  /** Share one shutdown operation across repeated callers. */
  close(): Promise<void> {
    this.#closePromise ??= this.#close();
    return this.#closePromise;
  }

  /** Fence new turns, try to persist active continuity, then close the backend even when checkpointing failed. */
  async #close(): Promise<void> {
    this.#closed = true;
    const sessionId = this.#activeSessionId ?? this.#providerSessionId;
    let continuityError: unknown;
    if (
      this.#activeSessionId !== undefined &&
      this.#activeWorkingSetSupervisor !== undefined
    ) {
      try {
        await this.#checkpointForControlledShutdown();
      } catch (error) {
        continuityError = error;
      }
    }
    if (sessionId !== undefined) {
      await boundedBackendSessionClose(
        this.#backend,
        sessionId,
        this.#backendSessionCloseTimeoutMs,
      );
    }
    if (continuityError !== undefined) throw continuityError;
  }

  /** Recover or start the exact authored turn, consume its events within a deadline, and require an explicit terminal outcome. */
  async #execute(
    turn: PersistentCodingAgentTurn,
  ): Promise<PersistentTurnCompletion> {
    if (this.#closed) {
      throw new PersistentCodingAgentSessionError("PERSISTENT_SESSION_CLOSED");
    }
    const authority = this.#config.authority!;
    if (turn.reconnectExisting && this.#backend.recover === undefined) {
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_RECONNECT_UNSUPPORTED",
      );
    }
    /** On initial Manager attachment, look for this exact accepted request before considering a new start. */
    const optionalRecovery =
      this.#config.role === "manager" &&
      this.#providerSessionId === undefined &&
      this.#backend.recover !== undefined;
    const recovered =
      turn.reconnectExisting || optionalRecovery
        ? await this.#backend.recover!(
            {
              tenantId: authority.tenantId,
              projectId: authority.projectId,
              taskId: authority.taskId,
              attemptId: authority.attemptId,
              workReceiptId: authority.workReceiptId,
            },
            turn.reconnectExisting ? undefined : `request:${turn.clientTurnId}`,
          )
        : undefined;
    if (turn.reconnectExisting && recovered === undefined)
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_RECONNECT_NOT_FOUND",
      );
    if (recovered !== undefined) turn.onReconnected?.();
    const receipt: AgentReceiptBinding = recovered?.input?.receipt ??
      recovered?.request.receipt ?? {
        contextReceiptId: turn.contextReceiptId ?? `turn:${turn.clientTurnId}`,
        correlationId: authority.correlationId,
        causationId: turn.clientTurnId,
      };
    const capability = await this.#capability();
    const workingSetSupervisor = this.#workingSetSupervisor(capability);
    const binding = { tenantId: authority.tenantId, projectId: authority.projectId, taskId: authority.taskId,
      attemptId: authority.attemptId, workReceiptId: authority.workReceiptId };
    // ADR-393: a delta patches the baseline this native conversation received. When the runtime replaced the conversation
    // since this session's last turn, the turn sends its full prompt instead. A recovered turn keeps its accepted request.
    // ADR-400: so does a conversation the runtime compacted since its last full prompt.
    const fresh = recovered === undefined && turn.freshPrompt !== undefined &&
      (this.#compactedSinceFullPrompt || await this.#conversationReplaced(binding));
    const prompt = fresh ? turn.freshPrompt! : turn.prompt;
    // ADR-394: the full prompt carries every image; a patch carries only those the conversation does not hold yet.
    const promptAttachments = fresh ? turn.freshPromptAttachments ?? turn.promptAttachments : turn.promptAttachments;
    const instruction =
      recovered?.request.instruction ??
      structuredOutputInstruction(
        prompt,
        turn.outputSchemaJson,
        this.#config.role,
        this.#config.role === "manager" &&
          this.#config.env["ORCHESTRA_MANAGER_COMMANDS"] === "1",
      );
    const request: AgentTaskRequest = recovered?.request ?? {
      requestId: `request:${turn.clientTurnId}`,
      idempotencyKey: `turn:${turn.clientTurnId}`,
      capabilityId: capability.capabilityId,
      binding,
      receipt,
      manifest: await turnManifest(
        this.#config,
        turn,
        receipt.contextReceiptId,
      ),
      instruction,
      instructionDigest: sha256(instruction),
      ...(promptAttachments === undefined
        ? {}
        : { promptAttachments: structuredClone(promptAttachments) }),
      responseVisibility:
        turn.outputSchemaJson === undefined
          ? "assistantVisible"
          : "structuredProtocol",
    };
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let workingSetCheckpointStatus = await boundedWorkingSetCheckpointStatus(
      this.#config.workingSetCheckpointStatus,
    );
    const checkpointToolCalls = new Set<string>();
    let settleTurn: (() => void) | undefined;
    try {
      if (!recovered && this.#originBudget?.check) await this.#originBudget.check(binding);
      const session =
        recovered?.session ?? (await this.#backend.start(request));
      this.#providerSessionId = session.sessionId;
      // The conversation this turn runs in is the baseline the next turn's delta patches.
      if (this.#backend.conversationIdentity !== undefined) {
        this.#conversationIdentity = await this.#backend.conversationIdentity({ binding, cwd: this.#config.cwd }).catch(() => undefined);
      }
      if (this.#closed) {
        await this.#backend.close(session.sessionId).catch(() => undefined);
        throw new PersistentCodingAgentSessionError(
          "PERSISTENT_SESSION_CLOSED",
        );
      }
      this.#activeSessionId = session.sessionId;
      this.#activeTurnSettlement = new Promise<void>(resolve => { settleTurn = resolve; });
      this.#failedSessionId = undefined;
      this.#activeReceipt = receipt;
      this.#activeWorkingSetSupervisor = workingSetSupervisor;
      this.#activeTurnClientId = turn.clientTurnId;
      this.#activeCheckpointRequestOrdinal = 0;
      /** Enforce the turn deadline independently of a stalled iterator or an unresponsive cancellation request. */
      const turnDeadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          void this.#backend.cancel(session.sessionId).catch(() => undefined);
          reject(
            new PersistentCodingAgentSessionError(
              "PERSISTENT_TURN_TIMEOUT",
              undefined,
              { runtimeSessionId: session.sessionId },
            ),
          );
        }, turn.timeoutMs);
      });
      const eventTypes: string[] = [];
      const ungroupedMessageChunks: string[] = [];
      const messageChunks = new Map<string, string[]>();
      const messageOrder: string[] = [];
      let usage: CodingAgentTurnCompletion["usage"];
      let outputLimited = false;
      let activityObserved = false;
      let visibleOutputPending = recovered === undefined && turn.onFirstVisibleOutput !== undefined;
      let terminalNotificationAccepted = false;
      let inputDelivered = false;
      const originalInputId = recovered?.input?.inputId ?? request.requestId;
      let pendingResetAt: string | undefined;
      const explicitInputDelivery = this.#backend.inputDeliveryMode?.(session.sessionId) === "explicit";
      // ADR-400: a turn that sends its caller's most complete prompt restores the baseline once the runtime has that prompt.
      let baselinePending = recovered === undefined && (fresh || turn.freshPrompt === undefined);
      for await (const event of boundedBackendEvents(
        this.#backend.events(session.sessionId),
        turnDeadline,
      )) {
        eventTypes.push(event.type);
        // ACP emits its reserved runtime error immediately before the matching failure.
        // Anchor relative resets to the original observation even during reattachment.
        const resetAt = pendingResetAt;
        pendingResetAt = undefined;
        if (event.type === "PublicCommentaryDelta" && event.inputId === originalInputId &&
            event.messageId === `runtime-error:${originalInputId}` && belongsToTurn(event, session.sessionId, binding)) {
          const timestamp = providerSessionResetAt(event.text, Date.parse(event.observedAt));
          if (timestamp !== undefined) pendingResetAt = new Date(timestamp).toISOString();
        }
        // Measure receipt of public text before asynchronous projection. MessageDelta may contain private protocol output.
        if (visibleOutputPending && (event.type === "AssistantVisibleDelta" || event.type === "PublicCommentaryDelta") &&
            !event.replayed && event.inputId === request.requestId && belongsToTurn(event, session.sessionId, binding) &&
            event.messageId !== `runtime-error:${event.inputId}` && event.text.trim()) {
          visibleOutputPending = false;
          try { turn.onFirstVisibleOutput?.(); } catch { /* Timing never controls execution. */ }
        }
        if (event.type === "UsageReported" && this.#originBudget && belongsToTurn(event, session.sessionId, binding)) {
          try { this.#originBudget.record(event, capability.modelId); } catch { /* Usage observation cannot replace a provider result. */ }
        }
        if (event.type === "InputDelivered") {
          const original = event.inputId === originalInputId;
          if (original && baselinePending) { baselinePending = false; this.#compactedSinceFullPrompt = false; }
          try { await turn.onInputDelivered?.(original ? event.receipt.causationId : event.inputId, event.delivery, event.receipt); if (original) inputDelivered = true; }
          catch { /* Retained acknowledgements can repair delivery projection after reconnect. */ }
        } else if (!explicitInputDelivery && !inputDelivered && (isTurnActivity(event) || event.type === "TaskCompleted")) {
          if (baselinePending) { baselinePending = false; this.#compactedSinceFullPrompt = false; }
          try { await turn.onInputDelivered?.(receipt.causationId, "prompt", receipt); inputDelivered = true; }
          catch { /* A delivery projection failure cannot stop native work; later observations retry it. */ }
        }
        // ADR-400: after the delivery check, so a compaction reported once the prompt arrived counts against the next turn.
        if (event.type === "ContextCompacted") this.#compactedSinceFullPrompt = true;
        if (event.type === "TerminalNotificationAccepted") {
          this.#resolveControlledShutdown({ status: "terminal" });
          terminalNotificationAccepted = true;
          await Promise.race([
            this.#backend.cancel(session.sessionId).catch(() => undefined),
            turnDeadline,
          ]);
          break;
        }
        if (
          event.type === "ToolStarted" &&
          isWorkingSetCheckpointTool(event.toolName)
        ) {
          checkpointToolCalls.add(event.toolCallId);
        }
        let supervisorEvent = event;
        if (
          event.type === "ToolCompleted" &&
          checkpointToolCalls.delete(event.toolCallId) &&
          this.#config.workingSetCheckpointStatus !== undefined
        ) {
          const currentStatus = await Promise.race([
            boundedWorkingSetCheckpointStatus(
              this.#config.workingSetCheckpointStatus,
            ),
            turnDeadline,
          ]);
          const checkpointAdvanced =
            workingSetCheckpointStatus.known &&
            currentStatus.known &&
            (currentStatus.value?.sequence ?? 0) >
              (workingSetCheckpointStatus.value?.sequence ?? 0);
          workingSetCheckpointStatus = currentStatus;
          if (event.outcome === "failed" && checkpointAdvanced) {
            // ACP may report a provider-side tool acknowledgement failure after
            // the attempt bridge has already committed the exact checkpoint.
            // The revalidated content-free head is the durability authority;
            // no semantic state is inspected or invented here.
            supervisorEvent = { ...event, outcome: "succeeded" };
          }
        }
        /** Replayed observations rebuild visible history but must not issue fresh checkpoint side effects. */
        const checkpointDecision = event.replayed
          ? undefined
          : workingSetSupervisor?.observe(supervisorEvent);
        if (
          checkpointDecision?.status === "requestCheckpoint" ||
          checkpointDecision?.status === "requestCheckpointRetry"
        ) {
          try {
            await Promise.race([
              this.#sendWorkingSetCheckpointRequest(checkpointDecision),
              turnDeadline,
            ]);
          } catch (error) {
            if (
              error instanceof PersistentCodingAgentSessionError &&
              error.reasonCode === "PERSISTENT_TURN_TIMEOUT"
            ) {
              throw error;
            }
            const controlledShutdown =
              this.#controlledShutdownWaiter !== undefined;
            const reasonCode = controlledShutdown
              ? "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_REQUEST_FAILED"
              : "PERSISTENT_WORKING_SET_CHECKPOINT_REQUEST_FAILED";
            if (controlledShutdown) {
              this.#resolveControlledShutdown({
                status: "failed",
                reasonCode,
              });
            }
            const recovery = workingSetSupervisor?.checkpointRequestFailed();
            if (controlledShutdown || recovery?.status !== "notRequired") {
              throw new PersistentCodingAgentSessionError(reasonCode, error, {
                runtimeSessionId: session.sessionId,
              });
            }
          }
        }
        if (isTurnActivity(event)) {
          try {
            turn.onActivity?.();
          } catch {
            /* Observation does not control execution. */
          }
        }
        if (!activityObserved && isTurnActivity(event)) {
          activityObserved = true;
          try {
            turn.onFirstActivity?.();
          } catch {
            // Presentation observation must never change the provider turn result.
          }
        }
        if (
          authority.logicalAgentId !== undefined &&
          this.#publicActivity !== undefined
        ) {
          await Promise.race([
            this.#publicActivity
              .observe({ logicalAgentId: authority.logicalAgentId, event })
              .catch(() => undefined),
            turnDeadline,
          ]);
        }
        if (checkpointDecision?.status === "continuityLimited") {
          this.#resolveControlledShutdown({
            status: "failed",
            reasonCode: "PERSISTENT_WORKING_SET_CHECKPOINT_FAILED",
          });
          throw new PersistentCodingAgentSessionError(
            "PERSISTENT_WORKING_SET_CHECKPOINT_FAILED",
            undefined,
            { runtimeSessionId: session.sessionId },
          );
        }
        if (checkpointDecision?.status === "capacityBlocked") {
          this.#resolveControlledShutdown({
            status: "failed",
            reasonCode: "PERSISTENT_WORKING_SET_CAPACITY_BLOCKED",
          });
          throw new PersistentCodingAgentSessionError(
            "PERSISTENT_WORKING_SET_CAPACITY_BLOCKED",
            undefined,
            { runtimeSessionId: session.sessionId },
          );
        }
        if (checkpointDecision?.status === "sessionReplacementRequired") {
          this.#resolveControlledShutdown({ status: "checkpointed" });
          throw new PersistentCodingAgentSessionError(
            "PERSISTENT_WORKING_SET_SESSION_REPLACEMENT_REQUIRED",
            undefined,
            { runtimeSessionId: session.sessionId },
          );
        }
        if (checkpointDecision?.status === "checkpointAccepted") {
          const controlledShutdown =
            this.#controlledShutdownWaiter !== undefined;
          this.#resolveControlledShutdown({ status: "checkpointed" });
          if (controlledShutdown) {
            throw new PersistentCodingAgentSessionError(
              "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_CHECKPOINTED",
              undefined,
              { runtimeSessionId: session.sessionId },
            );
          }
        }
        if (checkpointDecision?.status === "terminalNotificationAccepted") {
          this.#resolveControlledShutdown({ status: "terminal" });
          terminalNotificationAccepted = true;
          await Promise.race([
            this.#backend.cancel(session.sessionId).catch(() => undefined),
            turnDeadline,
          ]);
          break;
        }
        if (event.type === "MessageDelta" && event.text.length > 0) {
          if (event.messageId === undefined) {
            ungroupedMessageChunks.push(event.text);
          } else {
            let chunks = messageChunks.get(event.messageId);
            if (chunks === undefined) {
              chunks = [];
              messageChunks.set(event.messageId, chunks);
              messageOrder.push(event.messageId);
            }
            chunks.push(event.text);
          }
        } else if (event.type === "UsageReported") {
          usage = {
            ...(event.inputTokens === null
              ? {}
              : { inputTokens: event.inputTokens }),
            ...(event.outputTokens === null
              ? {}
              : { outputTokens: event.outputTokens }),
            ...(event.cacheReadTokens === null
              ? {}
              : { cacheReadInputTokens: event.cacheReadTokens }),
          };
        } else if (event.type === "TaskFailed") {
          if (event.code !== "CANCELLED" && event.code !== "SESSION_CLOSED") this.#failedSessionId = session.sessionId;
          this.#resolveControlledShutdown({
            status: "failed",
            reasonCode:
              "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_INTERRUPTED",
          });
          if (this.#controlledShutdownFailureReasonCode !== undefined) {
            throw new PersistentCodingAgentSessionError(
              this.#controlledShutdownFailureReasonCode,
              undefined,
              { runtimeSessionId: session.sessionId },
            );
          }
          throw backendFailure(event, timedOut,
            event.inputId === originalInputId && belongsToTurn(event, session.sessionId, binding) ? resetAt : undefined);
        } else if (event.type === "TaskCompleted") {
          if (event.summaryCode === "acp-turn-output-limit") outputLimited = true;
          this.#resolveControlledShutdown({ status: "terminal" });
        }
      }
      this.#resolveControlledShutdown({
        status: "failed",
        reasonCode: "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_INTERRUPTED",
      });
      if (this.#controlledShutdownFailureReasonCode !== undefined) {
        throw new PersistentCodingAgentSessionError(
          this.#controlledShutdownFailureReasonCode,
          undefined,
          { runtimeSessionId: session.sessionId },
        );
      }
      /** End-of-stream alone cannot satisfy the completion contract. */
      if (
        !terminalNotificationAccepted &&
        !eventTypes.includes("TaskCompleted")
      ) {
        throw new PersistentCodingAgentSessionError(
          timedOut
            ? "PERSISTENT_TURN_TIMEOUT"
            : "PERSISTENT_BACKEND_RESULT_MISSING",
          undefined,
          { runtimeSessionId: session.sessionId },
        );
      }
      const finalMessageId = messageOrder.at(-1);
      const finalMessage =
        finalMessageId === undefined
          ? ungroupedMessageChunks.join("")
          : messageChunks.get(finalMessageId)!.join("");
      return {
        eventTypes,
        // ACP may stream several visible assistant messages in one turn. Preserve
        // every delta for the public projection, but parse only the final logical
        // message as the schema-bound result. Backends without message IDs retain
        // the original concatenation behavior.
        finalMessage: finalMessage || null,
        sessionId: session.sessionId,
        ...(usage === undefined ? {} : { usage }),
        ...(outputLimited ? { outputLimited: true as const } : {}),
      };
    } catch (error) {
      this.#resolveControlledShutdown({
        status: "failed",
        reasonCode: "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_INTERRUPTED",
      });
      if (error instanceof PersistentCodingAgentSessionError) throw error;
      if (this.#controlledShutdownFailureReasonCode !== undefined) {
        throw new PersistentCodingAgentSessionError(
          this.#controlledShutdownFailureReasonCode,
          error,
          this.#activeSessionId === undefined
            ? undefined
            : { runtimeSessionId: this.#activeSessionId },
        );
      }
      if (error instanceof AgentBackendError) {
        throw new PersistentCodingAgentSessionError(
          timedOut
            ? "PERSISTENT_TURN_TIMEOUT"
            : `PERSISTENT_BACKEND_${error.detailCode ?? error.code}`,
          error,
          {
            ...(error.sessionId === undefined
              ? {}
              : { runtimeSessionId: error.sessionId }),
            ...(error.counters === undefined
              ? {}
              : { counters: error.counters }),
          },
        );
      }
      throw new PersistentCodingAgentSessionError(
        timedOut ? "PERSISTENT_TURN_TIMEOUT" : "PERSISTENT_BACKEND_TURN_FAILED",
        error,
        this.#activeSessionId === undefined
          ? undefined
          : { runtimeSessionId: this.#activeSessionId },
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.#activeSessionId = undefined;
      this.#activeTurnSettlement = undefined;
      this.#activeReceipt = undefined;
      this.#activeWorkingSetSupervisor = undefined;
      this.#activeTurnClientId = undefined;
      this.#activeCheckpointRequestOrdinal = 0;
      settleTurn?.();
    }
  }

  /** Wait within the shutdown budget for an acknowledged checkpoint or terminal notification and preserve a failed continuity outcome. */
  async #checkpointForControlledShutdown(): Promise<void> {
    const supervisor = this.#activeWorkingSetSupervisor;
    if (supervisor === undefined) return;
    const timeoutMs =
      this.#workingSetPolicy?.controlledShutdownCheckpointTimeoutMs ??
      DEFAULT_CONTROLLED_SHUTDOWN_CHECKPOINT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      this.#controlledShutdownFailureReasonCode =
        "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_POLICY_INVALID";
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_POLICY_INVALID",
      );
    }
    const waiter = createControlledShutdownCheckpointWaiter();
    this.#controlledShutdownWaiter = waiter;
    const decision = supervisor.requestCheckpoint("controlledShutdown");
    if (decision.status === "checkpointNotNeeded") {
      this.#controlledShutdownWaiter = undefined;
      return;
    }
    if (decision.status === "continuityUnavailable") {
      this.#controlledShutdownWaiter = undefined;
      this.#controlledShutdownFailureReasonCode =
        "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_UNAVAILABLE";
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_UNAVAILABLE",
      );
    }
    if (decision.status === "capacityBlocked") {
      this.#controlledShutdownWaiter = undefined;
      this.#controlledShutdownFailureReasonCode =
        "PERSISTENT_WORKING_SET_CAPACITY_BLOCKED";
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_WORKING_SET_CAPACITY_BLOCKED",
      );
    }
    const timeout = setTimeout(() => {
      waiter.resolve({
        status: "failed",
        reasonCode:
          "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_CHECKPOINT_TIMEOUT",
      });
    }, timeoutMs);
    if (decision.status === "requestCheckpoint") {
      void this.#sendWorkingSetCheckpointRequest(decision).catch(() => {
        waiter.resolve({
          status: "failed",
          reasonCode:
            "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_REQUEST_FAILED",
        });
      });
    }
    const outcome = await waiter.promise;
    clearTimeout(timeout);
    if (this.#controlledShutdownWaiter === waiter) {
      this.#controlledShutdownWaiter = undefined;
    }
    if (outcome.status === "failed") {
      this.#controlledShutdownFailureReasonCode = outcome.reasonCode;
      throw new PersistentCodingAgentSessionError(
        outcome.reasonCode,
        undefined,
        this.#activeSessionId === undefined
          ? undefined
          : { runtimeSessionId: this.#activeSessionId },
      );
    }
  }

  /** Send uniquely identified checkpoint steering under the active receipt; bound routine requests separately from critical shutdown boundaries. */
  async #sendWorkingSetCheckpointRequest(
    decision: Extract<
      TaskWorkingSetRuntimeSupervisorDecision,
      {
        readonly status: "requestCheckpoint" | "requestCheckpointRetry";
      }
    >,
  ): Promise<void> {
    const sessionId = this.#activeSessionId;
    const receipt = this.#activeReceipt;
    const turnClientId = this.#activeTurnClientId;
    if (
      sessionId === undefined ||
      receipt === undefined ||
      turnClientId === undefined
    ) {
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_WORKING_SET_CHECKPOINT_SESSION_MISSING",
      );
    }
    this.#activeCheckpointRequestOrdinal += 1;
    const checkpointInputId = `working-set:${turnClientId}:${this.#activeCheckpointRequestOrdinal}`;
    const content = workingSetCheckpointRequest(
      decision.reason,
      decision.status === "requestCheckpointRetry",
    );
    if (this.#originBudget?.check) await this.#originBudget.check(this.#config.authority!);
    const delivery = this.#backend.send(sessionId, {
      inputId: checkpointInputId,
      idempotencyKey: checkpointInputId,
      kind: "steer",
      receipt,
      content,
      contentDigest: sha256(content),
    });
    if (
      !["agentRequested", "boundedActivity", "elapsedWork"].includes(
        decision.reason,
      )
    ) {
      await delivery;
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        delivery,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new PersistentCodingAgentSessionError(
                  "PERSISTENT_WORKING_SET_CHECKPOINT_REQUEST_TIMEOUT",
                ),
              ),
            ROUTINE_CHECKPOINT_REQUEST_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Release the shutdown waiter when the event stream establishes a checkpoint, terminal outcome or failure. */
  #resolveControlledShutdown(
    outcome: ControlledShutdownCheckpointOutcome,
  ): void {
    this.#controlledShutdownWaiter?.resolve(outcome);
  }

  /** Select a send-capable entry for the configured runtime; HTTP model routes require an exact model, while installed agents allow their own default. */
  async #capability(): Promise<AgentCapability> {
    const runtimeIds = {
      "codex-cli": "codex",
      "claude-code-cli": "claude",
      "github-copilot-cli": "copilot",
      "muse-code-cli": "muse",
      "ollama-local": "ollama",
      "openrouter-api": "openrouter",
      "custom-api": "custom",
      "nvidia-kimi-api": "nvidia",
    } satisfies Record<
      PersistentCodingAgentSessionConfig["profile"]["runtimeKind"],
      string
    >;
    const runtimeId = runtimeIds[this.runtimeKind];
    const configuredModel = this.#config.profile.target.configuredModel;
    const capabilities = await this.#backend.capabilities();
    const candidates = capabilities.filter(
      (candidate) =>
        candidate.runtime.runtimeId === runtimeId &&
        candidate.readiness !== "unavailable" &&
        candidate.supports.send,
    );
    const capability =
      this.runtimeKind === "ollama-local" ||
      this.runtimeKind === "custom-api" ||
      this.runtimeKind === "openrouter-api" ||
      this.runtimeKind === "nvidia-kimi-api"
        ? candidates.find(({ modelId }) => modelId === configuredModel)
        : (candidates.find(({ modelId }) => modelId === configuredModel) ??
          candidates.find(({ modelId }) => modelId === null) ??
          candidates[0]);
    if (capability === undefined) {
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_BACKEND_CAPABILITY_UNAVAILABLE",
      );
    }
    return capability;
  }

  /** Enable checkpoint supervision only for an authorized consultant with steering, a known context window and attempt-bridge credentials. */
  #workingSetSupervisor(
    capability: AgentCapability,
  ): TaskWorkingSetRuntimeSupervisor | undefined {
    if (
      this.#workingSetPolicy === undefined ||
      this.#config.role !== "consultant" ||
      this.#config.includeAttemptBridgeAuthority === false ||
      this.#config.env["ORCHESTRA_AGENT_BRIDGE_ROLE"] === "reader" ||
      capability.contextWindowTokens === null ||
      !capability.supports.send ||
      !nonEmptyEnvironment(this.#config.env["ORCHESTRA_AGENT_BRIDGE_URL"]) ||
      !nonEmptyEnvironment(this.#config.env["ORCHESTRA_AGENT_BRIDGE_TOKEN"])
    )
      return undefined;
    return new TaskWorkingSetRuntimeSupervisor({
      policy: this.#workingSetPolicy,
      capability,
    });
  }
}

/** Limit best-effort backend close latency; swallowing a close error does not establish that the native process stopped. */
async function boundedBackendSessionClose(
  backend: AgentBackend,
  sessionId: string,
  timeoutMs: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      backend.close(sessionId).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * A backend cancellation request is not proof that its event iterator will
 * settle. Race every pending read against the exact turn deadline so an
 * uncooperative or disconnected transport cannot hold the provider session
 * open forever after timeout.
 */
async function* boundedBackendEvents(
  source: AsyncIterable<AgentEvent>,
  deadline: Promise<never>,
): AsyncGenerator<AgentEvent> {
  const iterator = source[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await Promise.race([iterator.next(), deadline]);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    const returned = iterator.return?.();
    if (returned !== undefined) {
      void Promise.resolve(returned).catch(() => undefined);
    }
  }
}

/** Attribute observations only to the runtime session and exact Task attempt that produced them. */
function belongsToTurn(event: AgentEvent, sessionId: string, binding: AgentEvent["binding"]): boolean {
  return event.sessionId === sessionId &&
    event.binding.tenantId === binding.tenantId && event.binding.projectId === binding.projectId &&
    event.binding.taskId === binding.taskId && event.binding.attemptId === binding.attemptId &&
    event.binding.workReceiptId === binding.workReceiptId;
}

/** Count visible output and tool, approval or artifact activity, excluding transport status and usage-only events. */
function isTurnActivity(event: AgentEvent): boolean {
  switch (event.type) {
    case "MessageDelta":
    case "AssistantVisibleDelta":
    case "PublicCommentaryDelta":
    case "ToolStarted":
    case "ApprovalRequested":
    case "ArtifactProduced":
      return true;
    default:
      return false;
  }
}

/** Bind authority, allowed paths and budgets without reading incidental workspace files. */
async function turnManifest(
  config: PersistentCodingAgentSessionConfig,
  turn: PersistentCodingAgentTurn,
  contextReceiptId: string,
): Promise<AgentTaskManifest> {
  const authority = config.authority!;
  // ADR-322: a conversation binds its workspace, not a filesystem snapshot.
  // Task reports capture selected files separately; Git turns retain their admitted base.
  const initialHead =
    config.gitWorkspace?.baseCommit ??
    sha256(JSON.stringify({
      repository: "orchestra-managed-runtime",
      worktreePath: config.cwd,
      taskId: authority.taskId,
      attemptId: authority.attemptId,
    }));
  const draft = {
    schemaVersion: AGENT_TASK_MANIFEST_VERSION,
    manifestId: `turn-manifest:${turn.clientTurnId}`,
    objective: `${config.role} conversational turn`,
    acceptanceCriteria: ["Return one schema-conformant Orchestra response"],
    contextReceiptId,
    workspace: {
      repository:
        config.gitWorkspace?.repositoryId ?? "orchestra-managed-runtime",
      executionRoot: config.cwd,
      worktreePath: config.cwd,
      ...(config.remoteExecution === undefined &&
      config.gitWorkspace?.gitDirectory !== undefined &&
      config.gitWorkspace.gitCommonDirectory !== undefined
        ? {
            gitDirectory: config.gitWorkspace.gitDirectory,
            gitCommonDirectory: config.gitWorkspace.gitCommonDirectory,
          }
        : {}),
      attemptId: authority.attemptId,
      fence: config.gitWorkspace?.fence ?? 1,
      branch: config.gitWorkspace?.branch ?? `runtime/${authority.attemptId}`,
      // ADR-167: only the trusted local writable project-Git allocation opts in.
      // Remote, qualification, read-only and legacy manifests retain exact branches.
      ...(config.gitWorkspace !== undefined &&
      config.remoteExecution === undefined &&
      config.sandbox === "workspace-write"
        ? {
            branchSelection: "agent" as const,
            ...(config.gitWorkspace.historyPolicy === undefined
              ? {}
              : { historyPolicy: config.gitWorkspace.historyPolicy }),
          }
        : {}),
      baseSha: initialHead,
      initialHead,
      readPaths: [config.cwd, ...(config.additionalReadableDirectories ?? [])],
      writePaths:
        config.sandbox === "workspace-write"
          ? [config.cwd, ...(config.additionalWritableDirectories ?? [])]
          : [],
    },
    allowedActions:
      config.sandbox === "workspace-write"
        ? ["workspaceRead", "workspaceWrite", "processExecute"]
        : ["workspaceRead"],
    requiredChecks: [],
    budgets: {
      wallClockMs: turn.timeoutMs,
      maxOutputBytes: 16 * 1024 * 1024,
      maxArtifactBytes:
        config.role === "consultant" && config.sandbox === "workspace-write"
          ? MAX_MANAGED_WORKSPACE_BYTES
          : 1,
    },
    expectedEvidence: {
      ...(config.gitWorkspace !== undefined && config.remoteExecution === undefined
        ? { gitScope: "committedHead" as const } : {}),
      workspaceChange: false,
      artifactKinds: [],
    },
  } as const;
  return { ...draft, manifestDigest: sha256(JSON.stringify(draft)) };
}

/** Translate a terminal backend failure while retaining its session and counters; an elapsed turn deadline takes precedence. */
function backendFailure(
  event: Extract<AgentEvent, { readonly type: "TaskFailed" }>,
  timedOut: boolean,
  providerResetAt?: string,
): PersistentCodingAgentSessionError {
  const limited = !timedOut && providerResetAt !== undefined &&
    ["ACP_RUNTIME_FAILURE", "PROVIDER_RATE_LIMITED", "PROVIDER_QUOTA_EXHAUSTED"].includes(event.code);
  const cause = limited ? "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED"
    : timedOut ? "PERSISTENT_TURN_TIMEOUT" : `PERSISTENT_BACKEND_${event.code}`;
  return new PersistentCodingAgentSessionError(
    cause,
    undefined,
    {
      runtimeSessionId: event.sessionId,
      ...(event.counters === undefined ? {} : { counters: event.counters }),
    },
    undefined,
    limited ? {
      version: 1, cause, stage: "execution", effect: "uncertain", recovery: "reconcile",
      identity: { sessionId: event.sessionId }, providerResetAt,
    } : undefined,
  );
}

/**
 * ACP v1 does not carry a native output-schema field. Preserve the contract as
 * an explicit final-response instruction; the existing Manager/consultation
 * parsers still validate the returned JSON before any command can commit.
 */
function structuredOutputInstruction(
  prompt: string,
  outputSchemaJson: string | undefined,
  role: PersistentCodingAgentSessionConfig["role"],
  nativeManager = false,
): string {
  if (
    nativeManager ||
    (role === "consultant" && outputSchemaJson === undefined)
  )
    return prompt;
  if (role === "consultant")
    return [
      prompt,
      "Return one JSON value matching the response schema:",
      outputSchemaJson,
    ].join("\n");
  const structuredContract =
    outputSchemaJson === undefined
      ? []
      : [
          "",
          "Orchestra structured response contract:",
          "After the opening acknowledgment and any required work, return only one JSON value matching this JSON Schema. Do not use Markdown fences or add prose to that final response.",
          outputSchemaJson,
        ];
  return [
    prompt,
    ...structuredContract,
    "",
    "Orchestra first-visible-response contract:",
    "Your first action on this turn MUST be a publish_progress tool call. Do it before detailed analysis, repository inspection, search, reading files, edits, execution, or any other tool call.",
    "In one or two concise Markdown sentences, acknowledge what you understood and state the first work step. This tool call is provisional public commentary, not the final response.",
    "Wait for the publish_progress acknowledgment, then perform the work. Never include hidden reasoning, prompts, secrets, commands, or raw tool output.",
    ...(role === "manager"
      ? [
          "After material findings, checks, corrections, or changes of approach, use publish_progress again when another concise user-visible update is useful.",
        ]
      : []),
  ].join("\n");
}

/** Digest UTF-8 content for backend request identity without persisting the content in diagnostics. */
function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Build continuity-only steering, including bounded correction guidance; this request grants no Task retry or settlement authority. */
function workingSetCheckpointRequest(reason: string, retry = false): string {
  return [
    `Orchestra continuity boundary (${reason}).`,
    ...(retry
      ? [
          "The previous checkpoint tool call was not acknowledged. Make one bounded protocol-correction attempt; this is not authority to retry or change Task work.",
          "Safely replay the same semantic checkpoint after correcting its tool input. Do not alter semantic state merely to create a different idempotency identity.",
        ]
      : []),
    "Call checkpoint_working_set now with the bounded semantic state needed to continue this exact Task.",
    "Prefer summary and nextAction with optional files and checks. Use structured evidence only with exact current Task references.",
    "Make checkpoint_working_set the only tool call in the next tool step; do not call a terminal or another tool concurrently, and wait for its acknowledgement before continuing.",
    "Keep unknown side effects, unresolved questions, limitations, and pending verification explicit; do not include prompts, hidden reasoning, credentials, raw tool output, or bulk source content.",
    "This checkpoint is non-terminal. After it is acknowledged, continue the current Task and still finish with exactly one typed terminal notification.",
  ].join("\n");
}

/** Recognize the checkpoint tool with or without the MCP server namespace prefix. */
function isWorkingSetCheckpointTool(value: string): boolean {
  const normalized = value.trim();
  return (
    normalized === "checkpoint_working_set" ||
    normalized.endsWith("__checkpoint_working_set") ||
    normalized.endsWith("_checkpoint_working_set")
  );
}

/** Read the durable checkpoint head within five seconds; distinguish unknown status from a confirmed absence of a checkpoint. */
async function boundedWorkingSetCheckpointStatus(
  reader: PersistentCodingAgentSessionConfig["workingSetCheckpointStatus"],
): Promise<{
  readonly known: boolean;
  readonly value: {
    readonly checkpointId: string;
    readonly sequence: number;
  } | null;
}> {
  if (reader === undefined) return { known: false, value: null };
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      reader().then(
        (value) => ({ known: true, value }),
        () => ({ known: false, value: null }),
      ),
      new Promise<{ readonly known: false; readonly value: null }>(
        (resolve) => {
          timer = setTimeout(
            () => resolve({ known: false, value: null }),
            5_000,
          );
        },
      ),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Require a nonblank bridge setting before admitting checkpoint supervision. */
function nonEmptyEnvironment(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/** Create the one-shot outcome rendezvous shared by shutdown and the active event consumer. */
function createControlledShutdownCheckpointWaiter(): ControlledShutdownCheckpointWaiter {
  let resolve!: (outcome: ControlledShutdownCheckpointOutcome) => void;
  const promise = new Promise<ControlledShutdownCheckpointOutcome>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
