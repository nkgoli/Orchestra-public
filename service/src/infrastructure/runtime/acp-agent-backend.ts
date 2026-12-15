/** Translate ACP host commands and observations into the provider-neutral AgentBackend contract. Preserve exact Task/attempt authority while a native conversation may be reused as a continuation cache. */
import { createHash, randomUUID } from "node:crypto";

import {
  isPlanUsageReport,
  type PlanUsageReport,
  AGENT_BACKEND_PROTOCOL_VERSION,
  AgentBackendError,
  AgentBackendInvariantError,
  AgentTaskEvidenceInvariantError,
  validateAgentEvent,
  validateAgentInput,
  validateAgentSession,
  validateAgentTaskResultEvidence,
  validateAgentTaskRequest,
  parseAgentToolFailure,
  USAGE_PROVIDERS,
  type UsageProvider,
  type AgentCapability,
  type AgentEvent,
  type AgentInput,
  type AgentReceiptBinding,
  type AgentSession,
  type AgentTaskBinding,
  type AgentTaskRequest,
  type BackendHealth,
  limitAmount,
  type AdjustableLimitsPort,
} from "../../domain/index.js";
import type {
  AgentBackend,
  AgentTaskEvidenceCollectorPort,
  ClockPort,
  IdGeneratorPort,
} from "../../ports/index.js";
import {
  AcpRuntimeHostClientError,
  type AcpRuntimeHostAgent,
  type AcpRuntimeHostClientPort,
  type AcpRuntimeHostObservation,
} from "./acp-runtime-host-client.js";
import { ACP_RUNTIME_BACKEND_ID } from "./acp-runtime-host-discovery.js";
import { ExecutionFailureError } from "../../ports/index.js";
import { runtimeExecutionFailure } from "./execution-failure.js";

const systemClock: ClockPort = { now: () => new Date().toISOString() };
const systemIds: IdGeneratorPort = { nextId: () => randomUUID() };

type AgentBackendDiscovery = Pick<AgentBackend, "health" | "capabilities">;
type AgentEventPayload = AgentEvent extends infer Event
  ? Event extends AgentEvent
    ? Omit<
        Event,
        | "schemaVersion"
        | "eventId"
        | "backendId"
        | "sessionId"
        | "sequence"
        | "observedAt"
        | "binding"
        | "receipt"
      >
    : never
  : never;

export interface AcpAgentBackendOptions {
  /** Roster preparation must not resume a provider conversation. */
  readonly readinessProbe?: true;
  /** History selection only: execution.bind and all events retain current authority. */
  readonly conversationBinding?: AgentTaskBinding;
  readonly client: AcpRuntimeHostClientPort;
  readonly discovery: AgentBackendDiscovery;
  readonly agent: AcpRuntimeHostAgent;
  /** Optional ACP session preference; host-bound model routes intentionally omit it. */
  readonly sessionModelPreference?: string;
  readonly reasoningEffort?: string;
  readonly speed?: string;
  readonly experimentalContextManagement?: boolean;
  readonly evidenceCollector: AgentTaskEvidenceCollectorPort;
  readonly clock?: ClockPort;
  readonly ids?: IdGeneratorPort;
  /** REQ-1/FR-COST-003: observe normalized provider usage at the ACP integration boundary; never affects execution. */
  readonly onUsage?: (observation: {
    /** The adapter or OpenCode route that ran the turn (ADR-256). */
    readonly provider: UsageProvider;
    readonly model: string;
    readonly binding: AgentTaskBinding;
    /** The turn (input) that spent these tokens. */
    readonly turnId: string;
    /** Stable execution-scoped native observation identity when the host can replay usage. */
    readonly eventId?: string;
    readonly raw: unknown;
  }) => void;
  /** ADR-496: observe the plan usage windows the agent reports for its account; never affects execution. */
  readonly onPlanUsage?: (report: PlanUsageReport) => void;
  /** Exact configured model identity for usage attribution; falls back to the agent id. */
  readonly usageModel?: string;
  /** Read the human's saved provider request ceiling before a new turn; retained executions keep their initial ceiling. */
  readonly providerRequestLimit?: () => Promise<number | null>;
  /**
   * ADR-340: which requests that ceiling counts — every request while the token budget is off, otherwise only while the
   * provider reports no token use. The runtime counts every request when this is absent.
   */
  readonly providerRequestLimitScope?: () => Promise<"all" | "unreportedUsage">;
  /** Use the larger image history budget only for a saved media project. */
  readonly isMediaProject?: (projectId: string) => Promise<boolean>;
  readonly diagnostics?: import("../../ports/index.js").OperationalDiagnosticsPort;
  /** A local human's project limit applies equally to Manager, owner and helper prompts. */
  readonly assertProjectBudget?: (binding: AgentTaskBinding) => Promise<void>;
  /** Capture the human's rolling-minute request pace at execution admission. */
  readonly providerRequestsPerMinute?: () => number;
  /** ADR-327: the human-set limits each new turn carries to the runtime. */
  readonly turnLimits?: () => AcpTurnLimits;
}

/** ADR-327: what one turn may attach and how many identical reads come before the runtime stops a loop. */
export interface AcpTurnLimits {
  readonly attachmentCount: number;
  readonly attachmentBytes: number;
  readonly attachmentTotalBytes: number;
  readonly repeatedReads: number;
}

/** The turn limits from the human-set limits. */
export function acpTurnLimits(limits: AdjustableLimitsPort): AcpTurnLimits {
  return {
    attachmentCount: limits.value("attachmentsPerMessage"),
    attachmentBytes: limitAmount(limits, "attachmentMegabytes"),
    attachmentTotalBytes: limitAmount(limits, "promptAttachmentMegabytes"),
    repeatedReads: limits.value("repeatedReadsBeforeWarning"),
  };
}

interface TurnBinding {
  steeringActiveRequestId?: string;
  nativeSteering?: { readonly idempotencyKey: string; readonly fingerprint: string; uncertain: boolean };
  readonly state: SessionState;
  readonly inputId: string;
  readonly receipt: AgentReceiptBinding;
  readonly pending: AcpRuntimeHostObservation[];
  readonly toolsStarted: Set<string>;
  readonly toolsCompleted: Set<string>;
  terminalReceiptObserved: boolean;
  /** ADR-260: the turn stopped because the model reached its output-token limit. */
  outputLimited?: boolean;
  /** ADR-303: only the exact turn's validated proxy observation identifies the configured request cap. */
  providerBudgetExhausted?: { requests: number; maximumRequests: number };
  usage:
    | {
        inputTokens: number | null;
        outputTokens: number | null;
        cacheReadTokens: number | null;
        cacheWriteTokens: number | null;
        reasoningTokens: number | null;
      }
    | undefined;
  admitted: boolean;
  started: boolean;
  finishing: boolean;
  collectingEvidence: boolean;
  connectionIssue?: Extract<AgentEvent, { type: "ProviderConnectionStatus" }>["reasonCode"];
}

interface SessionState {
  session: AgentSession;
  readonly hostSessionKey: string;
  readonly capability: AgentCapability;
  /** Retain only execution/evidence metadata, not the already delivered prompt. */
  readonly request: Pick<AgentTaskRequest, "requestId" | "manifest" | "responseVisibility"> & {
    promptAttachments?: AgentTaskRequest["promptAttachments"];
  };
  readonly events: AgentEventQueue;
  readonly sentInputs: Map<
    string,
    { readonly fingerprint: string; readonly delivery: Promise<void>; readonly nativeSteered?: true }
  >;
  /** Inputs accepted for this execution, including follow-ups waiting behind its native run. */
  readonly turns: TurnBinding[];
  completedTurn?: TurnBinding;
  cancellation?: {
    readonly inputId: string;
    readonly receipt: AgentReceiptBinding;
    readonly terminals: Map<string, AcpRuntimeHostObservation>;
    delivery: Promise<void>;
  };
  nextSequence: number;
  activeInputId: string;
  activeReceipt: AgentReceiptBinding;
  activeRequestId: string | undefined;
  terminal: boolean;
  disconnected: boolean;
  runtimeSequence?: number;
  runtimeObservedAt?: string;
  replayed?: boolean;
}

/** ACP execution behind Orchestra's provider-neutral AgentBackend port. */
export class AcpAgentBackend implements AgentBackend {
  readonly #client: AcpRuntimeHostClientPort;
  readonly #discovery: AgentBackendDiscovery;
  readonly #agent: AcpRuntimeHostAgent;
  readonly #conversationBinding: AgentTaskBinding | undefined;
  readonly #readinessProbe: boolean;
  readonly #sessionModelPreference: string | undefined;
  readonly #reasoningEffort: string | undefined;
  readonly #speed: string | undefined;
  readonly #experimentalContextManagement: boolean;
  readonly #evidenceCollector: AgentTaskEvidenceCollectorPort;
  readonly #clock: ClockPort;
  readonly #ids: IdGeneratorPort;
  readonly #onUsage: AcpAgentBackendOptions["onUsage"];
  readonly #onPlanUsage: AcpAgentBackendOptions["onPlanUsage"];
  readonly #usageModel: string | undefined;
  readonly #providerRequestLimit: AcpAgentBackendOptions["providerRequestLimit"];
  readonly #providerRequestLimitScope: AcpAgentBackendOptions["providerRequestLimitScope"];
  readonly #isMediaProject: AcpAgentBackendOptions["isMediaProject"];
  readonly #diagnostics: AcpAgentBackendOptions["diagnostics"];
  readonly #assertProjectBudget: AcpAgentBackendOptions["assertProjectBudget"];
  readonly #providerRequestsPerMinute: AcpAgentBackendOptions["providerRequestsPerMinute"];
  readonly #turnLimits: AcpAgentBackendOptions["turnLimits"];
  readonly #sessions = new Map<string, SessionState>();
  readonly #nativeSteeringSessions = new Set<string>();
  /** ADR-393: a digest of each host session's native conversation handle, which the host replaces with the conversation. */
  readonly #conversationIdentities = new Map<string, string>();
  readonly #nativeSteering = new Map<string, { fingerprint: string; result: Promise<boolean> }>();
  readonly #turns = new Map<string, TurnBinding>();
  readonly #starts = new Map<
    string,
    { readonly fingerprint: string; readonly delivery: Promise<AgentSession> }
  >();

  /** Capture the exact adapter and preferences, then start one host-event pump for all registered sessions. */
  constructor(options: AcpAgentBackendOptions) {
    this.#client = options.client;
    this.#discovery = options.discovery;
    this.#agent = options.agent;
    this.#conversationBinding = options.conversationBinding;
    this.#readinessProbe = options.readinessProbe === true;
    if (this.#readinessProbe && options.conversationBinding !== undefined) {
      throw new AgentBackendInvariantError("readiness cannot resume Task history");
    }
    this.#sessionModelPreference = options.sessionModelPreference;
    this.#reasoningEffort = options.reasoningEffort;
    this.#speed = options.speed;
    this.#experimentalContextManagement = options.experimentalContextManagement === true;
    this.#evidenceCollector = options.evidenceCollector;
    this.#clock = options.clock ?? systemClock;
    this.#ids = options.ids ?? systemIds;
    this.#onUsage = options.onUsage;
    this.#onPlanUsage = options.onPlanUsage;
    this.#usageModel = options.usageModel;
    this.#providerRequestLimit = options.providerRequestLimit;
    this.#providerRequestLimitScope = options.providerRequestLimitScope;
    this.#isMediaProject = options.isMediaProject;
    this.#diagnostics = options.diagnostics;
    this.#assertProjectBudget = options.assertProjectBudget;
    this.#providerRequestsPerMinute = options.providerRequestsPerMinute;
    this.#turnLimits = options.turnLimits;
    void this.#pumpEvents();
  }

  /** Use discovery readiness rather than inferring health from an existing conversation. */
  health(): Promise<BackendHealth> {
    return this.#discovery.health();
  }

  /** Return a copy of discovered capabilities so callers cannot mutate the admission source. */
  async capabilities(): Promise<readonly AgentCapability[]> {
    return structuredClone(await this.#discovery.capabilities());
  }

  /** The pinned host emits input_delivered only after the authored prompt actually starts. */
  inputDeliveryMode(_sessionId: string): "explicit" { return "explicit"; }

  /**
   * Creates the exact native session without dispatching a model turn. This is
   * the communication-readiness boundary used before Project Chat is enabled.
   */
  async prepareSession(input: {
    readonly binding: AgentTaskBinding;
    readonly cwd: string;
  }): Promise<Readonly<Record<string, number>> | undefined> {
    return this.#startHostSession(
      this.#hostSessionKey(input.binding),
      input.cwd,
    );
  }

  /** ADR-393: open or reuse the binding's native conversation without a model turn when asked, then name it by digest. */
  async conversationIdentity(input: { readonly binding: AgentTaskBinding; readonly cwd: string; readonly open?: boolean }): Promise<string | undefined> {
    const hostSessionKey = this.#hostSessionKey(input.binding);
    if (input.open === true) await this.#startHostSession(hostSessionKey, input.cwd);
    return this.#conversationIdentities.get(hostSessionKey);
  }

  /** Deduplicate the full start request by idempotency key and reject reuse with changed content. */
  async start(request: AgentTaskRequest): Promise<AgentSession> {
    validateAgentTaskRequest(request);
    const fingerprint = requestFingerprint(request);
    const key = `${request.binding.tenantId}\u0000${request.idempotencyKey}`;
    const prior = this.#starts.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw this.#error(
          "start",
          "INVALID_REQUEST",
          false,
          undefined,
          request.receipt.correlationId,
        );
      }
      return structuredClone(await prior.delivery);
    }
    const delivery = this.#start(request).catch((error: unknown) => {
      this.#starts.delete(key);
      throw error;
    });
    this.#starts.set(key, { fingerprint, delivery });
    return structuredClone(await delivery);
  }

  /** Validate active-session authority and deduplicate the exact follow-up; approval decisions are not supported through this seam. */
  async send(sessionId: string, input: AgentInput): Promise<void> {
    validateAgentInput(input);
    const state = this.#activeState(sessionId, "send");
    if (input.kind === "approvalDecision") {
      throw this.#error(
        "send",
        "CAPABILITY_UNSUPPORTED",
        false,
        sessionId,
        input.receipt.correlationId,
      );
    }
    if (state.disconnected) {
      throw this.#error(
        "send",
        "TRANSPORT_FAILURE",
        true,
        sessionId,
        input.receipt.correlationId,
      );
    }
    if (input.receipt.correlationId !== state.session.initialReceipt.correlationId) {
      throw this.#error(
        "send",
        "INVALID_REQUEST",
        false,
        sessionId,
        input.receipt.correlationId,
      );
    }
    const fingerprint = requestFingerprint(input);
    const prior = state.sentInputs.get(input.idempotencyKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw this.#error(
          "send",
          "INVALID_REQUEST",
          false,
          sessionId,
          input.receipt.correlationId,
        );
      }
      return prior.delivery;
    }
    const delivery = this.#deliver(state, input).catch((error: unknown) => {
      state.sentInputs.delete(input.idempotencyKey);
      throw error;
    });
    state.sentInputs.set(input.idempotencyKey, { fingerprint, delivery });
    return delivery;
  }

  /** Restore the exact retained execution and attach to its accepted turn without resubmitting its prompt. */
  /** Reserve exact native input before transport, retaining uncertain outcomes rather than replaying into FIFO. */
  async trySteer(sessionId: string, input: AgentInput): Promise<boolean> {
    validateAgentInput(input);
    const state = this.#sessions.get(sessionId);
    const key = JSON.stringify([sessionId, input.idempotencyKey]), fingerprint = requestFingerprint(input);
    const prior = this.#nativeSteering.get(key);
    if (prior !== undefined) {
      if (prior.fingerprint !== fingerprint) throw this.#error("send", "INVALID_REQUEST", false, sessionId);
      return prior.result;
    }
    if (state === undefined) return false;
    const sent = state.sentInputs.get(input.idempotencyKey);
    if (sent !== undefined) {
      if (sent.fingerprint !== fingerprint) throw this.#error("send", "INVALID_REQUEST", false, sessionId);
      if (sent.nativeSteered) return true;
      throw new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false, "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
    }
    if (state.terminal || state.disconnected || input.kind !== "steer" || state.activeRequestId === undefined ||
        !this.#nativeSteeringSessions.has(state.hostSessionKey)) return false;
    if (input.receipt.correlationId !== state.session.initialReceipt.correlationId) throw this.#error("send", "INVALID_REQUEST", false, sessionId);
    const activeRequestId = state.activeRequestId;
    const binding = this.#bindTurn(state, input.inputId, input.receipt);
    binding.steeringActiveRequestId = activeRequestId;
    binding.nativeSteering = { idempotencyKey: input.idempotencyKey, fingerprint, uncertain: false };
    const result = (async () => {
      let receipt: unknown;
      try {
        if (this.#client.reconnectable) await this.#client.request("execution.input", { input });
        receipt = await this.#client.request<unknown>("turn.steer", { sessionKey: state.hostSessionKey,
          requestId: input.inputId, text: input.content });
        if (!isRecord(receipt) || receipt.requestId !== input.inputId ||
            (receipt.status !== "injected" && receipt.status !== "promptRequired") ||
            (receipt.status === "injected" && receipt.activeRequestId !== activeRequestId)) {
          throw new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false, "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
        }
      } catch (error) {
        binding.nativeSteering!.uncertain = true;
        // The leased stream can retain a confirmed injection after its command reply was lost.
        // That exact acknowledgement settles delivery; it never authorizes another prompt.
        if (binding.pending.some(payload => this.#isNativeSteeringAcknowledgement(binding, payload))) {
          this.#confirmNativeSteering(binding);
          return true;
        }
        if (error instanceof AcpRuntimeHostClientError && error.code === "AUTHENTICATION_REQUIRED") throw this.#operationError("send", error, state);
        throw error;
      }
      if (binding.pending.some(payload => this.#isNativeSteeringAcknowledgement(binding, payload))) {
        this.#confirmNativeSteering(binding);
        return true;
      }
      // Validation above established the receipt shape before an ordinary FIFO fallback is safe.
      const confirmed = receipt as Record<string, unknown>;
      if (confirmed.status === "promptRequired") {
        this.#removeTurn(binding);
        state.sentInputs.delete(input.idempotencyKey);
        if (state.turns.length === 0 && state.completedTurn !== undefined) void this.#completeTurn(state.completedTurn);
        return false;
      }
      binding.admitted = true;
      for (const payload of binding.pending.splice(0)) this.#handlePayload(payload);
      this.#removeTurn(binding);
      state.sentInputs.set(input.idempotencyKey, { fingerprint, delivery: Promise.resolve(), nativeSteered: true });
      if (state.turns.length === 0 && state.completedTurn !== undefined) void this.#completeTurn(state.completedTurn);
      return true;
    })();
    this.#nativeSteering.set(key, { fingerprint, result });
    const delivery = result.then(() => undefined);
    void delivery.catch(() => undefined);
    state.sentInputs.set(input.idempotencyKey, { fingerprint, delivery });
    void result.catch(() => undefined);
    return result;
  }

  /** Match only the captured execution's authenticated positive injection acknowledgement. */
  #isNativeSteeringAcknowledgement(turn: TurnBinding, payload: AcpRuntimeHostObservation): boolean {
    return payload.kind === "turn.event" && isRecord(payload.event) && payload.event.type === "status" &&
      payload.event.tag === "input_delivered" && payload.event.delivery === "steered" &&
      payload.event.activeRequestId === turn.steeringActiveRequestId;
  }

  /** Repair a lost native reply from retained proof while keeping the original execution's terminal receipt. */
  #confirmNativeSteering(turn: TurnBinding): void {
    const native = turn.nativeSteering!;
    turn.admitted = true;
    for (const payload of turn.pending.splice(0)) this.#handlePayload(payload);
    this.#removeTurn(turn);
    turn.state.sentInputs.set(native.idempotencyKey, { fingerprint: native.fingerprint,
      delivery: Promise.resolve(), nativeSteered: true });
    this.#nativeSteering.set(JSON.stringify([turn.state.session.sessionId, native.idempotencyKey]),
      { fingerprint: native.fingerprint, result: Promise.resolve(true) });
    if (turn.state.turns.length === 0 && turn.state.completedTurn !== undefined) void this.#completeTurn(turn.state.completedTurn);
  }

  /** Restore the exact retained execution and attach to its accepted turn without resubmitting its prompt. */
  async recover(binding: AgentTaskBinding, expectedRequestId?: string): Promise<{
    readonly session: AgentSession; readonly request: AgentTaskRequest; readonly input?: AgentInput;
  } | undefined> {
    if (!this.#client.reconnectable) {
      if (expectedRequestId !== undefined) return undefined;
      throw this.#error("start", "CAPABILITY_UNSUPPORTED", false);
    }
    try {
      const restored = await this.#client.request<{
        request: AgentTaskRequest; input?: AgentInput; pendingInputs?: AgentInput[]; deliveredInputs?: AgentInput[];
      } | null>("execution.restore", { binding, expectedRequestId });
      if (restored === null && expectedRequestId !== undefined) return undefined;
      if (restored === null) throw this.#error("start", "INVALID_REQUEST", false);
      validateAgentTaskRequest(restored.request);
      if (["tenantId", "projectId", "taskId", "attemptId", "workReceiptId"].some(key =>
        restored.request.binding[key as keyof AgentTaskBinding] !== binding[key as keyof AgentTaskBinding])) {
        throw this.#error("start", "INVALID_REQUEST", false);
      }
      const capability = await this.#requireCapability(restored.request);
      const state = this.#registerSession(restored.request, capability);
      await this.#startHostSession(state.hostSessionKey, state.request.manifest.workspace.worktreePath);
      const input = restored.input;
      if (input !== undefined) {
        validateAgentInput(input);
        if (input.kind === "approvalDecision" || input.receipt.correlationId !== restored.request.receipt.correlationId) {
          throw this.#error("start", "INVALID_REQUEST", false);
        }
        state.activeInputId = input.inputId;
        state.activeReceipt = structuredClone(input.receipt);
        state.sentInputs.set(input.idempotencyKey, { fingerprint: requestFingerprint(input), delivery: Promise.resolve() });
      }
      const activeTurn = this.#bindTurn(state, state.activeInputId, state.activeReceipt);
      for (const delivered of restored.deliveredInputs ?? []) {
        validateAgentInput(delivered);
        if (delivered.kind !== "steer" || delivered.receipt.correlationId !== restored.request.receipt.correlationId) throw this.#error("start", "INVALID_REQUEST", false);
        state.sentInputs.set(delivered.idempotencyKey, { fingerprint: requestFingerprint(delivered), delivery: Promise.resolve(), nativeSteered: true });
        this.#emit(state, delivered.receipt, { type: "InputDelivered", inputId: delivered.inputId, delivery: "steered" });
      }
      const pendingTurns = (restored.pendingInputs ?? []).map((pending) => {
        validateAgentInput(pending);
        if (pending.kind === "approvalDecision" || pending.receipt.correlationId !== restored.request.receipt.correlationId ||
            state.turns.some((turn) => turn.inputId === pending.inputId)) {
          throw this.#error("start", "INVALID_REQUEST", false);
        }
        const turn = this.#bindTurn(state, pending.inputId, pending.receipt);
        state.sentInputs.set(pending.idempotencyKey, { fingerprint: requestFingerprint(pending), delivery: Promise.resolve() });
        return turn;
      });
      // Install every restored binding before replay can finish the first run.
      await this.#dispatchTurn(state, state.activeInputId, state.activeReceipt, "", "prompt", () =>
        this.#emit(state, state.activeReceipt, { type: "SessionStarted", capabilityId: capability.capabilityId }), true, activeTurn);
      for (const turn of pendingTurns) {
        await this.#dispatchTurn(state, turn.inputId, turn.receipt, "", "prompt", undefined, true, turn);
      }
      return { session: structuredClone(state.session), request: structuredClone(restored.request),
        ...(input === undefined ? {} : { input: structuredClone(input) }) };
    } catch (error) {
      const reason = (error instanceof AcpRuntimeHostClientError || error instanceof AgentBackendError) &&
        error.code === "AUTHENTICATION_REQUIRED" ? error.code
        : error instanceof AcpRuntimeHostClientError ? error.reasonCode ?? error.code
        : error instanceof AgentBackendError ? error.detailCode ?? error.code : "ACP_RUNTIME_RECOVERY_FAILED";
      // An unavailable lookup is not evidence that the original execution never started.
      throw runtimeExecutionFailure(error, {
        cause: /^[A-Z][A-Z0-9_]{0,127}$/u.test(reason) ? reason : "ACP_RUNTIME_RECOVERY_FAILED",
        stage: "recovery", effect: "uncertain", recovery: reason === "AUTHENTICATION_REQUIRED" ? "none" : "reconcile",
        identity: { taskId: binding.taskId, attemptId: binding.attemptId },
      });
    }
  }

  /** Expose this session's ordered neutral events through its single-reader queue. */
  async *events(sessionId: string): AsyncIterable<AgentEvent> {
    yield* this.#state(sessionId, "events").events.read(sessionId);
  }

  /** Require advertised cancellation, await the host command and emit a terminal non-retryable cancellation outcome. */
  async cancel(sessionId: string): Promise<void> {
    const state = this.#state(sessionId, "cancel");
    if (state.session.lifecycle === "closed" || (state.terminal && state.session.lifecycle !== "failed")) {
      throw this.#error("cancel", "SESSION_CLOSED", false, sessionId);
    }
    if (!state.capability.supports.cancel) {
      throw this.#error("cancel", "CANCEL_UNSUPPORTED", false, sessionId);
    }
    if (state.cancellation) return state.cancellation.delivery;
    const cancellation = {
      inputId: state.activeInputId,
      receipt: structuredClone(state.activeReceipt),
      terminals: new Map<string, AcpRuntimeHostObservation>(),
      delivery: Promise.resolve(),
    };
    state.cancellation = cancellation;
    cancellation.delivery = this.#cancelActive(state, cancellation);
    return cancellation.delivery;
  }

  /** Keep cancellation tied to its captured active input while the host aborts and joins native work. */
  async #cancelActive(state: SessionState, cancellation: NonNullable<SessionState["cancellation"]>): Promise<void> {
    try {
      const result = await this.#client.request<unknown>("turn.cancel", {
        sessionKey: state.hostSessionKey,
      });
      if (!isRecord(result) || result.sessionKey !== state.hostSessionKey || result.cancelled !== true) {
        throw new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false);
      }
    } catch (error) {
      try {
        if (await this.#client.stopFailedRuntime?.()) {
          delete state.cancellation;
          // Native failure remains the execution outcome even if its terminal
          // frame arrived during the verified shutdown. Unstarted queue entries
          // and natural completion cannot override the captured Stop receipt.
          for (const terminal of cancellation.terminals.values()) {
            if (terminal.kind === "turn.failure" || (terminal.kind === "turn.result" &&
                isRecord(terminal.result) && terminal.result.status === "failed")) {
              this.#handlePayload(terminal);
            }
          }
          const failedHost = this.#client.terminalFailure;
          if (failedHost !== undefined) this.#failHost(failedHost);
          if (state.terminal) return;
          this.#emit(state, cancellation.receipt, {
            type: "TaskFailed", inputId: cancellation.inputId, code: "CANCELLED",
            retryable: false, summaryCode: "cancelled-by-orchestra",
          });
          this.#finish(state, "cancelled");
          return;
        }
      } catch (stopError) {
        error = stopError;
      }
      delete state.cancellation;
      // Refusal is not cancellation. Replay actual native outcomes and retain
      // an unfinished run's event binding for continued observation/recovery.
      for (const terminal of cancellation.terminals.values()) this.#handlePayload(terminal);
      if (!state.terminal && state.turns.length === 0 && state.completedTurn !== undefined) {
        void this.#completeTurn(state.completedTurn);
      }
      throw this.#operationError("cancel", error, state);
    }
    delete state.cancellation;
    if (state.terminal) return;
    this.#emit(state, cancellation.receipt, {
      type: "TaskFailed",
      inputId: cancellation.inputId,
      code: "CANCELLED",
      retryable: false,
      summaryCode: "cancelled-by-orchestra",
    });
    this.#finish(state, "cancelled");
  }

  /** Reopen an eligible disconnected native session using its existing key and checkout; do not start another turn. */
  async resume(sessionId: string): Promise<AgentSession> {
    const state = this.#state(sessionId, "resume");
    if (state.session.lifecycle === "closed") {
      throw this.#error("resume", "SESSION_CLOSED", false, sessionId);
    }
    if (!state.capability.supports.resume) {
      throw this.#error("resume", "RESUME_UNSUPPORTED", false, sessionId);
    }
    if (!state.disconnected || state.terminal) {
      return structuredClone(state.session);
    }
    try {
      await this.#startHostSession(state.hostSessionKey, state.request.manifest.workspace.worktreePath);
      state.disconnected = false;
      return structuredClone(state.session);
    } catch (error) {
      throw this.#operationError("resume", error, state);
    }
  }

  /** Close the exact native session and terminate any unfinished local event stream. */
  async close(sessionId: string): Promise<void> {
    const state = this.#state(sessionId, "close");
    if (state.session.lifecycle === "closed") return;
    try {
      await this.#client.request("session.close", {
        sessionKey: state.hostSessionKey,
      });
    } catch (error) {
      throw this.#operationError("close", error, state);
    }
    if (!state.terminal) {
      this.#emit(state, state.activeReceipt, {
        type: "TaskFailed",
        inputId: state.activeInputId,
        code: "SESSION_CLOSED",
        retryable: false,
        summaryCode: "acp-session-closed",
      });
      this.#finish(state, "failed");
    }
    delete state.request.promptAttachments;
    delete state.completedTurn;
    state.session = { ...state.session, lifecycle: "closed" };
  }

  /** Bind reconnectable execution before opening the native session and submitting the first turn. */
  async #start(request: AgentTaskRequest): Promise<AgentSession> {
    if (this.#assertProjectBudget) await this.#assertProjectBudget(request.binding);
    const capability = await this.#requireCapability(request);
    const state = this.#registerSession(request, capability);
    try {
      if (this.#client.reconnectable) await this.#client.request("execution.bind", { request });
      await this.#startHostSession(state.hostSessionKey, state.request.manifest.workspace.worktreePath);
      await this.#dispatchTurn(state, request.requestId, request.receipt, taskMessage(request), "prompt", () =>
        this.#emit(state, request.receipt, { type: "SessionStarted", capabilityId: capability.capabilityId }));
      return structuredClone(state.session);
    } catch (error) {
      this.#sessions.delete(state.session.sessionId);
      if (error instanceof ExecutionFailureError) throw error;
      throw this.#operationError("start", error, state);
    }
  }

  /** Require the requested capability and exact runtime identity; no provider or model fallback is selected here. */
  async #requireCapability(request: AgentTaskRequest): Promise<AgentCapability> {
    const health = await this.health();
    if (health.status === "unavailable") {
      throw this.#error(
        "start",
        "BACKEND_UNAVAILABLE",
        true,
        undefined,
        request.receipt.correlationId,
      );
    }

    const capability = (await this.capabilities()).find(
      ({ capabilityId }) => capabilityId === request.capabilityId,
    );
    const expectedRuntimeFamily =
      this.#agent === "ollama"
      ? "localModel"
      : "externalHarness";
    if (
      !capability ||
      capability.runtime.family !== expectedRuntimeFamily ||
      capability.runtime.runtimeId !== this.#agent ||
      capability.readiness === "unavailable" ||
      !capability.supports.send
    ) {
      throw this.#error(
        "start",
        "CAPABILITY_UNSUPPORTED",
        false,
        undefined,
        request.receipt.correlationId,
      );
    }
    return capability;
  }

  /** Create attempt-bound neutral state and an event queue while retaining a separate native conversation key. */
  #registerSession(request: AgentTaskRequest, capability: AgentCapability): SessionState {
    const hostSessionKey = this.#hostSessionKey(request.binding);
    const session: AgentSession = {
      sessionId: acpSessionId(hostSessionKey, request.idempotencyKey),
      backendId: ACP_RUNTIME_BACKEND_ID,
      capabilityId: request.capabilityId,
      binding: structuredClone(request.binding),
      initialReceipt: structuredClone(request.receipt),
      lifecycle: "active",
    };
    validateAgentSession(session);
    const state: SessionState = {
      session,
      hostSessionKey,
      capability,
      request: {
        requestId: request.requestId,
        manifest: structuredClone(request.manifest),
        ...(request.responseVisibility === undefined ? {} : { responseVisibility: request.responseVisibility }),
        ...(request.promptAttachments === undefined ? {} : { promptAttachments: structuredClone(request.promptAttachments) }),
      },
      events: new AgentEventQueue(),
      sentInputs: new Map(),
      turns: [],
      nextSequence: 1,
      activeInputId: request.requestId,
      activeReceipt: structuredClone(request.receipt),
      activeRequestId: undefined,
      terminal: false,
      disconnected: false,
    };
    this.#sessions.set(session.sessionId, state);
    return state;
  }

  /** Allow retained conversation identity only within the same tenant/project/Task; current execution receipts remain separate. */
  #hostSessionKey(binding: AgentTaskBinding): string {
    const conversation = this.#conversationBinding;
    if (conversation && (conversation.tenantId !== binding.tenantId ||
        conversation.projectId !== binding.projectId || conversation.taskId !== binding.taskId)) {
      throw new AgentBackendInvariantError("conversation must belong to the same Task");
    }
    return acpHostSessionKey(this.#agent, conversation ?? binding);
  }

  /** Open the exact checkout and preferences, requiring an existing native conversation when recovery requested one. */
  async #startHostSession(hostSessionKey: string, cwd: string): Promise<Readonly<Record<string, number>> | undefined> {
    const result = await this.#client.request<unknown>("session.start", {
      sessionKey: hostSessionKey,
      sessionMode: this.#readinessProbe ? "oneshot" : "persistent",
      cwd,
      ...(this.#conversationBinding === undefined ? {} : { requireExisting: true }),
      ...(this.#sessionModelPreference === undefined
        ? {}
        : { model: this.#sessionModelPreference }),
      ...(this.#reasoningEffort === undefined
        ? {}
        : { reasoningEffort: this.#reasoningEffort }),
      ...(this.#speed === undefined ? {} : { speed: this.#speed }),
      ...(this.#agent === "codex"
        ? { experimentalContextManagement: this.#experimentalContextManagement }
        : {}),
    });
    if (
      !isRecord(result) ||
      result.sessionKey !== hostSessionKey ||
      result.backend !== "acpx"
    ) {
      throw new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false);
    }
    if (isRecord(result.features) && result.features.nativeSteering === true) this.#nativeSteeringSessions.add(hostSessionKey);
    else this.#nativeSteeringSessions.delete(hostSessionKey);
    // The handle names the native conversation; only its digest is kept, so no path or provider identifier is retained.
    if (typeof result.runtimeSessionName === "string" && result.runtimeSessionName.trim().length > 0) {
      this.#conversationIdentities.set(hostSessionKey, createHash("sha256").update(result.runtimeSessionName, "utf8").digest("hex"));
    } else this.#conversationIdentities.delete(hostSessionKey);
    return sessionPreparationCounters(result.preparationTiming);
  }

  /** Register a follow-up before asynchronous admission without replacing the active run's event binding. */
  async #deliver(
    state: SessionState,
    input: Exclude<AgentInput, { kind: "approvalDecision" }>,
  ): Promise<void> {
    const binding = this.#bindTurn(state, input.inputId, input.receipt);
    try {
      if (this.#assertProjectBudget) await this.#assertProjectBudget(state.session.binding);
      if (this.#client.reconnectable) await this.#client.request("execution.input", { input });
      if (state.terminal) {
        throw this.#error("send", "SESSION_CLOSED", false, state.session.sessionId, input.receipt.correlationId);
      }
      await this.#dispatchTurn(state, input.inputId, input.receipt, input.content,
        input.kind === "steer" ? "steer" : "prompt", undefined, false, binding);
    } catch (error) {
      this.#removeTurn(binding);
      // A rejected follow-up does not erase the original run's successful outcome.
      const completed = state.completedTurn;
      if (!state.terminal && state.turns.length === 0 && completed !== undefined) {
        void this.#completeTurn(completed);
      }
      if (error instanceof AcpRuntimeHostClientError && error.code === "AUTHENTICATION_REQUIRED") throw this.#operationError("send", error, state);
      throw error;
    }
  }

  /** Keep every admitted input's receipt until its actual run ends. */
  #bindTurn(state: SessionState, requestId: string, receipt: AgentReceiptBinding): TurnBinding {
    if (this.#turns.has(turnKey(state.hostSessionKey, requestId))) {
      throw this.#error("send", "INVALID_REQUEST", false, state.session.sessionId, receipt.correlationId);
    }
    const binding: TurnBinding = {
      state,
      inputId: requestId,
      receipt: structuredClone(receipt),
      pending: [],
      toolsStarted: new Set(),
      toolsCompleted: new Set(),
      terminalReceiptObserved: false,
      usage: undefined,
      admitted: false,
      started: false,
      finishing: false,
      collectingEvidence: false,
    };
    const key = turnKey(state.hostSessionKey, requestId);
    this.#turns.set(key, binding);
    state.turns.push(binding);
    if (state.activeRequestId === undefined && state.turns.length === 1) this.#activateTurn(binding);
    return binding;
  }

  /** Activation follows host execution, never acceptance of a queued input. */
  #activateTurn(turn: TurnBinding): void {
    turn.started = true;
    turn.state.activeRequestId = turn.inputId;
    turn.state.activeInputId = turn.inputId;
    turn.state.activeReceipt = structuredClone(turn.receipt);
  }

  /** Remove a finished or rejected input without touching another input's binding. */
  #removeTurn(turn: TurnBinding): void {
    this.#turns.delete(turnKey(turn.state.hostSessionKey, turn.inputId));
    const index = turn.state.turns.indexOf(turn);
    if (index !== -1) turn.state.turns.splice(index, 1);
  }

  /** Buffer early observations until the matching accepted receipt arrives; recovery attaches without prompt replay. */
  async #dispatchTurn(
    state: SessionState,
    requestId: string,
    receipt: AgentReceiptBinding,
    text: string,
    mode: "prompt" | "steer",
    admitted?: () => void,
    attach = false,
    binding = this.#bindTurn(state, requestId, receipt),
  ): Promise<void> {
    if (mode === "steer" && state.activeRequestId !== undefined && state.activeRequestId !== binding.inputId) binding.steeringActiveRequestId = state.activeRequestId;
    try {
      const params = {
        sessionKey: state.hostSessionKey,
        requestId,
        ...(attach ? {} : {
          text,
          mode,
          timeoutMs: state.request.manifest.budgets.wallClockMs,
          ...(this.#providerRequestLimit === undefined ? {} : { providerRequestLimit: await this.#providerRequestLimit() }),
          ...(this.#providerRequestLimitScope === undefined ? {} : { providerRequestLimitScope: await this.#providerRequestLimitScope() }),
          ...(await this.#isMediaProject?.(state.session.binding.projectId) ? { mediaProject: true } : {}),
          ...(this.#providerRequestsPerMinute === undefined ? {} : { providerRequestsPerMinute: this.#providerRequestsPerMinute() }),
          ...(this.#turnLimits === undefined ? {} : { limits: this.#turnLimits() }),
          ...(requestId === state.request.requestId && state.request.promptAttachments !== undefined
            ? { attachments: state.request.promptAttachments }
            : {}),
        }),
      };
      // A settings change or another worker's usage can arrive during session preparation.
      // Reattaching to an existing receipt consumes no new allowance and must stay possible.
      if (!attach && this.#assertProjectBudget) await this.#assertProjectBudget(state.session.binding);
      const result = await this.#client.request<unknown>(attach ? "turn.attach" : "turn.start", params);
      if (
        !isRecord(result) ||
        result.requestId !== requestId ||
        result.status !== "accepted"
      ) {
        throw new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false);
      }
      admitted?.();
      binding.admitted = true;
      // The host owns the accepted attachment references. Follow-ups and replay attach
      // to that turn without sending them again; do not keep a second copy in
      // every completed neutral session of a long-lived Manager conversation.
      if (requestId === state.request.requestId) delete state.request.promptAttachments;
      if (result.delivery === "steered") {
        if (binding.steeringActiveRequestId === undefined || result.activeRequestId !== binding.steeringActiveRequestId) throw new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false, "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
        for (const payload of binding.pending.splice(0)) this.#handlePayload(payload);
        this.#removeTurn(binding);
        if (state.turns.length === 0 && state.completedTurn !== undefined) void this.#completeTurn(state.completedTurn);
        return;
      }
      for (const payload of binding.pending.splice(0)) {
        this.#handlePayload(payload);
      }
    } catch (error) {
      this.#removeTurn(binding);
      throw error;
    }
  }

  /** Route host observations and propagate connection failure to every unfinished neutral session. */
  async #pumpEvents(): Promise<void> {
    try {
      for await (const event of this.#client.events()) {
        if (event.kind === "disconnected") {
          for (const state of this.#sessions.values()) {
            if (!state.terminal) state.disconnected = true;
          }
          this.#failAll(
            "TRANSPORT_FAILURE",
            true,
            "acp-runtime-host-disconnected",
          );
        } else if (event.kind === "failure") {
          this.#failHost(event);
        } else {
          this.#handlePayload(event.payload);
        }
      }
    } catch (error) {
      if (error instanceof AcpRuntimeHostClientError && error.code === "AUTHENTICATION_REQUIRED") {
        this.#failAll(error.code, false, runtimeTaskFailureSummary(error.code));
      } else this.#failAll("TRANSPORT_FAILURE", true, "acp-runtime-event-stream-failed");
    }
  }

  /** Ignore stale turns, map visible output/tool/usage events and keep private reasoning out of completion text. */
  #handlePayload(value: AcpRuntimeHostObservation): void {
    const turn = this.#turns.get(turnKey(value.sessionKey, value.requestId));
    if (!turn) return;
    if (!turn.admitted) {
      turn.pending.push(structuredClone(value));
      if (turn.nativeSteering?.uncertain && this.#isNativeSteeringAcknowledgement(turn, value)) this.#confirmNativeSteering(turn);
      return;
    }
    if (turn.finishing || turn.state.terminal) return;
    if (value.kind !== "turn.event" && turn.state.cancellation !== undefined) {
      if (!turn.state.cancellation.terminals.has(value.requestId)) {
        turn.state.cancellation.terminals.set(value.requestId, structuredClone(value));
      }
      return;
    }
    if (value.runtimeSequence !== undefined) turn.state.runtimeSequence = value.runtimeSequence;
    if (value.observedAt !== undefined) turn.state.runtimeObservedAt = value.observedAt;
    turn.state.replayed = value.replayed === true;
    const hostEvent = value.kind === "turn.event" && isRecord(value.event) ? value.event : undefined;
    if (hostEvent?.type === "status" && hostEvent.tag === "input_delivered") {
      if (hostEvent.delivery === "steered" && hostEvent.activeRequestId !== turn.steeringActiveRequestId) return;
      if (hostEvent.delivery === "prompt" || hostEvent.delivery === "steered") this.#emit(turn.state, turn.receipt,
        { type: "InputDelivered", inputId: turn.inputId, delivery: hostEvent.delivery });
      if (hostEvent.delivery === "steered") return;
    }
    if (hostEvent?.type === "status" && hostEvent.tag === "turn_queued") return;
    if (!turn.started && value.kind === "turn.result" && isRecord(value.result) && value.result.status === "cancelled") {
      // A discarded queue entry never became the execution owner. It cannot
      // turn the active run's natural result into a failure under its receipt.
      turn.finishing = true;
      this.#removeTurn(turn);
      if (turn.state.turns.length === 0 && turn.state.completedTurn !== undefined) {
        void this.#completeTurn(turn.state.completedTurn);
      }
      return;
    }
    // Older hosts have no turn_started observation; their first run observation
    // still identifies the receipt actually producing model/tool activity.
    this.#activateTurn(turn);
    if (value.kind === "turn.failure") {
      const code = runtimeTaskFailureCode(value.code);
      this.#reportRuntimeError(turn, value.message, code);
      this.#failTurn(
        turn,
        code,
        value.retryable === true,
        runtimeTaskFailureSummary(code),
      );
      return;
    }
    if (value.kind === "turn.result") {
      const result = isRecord(value.result) ? value.result : undefined;
      if (result?.status === "failed") {
        const error = isRecord(result.error) ? result.error : undefined;
        const code = runtimeTaskFailureCode(error?.code);
        this.#reportRuntimeError(turn, error?.message, code);
        this.#failTurn(
          turn,
          code,
          error?.retryable === true,
          runtimeTaskFailureSummary(code),
        );
        return;
      }
      if (!result || result.status !== "completed") {
        this.#failTurn(
          turn,
          result?.status === "cancelled" ? "CANCELLED" : "PROTOCOL_FAILURE",
          false,
          result?.status === "cancelled"
            ? "cancelled-by-runtime"
            : "acp-result-invalid",
        );
        return;
      }
      if (result.stopReason === "max_tokens") turn.outputLimited = true;
      if (!turn.finishing) {
        turn.finishing = true;
        this.#removeTurn(turn);
        turn.state.completedTurn = turn;
        if (turn.state.turns.length === 0) void this.#completeTurn(turn);
      }
      return;
    }
    const event = isRecord(value.event) ? value.event : undefined;
    if (!event) return;
    if (event.type === "status" && event.tag === "provider_request_size") {
      if (!turn.state.replayed) void this.#recordRequestSize(turn, event);
      return;
    }
    if (event.type === "status" && event.tag === "provider_budget_exhausted") {
      const counts = isRecord(event.breakdown) ? event.breakdown : undefined;
      const requests = counts?.providerRequests;
      const maximumRequests = counts?.maximumProviderRequests;
      // The proxy admits exactly the captured cap and refuses the next request. Invalid or contradictory metadata never
      // invents a cap from current settings; ADR-340 paces the per-minute rate, so it never stops a turn.
      if (turn.providerBudgetExhausted === undefined && (event.budget === undefined || event.budget === "totalRequests") &&
          typeof requests === "number" && Number.isSafeInteger(requests) &&
          typeof maximumRequests === "number" && Number.isSafeInteger(maximumRequests) &&
          maximumRequests >= 1 && maximumRequests <= 10_000 && requests === maximumRequests && counts?.windowSeconds === undefined) {
        turn.providerBudgetExhausted = { requests, maximumRequests };
      }
      return;
    }
    if (event.type === "status" && event.tag === "terminal_notification_accepted" &&
        (event.kind === "submission" || event.kind === "blocked") && event.source === "bridge_receipt") {
      if (!turn.terminalReceiptObserved) {
        turn.terminalReceiptObserved = true;
        this.#emit(turn.state, turn.receipt, {
          type: "TerminalNotificationAccepted", inputId: turn.inputId, kind: event.kind,
        });
      }
      return;
    }
    if (event.type === "provider_connection") {
      if (
        event.status !== "retrying" ||
        typeof event.reasonCode !== "string" ||
        !["PROVIDER_STREAM_DISCONNECTED", "PROVIDER_CONNECTION_FAILED", "PROVIDER_RETRYING"].includes(event.reasonCode)
      ) return;
      if (turn.connectionIssue !== event.reasonCode) {
        turn.connectionIssue = event.reasonCode as NonNullable<TurnBinding["connectionIssue"]>;
        this.#emit(turn.state, turn.receipt, {
          type: "ProviderConnectionStatus",
          inputId: turn.inputId,
          status: "retrying",
          reasonCode: turn.connectionIssue,
        });
      }
      return;
    }
    if (
      turn.connectionIssue !== undefined &&
      ((event.type === "text_delta" && isText(event.text) &&
        (event.stream === "output" || event.stream === "thought")) ||
        (event.type === "tool_call" && isText(event.toolCallId)) ||
        (event.type === "public_commentary" && isText(event.messageId) &&
          isText(event.text) && event.text.length <= 4_000))
    ) {
      // Only real provider content restores the stream. Usage/status polling
      // cannot disguise a disconnected response. No private content is copied.
      this.#emit(turn.state, turn.receipt, {
        type: "ProviderConnectionStatus",
        inputId: turn.inputId,
        status: "restored",
        reasonCode: turn.connectionIssue,
      });
      delete turn.connectionIssue;
    }
    if (
      event.type === "public_commentary" &&
      isText(event.messageId) &&
      isText(event.text) &&
      event.text.length <= 4_000
    ) {
      this.#emit(turn.state, turn.receipt, {
        type: "PublicCommentaryDelta",
        inputId: turn.inputId,
        // Only #reportRuntimeError can issue a runtime error for the active input.
        messageId: event.messageId === `runtime-error:${turn.inputId}` ? `commentary:${turn.inputId}` : event.messageId,
        text: event.text,
        provisional: true,
      });
      return;
    }
    // ACP uses the same text_delta envelope for visible agent messages and
    // private reasoning. Only output-stream chunks are completion content;
    // concatenating thought-stream chunks corrupts structured responses.
    if (
      event.type === "text_delta" &&
      event.stream === "output" &&
      isText(event.text)
    ) {
      const messageId = isText(event.messageId)
        ? event.messageId
        : `output:${turn.inputId}`;
      this.#emit(turn.state, turn.receipt, {
        type: "MessageDelta",
        inputId: turn.inputId,
        ...(isText(event.messageId) ? { messageId: event.messageId } : {}),
        text: event.text,
        provisional: true,
      });
      if (
        turn.state.request.responseVisibility === "assistantVisible" &&
        event.text.length <= 16_000
      ) {
        this.#emit(turn.state, turn.receipt, {
          type: "AssistantVisibleDelta",
          inputId: turn.inputId,
          messageId,
          text: event.text,
          provisional: true,
        });
      }
      return;
    }
    // ADR-400: Claude, Codex and Muse compact natively and the host compacts OpenCode; either way the conversation no longer
    // holds the full prompt a later turn's delta patches.
    // ADR-496: a plan's usage windows are an observation for the agent's card, never a turn event; a replay is older news.
    if (event.type === "status" && event.tag === "plan_usage") {
      if (!turn.state.replayed && isPlanUsageReport(event.planUsage)) {
        try { this.#onPlanUsage?.(structuredClone(event.planUsage)); } catch { /* an observer never affects the turn */ }
      }
      return;
    }
    if (event.type === "status" && event.tag === "compaction_started" && event.reason === "requestSize") {
      this.#emit(turn.state, turn.receipt, {
        type: "PublicCommentaryDelta", inputId: turn.inputId, messageId: `request-size-recovery:${turn.inputId}`,
        text: "The model request was too large. Shortening the conversation to continue with the saved work.", provisional: true,
      });
      return;
    }
    if (event.type === "status" && event.tag === "compaction_completed") {
      this.#emit(turn.state, turn.receipt, { type: "ContextCompacted", inputId: turn.inputId });
      return;
    }
    if (event.type === "status" && event.tag === "usage_update") {
      const breakdown = isRecord(event.breakdown) ? event.breakdown : event;
      const usage = {
        inputTokens: readTokenCount(breakdown.inputTokens),
        outputTokens: readTokenCount(breakdown.outputTokens),
        cacheReadTokens: readTokenCount(breakdown.cachedReadTokens ?? breakdown.cacheReadTokens),
        cacheWriteTokens: readTokenCount(breakdown.cachedWriteTokens ?? breakdown.cacheWriteTokens),
        reasoningTokens: readTokenCount(breakdown.thoughtTokens ?? breakdown.reasoningTokens),
      };
      // ADR-256: a report is either a token increment or only a context-window
      // reading. A context reading is never usage, and `size: 0` means no window.
      const measured = Object.values(usage).some((count) => count !== null);
      const size = readTokenCount(event.size);
      const contextUsedTokens = size === null || size > 0 ? readTokenCount(event.used) : null;
      if (measured) turn.usage = usage;
      if (turn.state.capability.supports.usage) {
        const costUsd = readCost(breakdown.costUsd);
        const costProvenance = readCostProvenance(breakdown.costProvenance);
        const usageEvent = this.#emit(turn.state, turn.receipt, {
          type: "UsageReported",
          inputId: turn.inputId,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          ...(usage.cacheWriteTokens === null ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
          ...(usage.reasoningTokens === null ? {} : { reasoningTokens: usage.reasoningTokens }),
          contextUsedTokens,
          ...(costUsd === undefined ? {} : { costUsd }),
          ...(costProvenance === undefined ? {} : { costProvenance }),
          ...(readTokenCount(breakdown.totalDurationMs) === null ? {} : { totalDurationMs: readTokenCount(breakdown.totalDurationMs) }),
          ...(readTokenCount(breakdown.loadDurationMs) === null ? {} : { loadDurationMs: readTokenCount(breakdown.loadDurationMs) }),
          ...(readTokenCount(breakdown.promptEvalDurationMs) === null ? {} : { promptEvalDurationMs: readTokenCount(breakdown.promptEvalDurationMs) }),
          ...(readTokenCount(breakdown.evalDurationMs) === null ? {} : { evalDurationMs: readTokenCount(breakdown.evalDurationMs) }),
        });
        // REQ-1/FR-COST-003: hand the raw normalized usage to the optional telemetry observer; never affects execution.
        // A provider may report a charge without counts. A context-window reading alone is never usage.
        if (measured || costUsd != null) {
          this.#onUsage?.({
            provider: usageProviderFor(this.#agent),
            model: this.#usageModel ?? this.#sessionModelPreference ?? this.#agent,
            binding: turn.state.session.binding,
            turnId: turn.inputId,
            ...(this.#client.reconnectable && turn.state.runtimeSequence !== undefined ? { eventId: `acp-usage:${createHash("sha256")
              .update(JSON.stringify([usageEvent.eventId, turn.state.session.binding, turn.inputId,
                usageProviderFor(this.#agent), this.#usageModel ?? this.#sessionModelPreference ?? this.#agent]))
              .digest("hex")}` } : {}),
            raw: { ...breakdown, ...usage, costUsd: costUsd ?? null, costProvenance },
          });
        }
      }
      return;
    }
    if (event.type === "tool_call" && turn.state.capability.supports.toolEvents) {
      const toolCallId = optionalText(event.toolCallId);
      if (!toolCallId) return;
      const status = optionalText(event.status) ?? "";
      const terminal = ["completed", "failed", "error"].includes(status);
      if (!terminal && turn.toolsCompleted.delete(toolCallId)) {
        // Some ACP adapters reuse a provider tool-call ID after the prior
        // lifecycle reached a terminal status. Start a new observed lifecycle
        // instead of permanently suppressing the later call. Duplicate status
        // updates inside one active lifecycle remain collapsed below.
        turn.toolsStarted.delete(toolCallId);
      }
      if (!terminal && !turn.toolsStarted.has(toolCallId)) {
        turn.toolsStarted.add(toolCallId);
        this.#emit(turn.state, turn.receipt, {
          type: "ToolStarted",
          inputId: turn.inputId,
          toolCallId,
          toolName:
            optionalText(event.title) ?? optionalText(event.kind) ?? "acp-tool",
          toolCategory: toolCategory(event.kind),
          // ADR-346: the runtime host marks an MCP call to a server Orchestra did not give the session.
          ...(event.toolSource === "orchestra" || event.toolSource === "agent" ? { toolSource: event.toolSource } : {}),
        });
      } else if (terminal && !turn.toolsCompleted.has(toolCallId)) {
        turn.toolsCompleted.add(toolCallId);
        // Why a failed call failed, as the runtime host read it: codes and an argument's name, never output.
        const failure = status === "completed" ? undefined : parseAgentToolFailure(event.failure);
        this.#emit(turn.state, turn.receipt, {
          type: "ToolCompleted",
          inputId: turn.inputId,
          toolCallId,
          outcome: status === "completed" ? "succeeded" : "failed",
          artifactRefs: [],
          ...(failure === undefined ? {} : { failure }),
        });
      }
    }
  }

  /** Capture and validate workspace evidence before reporting completion; a model turn result alone is insufficient. */
  async #completeTurn(turn: TurnBinding): Promise<void> {
    const state = turn.state;
    if (state.terminal || state.cancellation !== undefined || state.turns.length > 0 || state.completedTurn !== turn || turn.collectingEvidence) return;
    turn.collectingEvidence = true;
    try {
      const result = await this.#evidenceCollector.collect({
        sessionId: state.session.sessionId,
        inputId: turn.inputId,
        binding: structuredClone(state.session.binding),
        receipt: structuredClone(turn.receipt),
        manifest: structuredClone(state.request.manifest),
        runtimeArtifacts: [],
      });
      validateAgentTaskResultEvidence(state.request.manifest, result);
      if (state.terminal || state.cancellation !== undefined || state.turns.length > 0 || state.completedTurn !== turn) return;
      this.#emit(state, turn.receipt, {
        type: "TaskCompleted",
        inputId: turn.inputId,
        summaryCode: turn.outputLimited === true ? "acp-turn-output-limit" : "acp-turn-completed",
        result,
      });
      this.#finish(state, "completed");
    } catch (error) {
      if (state.terminal || state.cancellation !== undefined || state.turns.length > 0 || state.completedTurn !== turn) return;
      this.#failTurn(
        turn,
        error instanceof AgentTaskEvidenceInvariantError
          ? "RESULT_EVIDENCE_INVALID"
          : "RESULT_EVIDENCE_CAPTURE_FAILED",
        !(error instanceof AgentTaskEvidenceInvariantError),
        error instanceof AgentTaskEvidenceInvariantError
          ? "acp-result-evidence-invalid"
          : "acp-result-evidence-capture-failed",
      );
    } finally {
      turn.collectingEvidence = false;
    }
  }

  /** Record only numeric observations, never provider content. Oversize uploads can be stopped mid-stream. */
  async #recordRequestSize(turn: TurnBinding, event: Record<string, unknown>): Promise<void> {
    const limitBytes = readTokenCount(event.limitBytes), observedBytes = readTokenCount(event.observedBytes);
    const outboundBytes = readTokenCount(event.sentBytes), removedImages = readTokenCount(event.removedImages);
    if (limitBytes === null || observedBytes === null || outboundBytes === null || removedImages === null) return;
    const { projectId, taskId, attemptId } = turn.state.session.binding;
    try {
      await this.#diagnostics?.record({
        severity: outboundBytes ? "info" : "warning", subsystem: "provider", stage: "requestSize",
        code: outboundBytes ? "PROVIDER_MEDIA_COMPACTED" : "PROVIDER_REQUEST_TOO_LARGE",
        outcome: outboundBytes ? "succeeded" : "refused", projectId, workItemId: taskId, attemptId,
        correlationId: turn.receipt.correlationId, counters: { limitBytes, observedBytes, outboundBytes, removedImages },
      });
    } catch { /* A trace failure cannot interrupt the turn or hide a refusal. */ }
  }

  /** Explain execution limits without blaming the model; retain other provider prose as visible output. */
  #reportRuntimeError(turn: TurnBinding, message: unknown, code: string): void {
    let text: string;
    if (code === "PROVIDER_REQUEST_TOO_LARGE") {
      text = "The model request was too large to send. Your saved work is preserved.";
    } else if (code === "TURN_LIMIT_EXCEEDED") {
      const counts = turn.providerBudgetExhausted;
      text = counts === undefined
        ? "This execution reached a request or step limit. If it was making useful progress, explicitly retry this Task or start a new Agent turn. If the model request cap caused the stop, raise or switch it off in Settings → Limits → Model requests per execution and save first. Large Tasks may legitimately need more requests. Saving alone does not restart work."
        : `This execution reached your model request limit (${counts.requests} requests; limit ${counts.maximumRequests}). It applies when the model provider doesn't report token use, or when the token budget is off. Large Tasks may legitimately need more requests. If it was making useful progress, raise or switch off Settings → Limits → Model requests per execution and save, then explicitly retry this Task or start a new Agent turn. Saving alone does not restart work.`;
    } else {
      if (typeof message !== "string" || !message.trim() || message.length > 4_000) return;
      text = `Runtime error: ${message}`.slice(0, 4000);
    }
    this.#emit(turn.state, turn.receipt, {
      type: "PublicCommentaryDelta", inputId: turn.inputId,
      messageId: `runtime-error:${turn.inputId}`,
      text, provisional: true,
    });
  }

  /** Emit one terminal failure only while this turn still owns the session. */
  #failTurn(
    turn: TurnBinding,
    code: string,
    retryable: boolean,
    summaryCode: string,
  ): void {
    if (turn.state.terminal) return;
    this.#emit(turn.state, turn.receipt, {
      type: "TaskFailed",
      inputId: turn.inputId,
      code,
      retryable: code !== "AUTHENTICATION_REQUIRED" && retryable,
      summaryCode,
    });
    this.#finish(turn.state, code === "CANCELLED" ? "cancelled" : "failed");
  }

  /** The live stream and the host's retained terminal must agree, even for an older host's generic envelope. */
  #failHost(failure: NonNullable<AcpRuntimeHostClientPort["terminalFailure"]>): void {
    if (failure.code === "AUTHENTICATION_REQUIRED" || failure.reasonCode === "AUTHENTICATION_REQUIRED") {
      this.#failAll("AUTHENTICATION_REQUIRED", false, runtimeTaskFailureSummary("AUTHENTICATION_REQUIRED"));
      return;
    }
    this.#failAll(runtimeFailureReason(failure.reasonCode) ?? failure.code, failure.retryable,
      "acp-runtime-host-failed", runtimeFailureCounters(failure.counters));
  }

  /** Fail unfinished sessions on a shared host failure while retaining each session's current receipt. */
  #failAll(code: string, retryable: boolean, summaryCode: string,
    counters?: Extract<AgentEvent, { type: "TaskFailed" }>["counters"]): void {
    for (const state of this.#sessions.values()) {
      if (state.terminal) continue;
      this.#emit(state, state.activeReceipt, {
        type: "TaskFailed",
        inputId: state.activeInputId,
        code,
        retryable,
        summaryCode,
        ...(counters === undefined ? {} : { counters }),
      });
      this.#finish(state, "failed");
    }
  }

  /** Remove the active turn binding, mark local lifecycle terminal and drain the event queue. */
  #finish(
    state: SessionState,
    lifecycle: "completed" | "failed" | "cancelled",
  ): void {
    for (const turn of [...state.turns]) this.#removeTurn(turn);
    state.terminal = true;
    delete state.request.promptAttachments;
    delete state.completedTurn;
    state.session = { ...state.session, lifecycle };
    state.events.end();
  }

  /** Attach current authority and sequence metadata; reconnectable event IDs remain stable across replay. */
  #emit(
    state: SessionState,
    receipt: AgentReceiptBinding,
    payload: AgentEventPayload,
  ): AgentEvent {
    const event = {
      schemaVersion: AGENT_BACKEND_PROTOCOL_VERSION,
      eventId: this.#client.reconnectable
        ? `acp-event:${createHash("sha256").update(JSON.stringify([state.session.sessionId,
            receipt.causationId, state.runtimeSequence ?? "start", payload.type])).digest("hex")}`
        : this.#ids.nextId(),
      backendId: ACP_RUNTIME_BACKEND_ID,
      sessionId: state.session.sessionId,
      sequence: state.nextSequence++,
      ...(state.runtimeSequence === undefined ? {} : { runtimeSequence: state.runtimeSequence }),
      observedAt: state.runtimeObservedAt ?? this.#clock.now(),
      ...(state.replayed ? { replayed: true } : {}),
      binding: structuredClone(state.session.binding),
      receipt: structuredClone(receipt),
      ...payload,
    } as AgentEvent;
    validateAgentEvent(event);
    state.events.push(event);
    return event;
  }

  /** Validate the session coordinate and reject an unknown session with the invoking operation attached. */
  #state(
    sessionId: string,
    operation: "send" | "events" | "cancel" | "resume" | "close",
  ): SessionState {
    if (!isText(sessionId)) {
      throw new AgentBackendInvariantError("sessionId must not be empty");
    }
    const state = this.#sessions.get(sessionId);
    if (!state) throw this.#error(operation, "SESSION_NOT_FOUND", false, sessionId);
    return state;
  }

  /** Require an unfinished, open session before admitting send or cancel. */
  #activeState(
    sessionId: string,
    operation: "send" | "cancel",
  ): SessionState {
    const state = this.#state(sessionId, operation);
    if (state.session.lifecycle === "closed" || state.terminal) {
      throw this.#error(operation, "SESSION_CLOSED", false, sessionId);
    }
    return state;
  }

  /** Preserve neutral failures and translate host transport/protocol errors with the current session coordinates. */
  #operationError(
    operation: "start" | "send" | "cancel" | "resume" | "close",
    error: unknown,
    state: SessionState,
  ): AgentBackendError {
    if (error instanceof AgentBackendError) return error;
    if (error instanceof AcpRuntimeHostClientError) {
      if (error.reasonCode === "ACP_RUNTIME_REQUEST_FRAME_TOO_LARGE") {
        return new AgentBackendError({ operation, code: "PROTOCOL_FAILURE", retryable: false,
          sessionId: state.session.sessionId, correlationId: state.activeReceipt.correlationId,
          detailCode: "REQUEST_FRAME_TOO_LARGE", ...(error.counters === undefined ? {} : { counters: error.counters }) });
      }
      return this.#error(
        operation,
        error.code === "AUTHENTICATION_REQUIRED"
          ? "AUTHENTICATION_REQUIRED"
          : error.code === "PROTOCOL_FAILURE"
            ? "PROTOCOL_FAILURE"
            : "TRANSPORT_FAILURE",
        error.retryable,
        state.session.sessionId,
        state.activeReceipt.correlationId,
      );
    }
    return this.#error(
      operation,
      "TRANSPORT_FAILURE",
      true,
      state.session.sessionId,
      state.activeReceipt.correlationId,
    );
  }

  /** Construct a content-free neutral failure with optional session and correlation identity. */
  #error(
    operation: "start" | "send" | "events" | "cancel" | "resume" | "close",
    code:
      | "BACKEND_UNAVAILABLE"
      | "AUTHENTICATION_REQUIRED"
      | "CAPABILITY_UNSUPPORTED"
      | "INVALID_REQUEST"
      | "SESSION_NOT_FOUND"
      | "SESSION_CLOSED"
      | "RESUME_UNSUPPORTED"
      | "CANCEL_UNSUPPORTED"
      | "TRANSPORT_FAILURE"
      | "PROTOCOL_FAILURE",
    retryable: boolean,
    sessionId?: string,
    correlationId?: string,
  ): AgentBackendError {
    return new AgentBackendError({
      code,
      operation,
      retryable,
      ...(sessionId ? { sessionId } : {}),
      ...(correlationId ? { correlationId } : {}),
    });
  }
}

/** Preserve exact retry/conflict identity without retaining prompt or steering text. */
function requestFingerprint(value: AgentTaskRequest | AgentInput): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

/** Keep one consumer per neutral session and clone events across producer/consumer boundaries. */
class AgentEventQueue {
  readonly #pending: AgentEvent[] = [];
  readonly #waiters: (() => void)[] = [];
  #ended = false;
  #claimed = false;

  /** Queue an immutable observation unless the session stream has already ended. */
  push(event: AgentEvent): void {
    if (this.#ended) return;
    this.#pending.push(structuredClone(event));
    this.#wake();
  }

  /** Mark the stream finished and wake a waiting reader to drain remaining events. */
  end(): void {
    this.#ended = true;
    this.#wake();
  }

  /** Reject competing consumers; deliver queued events before reporting the stream finished. */
  async *read(sessionId: string): AsyncIterable<AgentEvent> {
    if (this.#claimed) {
      throw new AgentBackendError({
        code: "SESSION_BUSY",
        operation: "events",
        retryable: false,
        sessionId,
      });
    }
    this.#claimed = true;
    for (;;) {
      const event = this.#pending.shift();
      if (event) yield structuredClone(event);
      else if (this.#ended) return;
      else await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  /** Release all pending waits after an event arrives or the stream ends. */
  #wake(): void {
    for (const resolve of this.#waiters.splice(0)) resolve();
  }
}

/** Join the authoritative attempt manifest and authored instruction for the initial native prompt. */
function taskMessage(request: AgentTaskRequest): string {
  return [
    "Orchestra Task manifest (authoritative for this attempt):",
    JSON.stringify(request.manifest),
    "Task instruction:",
    request.instruction,
  ].join("\n");
}

/** Derive an opaque native conversation key from the selected adapter and Task binding. */
function acpHostSessionKey(
  agent: AcpRuntimeHostAgent,
  binding: AgentTaskBinding,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify({ agent, binding }), "utf8")
    .digest("hex")
    .slice(0, 32);
  return `agent:${agent}:acp:${digest}`;
}

/** Separate neutral execution sessions by both conversation key and start idempotency key. */
function acpSessionId(hostKey: string, idempotencyKey: string): string {
  return `acp-session:${createHash("sha256")
    .update(`${hostKey}\u0000${idempotencyKey}`, "utf8")
    .digest("hex")}`;
}

/** Correlate host observations by the pair of native conversation and turn request IDs. */
function turnKey(hostKey: string, requestId: string): string {
  return `${hostKey}\u0000${requestId}`;
}

/** Map adapter tool categories into the closed neutral vocabulary, retaining unknown kinds as other. */
function toolCategory(
  value: unknown,
): "read" | "edit" | "execute" | "search" | "fetch" | "other" {
  return ["read", "edit", "execute", "search", "fetch"].includes(
    String(value),
  )
    ? (value as "read" | "edit" | "execute" | "search" | "fetch")
    : "other";
}

/** Admit nonnegative safe token counts; represent unavailable or malformed usage as null. */
function readTokenCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : null;
}

/** Admit a decimal USD string, preserving absence. */
function readCost(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === "string" && /^-?[0-9]+(\.[0-9]+)?$/u.test(value) ? value : undefined;
}

/** Admit the closed cost-provenance vocabulary, preserving absence. */
function readCostProvenance(value: unknown): "providerReported" | "estimated" | "unknown" | "localZero" | undefined {
  return value === "providerReported" || value === "estimated" || value === "unknown" || value === "localZero"
    ? value
    : undefined;
}

/** Omit empty adapter text instead of inventing an identity or display value. */
function optionalText(value: unknown): string | undefined {
  return isText(value) ? value : undefined;
}

/** Check for a nonempty string before accepting adapter identities or visible deltas. */
function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Reject null and arrays before examining an adapter payload. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Startup observations are optional. Older hosts and invalid measurements cannot alter session admission. */
function sessionPreparationCounters(value: unknown): Readonly<Record<string, number>> | undefined {
  if (!isRecord(value)) return undefined;
  const fields = ["sessionLookupMs", "sessionEnsureMs", "mcpSupportCheckMs", "sessionPreferencesMs", "steeringCheckMs"];
  if (Object.hasOwn(value, "catalogRetryMs")) fields.push("catalogRetryMs");
  if (Object.keys(value).length !== fields.length) return undefined;
  const counters: Record<string, number> = {};
  for (const field of fields) {
    const count = value[field];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return undefined;
    counters[field] = count;
  }
  return counters;
}

/** Retain recognized runtime terminal causes and map other adapter codes to transport failure. */
function runtimeTaskFailureCode(value: unknown): string {
  return typeof value === "string" &&
    [
      "AUTHENTICATION_REQUIRED",
      "TURN_TIMEOUT",
      "SHELL_TOOL_TIMEOUT",
      "MODEL_IDLE_TIMEOUT",
      "COMPACTION_TIMEOUT",
      "COMPACTION_FAILED",
      "TURN_LIMIT_EXCEEDED",
      "REPETITIVE_TOOL_LOOP",
      "CANCELLED",
      "PERMISSION_DENIED",
      "ACP_RUNTIME_FAILURE",
      // ADR-260: model and provider conditions are never a lost transport.
      "CONFIGURATION_INVALID",
      "MODEL_UNSUPPORTED",
      "PROVIDER_HISTORY_INVALID",
      "PROVIDER_REQUEST_TOO_LARGE",
      "CONTEXT_WINDOW_EXCEEDED",
      "PROVIDER_RATE_LIMITED",
      "PROVIDER_QUOTA_EXHAUSTED",
      "PROVIDER_REFUSED",
    ].includes(value)
    ? value
    : "TRANSPORT_FAILURE";
}

/** Admit reviewed host framing/pipe and terminal watchdog causes without retaining arbitrary error text. */
function runtimeFailureReason(value: unknown): string | undefined {
  return typeof value === "string" && [
    "ACP_RUNTIME_EVENT_FRAME_TOO_LARGE", "ACP_RUNTIME_FRAME_JSON_INVALID",
    "ACP_RUNTIME_FRAME_ENVELOPE_INVALID", "ACP_RUNTIME_RESPONSE_ID_INVALID",
    "ACP_RUNTIME_FRAME_SHAPE_INVALID", "ACP_RUNTIME_PIPE_FAILED",
    "ACP_RUNTIME_HOST_EXITED", "ACP_RUNTIME_HOST_FAILED", "ACP_RUNTIME_HOST_CLOSED",
    "SHELL_TOOL_TIMEOUT", "MODEL_IDLE_TIMEOUT", "COMPACTION_TIMEOUT", "COMPACTION_FAILED",
  ].includes(value) ? value : undefined;
}

/** Retain valid frame-size counters only; arbitrary adapter counters do not cross the neutral event boundary. */
function runtimeFailureCounters(value: Readonly<Record<string, number>> | undefined):
  Extract<AgentEvent, { type: "TaskFailed" }>["counters"] {
  if (value === undefined) return undefined;
  const { eventFrameBytes, eventFrameByteLimit } = value;
  return typeof eventFrameBytes === "number" && Number.isSafeInteger(eventFrameBytes) && eventFrameBytes >= 0 &&
    typeof eventFrameByteLimit === "number" && Number.isSafeInteger(eventFrameByteLimit) && eventFrameByteLimit > 0
    ? { eventFrameBytes, eventFrameByteLimit } : undefined;
}

/** Choose a stable presentation summary from the normalized failure code. */
function runtimeTaskFailureSummary(code: string): string {
  return code === "AUTHENTICATION_REQUIRED"
    ? "acp-authentication-required"
    : code === "SHELL_TOOL_TIMEOUT"
      ? "acp-shell-tool-timeout"
    : code === "TURN_TIMEOUT"
      ? "acp-turn-timeout"
      : code === "TURN_LIMIT_EXCEEDED"
        ? "acp-turn-limit-exceeded"
      : code === "REPETITIVE_TOOL_LOOP"
        ? "acp-repetitive-tool-loop"
      : code === "CANCELLED"
        ? "cancelled-by-runtime"
        : code === "PERMISSION_DENIED"
          ? "acp-permission-denied"
          : code === "ACP_RUNTIME_FAILURE"
            ? "acp-runtime-failed"
            : PROVIDER_CONDITION_SUMMARIES[code] ?? "acp-transport-failed";
}

/** ADR-260: stable summaries for configuration and provider conditions. */
const PROVIDER_CONDITION_SUMMARIES: Readonly<Record<string, string>> = {
  MODEL_IDLE_TIMEOUT: "acp-model-idle-timeout",
  COMPACTION_TIMEOUT: "acp-compaction-timeout",
  COMPACTION_FAILED: "acp-compaction-failed",
  CONFIGURATION_INVALID: "acp-configuration-invalid",
  MODEL_UNSUPPORTED: "acp-model-unsupported",
  PROVIDER_HISTORY_INVALID: "acp-provider-history-invalid",
  PROVIDER_REQUEST_TOO_LARGE: "acp-provider-request-too-large",
  CONTEXT_WINDOW_EXCEEDED: "acp-context-window-exceeded",
  PROVIDER_RATE_LIMITED: "acp-provider-rate-limited",
  PROVIDER_QUOTA_EXHAUSTED: "acp-provider-quota-exhausted",
  PROVIDER_REFUSED: "acp-provider-refused",
};

/** ADR-256: label usage with the adapter or OpenCode route that produced it. */
function usageProviderFor(agent: AcpRuntimeHostAgent): UsageProvider {
  return (USAGE_PROVIDERS as readonly string[]).includes(agent) ? agent as UsageProvider : "custom";
}
