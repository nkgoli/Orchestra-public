/** Scripted AgentBackend sessions record calls and emit deterministic events without a provider process. */

import { snapshot } from "./script.mjs";

const PROTOCOL_VERSION = "orchestra.agent-backend.v1";

/** Typed backend failure fixture with optional session and correlation coordinates. */
export class FakeAgentBackendError extends Error {
  name = "AgentBackendError";

  /** Preserve the supplied operation and retryability so recovery tests see the backend error contract. */
  constructor({ code, operation, retryable, sessionId, correlationId }) {
    super(`Agent backend ${operation} failed: ${code}`);
    this.code = code;
    this.operation = operation;
    this.retryable = retryable;
    if (sessionId !== undefined) this.sessionId = sessionId;
    if (correlationId !== undefined) this.correlationId = correlationId;
  }
}

/** Deterministic, provider-free AgentBackend test double (FR-RUNTIME-001/003). */
export class FakeAgentBackend {
  healthCalls = 0;
  capabilitiesCalls = 0;
  startCalls = [];
  sendCalls = [];
  eventsCalls = [];
  cancelCalls = [];
  resumeCalls = [];
  closeCalls = [];

  #health;
  #capabilities;
  #sessions = new Map();
  #sendEventBatches = [];
  #startEventBatches = [];
  #failures = new Map();
  #nextSession = 1;
  #nextEvent = 1;
  #now;

  /** Snapshot injected health/capabilities and retain a caller-controlled event clock. */
  constructor({
    backendId = "fake-agent-backend",
    checkedAt = "2026-08-18T00:00:00.000Z",
    health,
    capabilities,
    now = () => "2026-08-18T00:00:00.000Z",
  } = {}) {
    this.#now = now;
    this.#health = snapshot(
      health ?? { backendId, status: "ready", checkedAt },
    );
    this.#capabilities = snapshot(
      capabilities ?? [defaultCapability(backendId)],
    );
  }

  /** Expose detached session summaries without exposing mutable internal event queues. */
  get sessions() {
    return snapshot([...this.#sessions.values()].map(({ session }) => session));
  }

  /** Queue detached event batches, consumed one batch per successful start. */
  enqueueStartEvents(...batches) {
    this.#startEventBatches.push(...snapshot(batches));
  }

  /** Queue detached event batches, consumed one batch per accepted send. */
  enqueueSendEvents(...batches) {
    this.#sendEventBatches.push(...snapshot(batches));
  }

  /** Append failures to an operation-specific FIFO without copying Error instances. */
  enqueueFailure(operation, ...failures) {
    const queued = this.#failures.get(operation) ?? [];
    queued.push(...failures);
    this.#failures.set(operation, queued);
  }

  /** Count the probe, apply an injected failure, and return detached configured health. */
  async health() {
    this.healthCalls += 1;
    this.#throwQueued("health");
    return snapshot(this.#health);
  }

  /** Count discovery, apply an injected failure, and return detached capability fixtures. */
  async capabilities() {
    this.capabilitiesCalls += 1;
    this.#throwQueued("capabilities");
    return snapshot(this.#capabilities);
  }

  /** Record the request, enforce configured availability, and create a deterministic session with its scripted initial events. */
  async start(request) {
    this.startCalls.push(snapshot(request));
    this.#throwQueued(
      "start",
      undefined,
      request.receipt.correlationId,
    );
    if (this.#health.status === "unavailable") {
      throw backendError("BACKEND_UNAVAILABLE", "start", true, {
        correlationId: request.receipt.correlationId,
      });
    }
    const capability = this.#capabilities.find(
      ({ capabilityId }) => capabilityId === request.capabilityId,
    );
    if (capability === undefined || capability.readiness === "unavailable") {
      throw backendError("CAPABILITY_UNSUPPORTED", "start", false, {
        correlationId: request.receipt.correlationId,
      });
    }
    const session = {
      sessionId: `fake-session-${this.#nextSession++}`,
      backendId: this.#health.backendId,
      capabilityId: request.capabilityId,
      binding: snapshot(request.binding),
      initialReceipt: snapshot(request.receipt),
      lifecycle: "active",
    };
    const state = {
      session,
      capability,
      nextSequence: 1,
      pendingEvents: [],
      lastReceipt: snapshot(request.receipt),
    };
    this.#sessions.set(session.sessionId, state);
    this.#emit(state, request.receipt, {
      type: "SessionStarted",
      capabilityId: request.capabilityId,
    });
    this.#emitBatch(
      state,
      request.receipt,
      this.#startEventBatches.shift() ?? [],
    );
    return snapshot(session);
  }

  /** Record input for an active send-capable session and emit its next scripted batch under the new receipt. */
  async send(sessionId, input) {
    this.sendCalls.push(snapshot({ sessionId, input }));
    this.#throwQueued("send", sessionId, input.receipt?.correlationId);
    const state = this.#activeSession(sessionId, "send");
    if (!state.capability.supports.send) {
      throw backendError("CAPABILITY_UNSUPPORTED", "send", false, {
        sessionId,
        correlationId: input.receipt.correlationId,
      });
    }
    state.lastReceipt = snapshot(input.receipt);
    this.#emitBatch(
      state,
      input.receipt,
      this.#sendEventBatches.shift() ?? [],
      input.inputId,
    );
  }

  /** Drain the events pending when iteration begins; this fake does not wait for later events. */
  async *events(sessionId) {
    this.eventsCalls.push(sessionId);
    this.#throwQueued("events", sessionId);
    const state = this.#session(sessionId, "events");
    const pending = state.pendingEvents.splice(0);
    for (const event of pending) yield snapshot(event);
  }

  /** Emit a cancellation failure and mark an active cancellable session cancelled. */
  async cancel(sessionId) {
    this.cancelCalls.push(sessionId);
    this.#throwQueued("cancel", sessionId);
    const state = this.#activeSession(sessionId, "cancel");
    if (!state.capability.supports.cancel) {
      throw backendError("CANCEL_UNSUPPORTED", "cancel", false, { sessionId });
    }
    this.#emit(state, state.lastReceipt, {
      type: "TaskFailed",
      code: "CANCELLED",
      retryable: false,
      summaryCode: "cancelled-by-orchestra",
    });
    state.session = { ...state.session, lifecycle: "cancelled" };
  }

  /** Return an active resumable session; this fake does not reopen terminal sessions. */
  async resume(sessionId) {
    this.resumeCalls.push(sessionId);
    this.#throwQueued("resume", sessionId);
    const state = this.#activeSession(sessionId, "resume");
    if (!state.capability.supports.resume) {
      throw backendError("RESUME_UNSUPPORTED", "resume", false, { sessionId });
    }
    return snapshot(state.session);
  }

  /** Mark an existing session closed after recording the call and any scripted failure. */
  async close(sessionId) {
    this.closeCalls.push(sessionId);
    this.#throwQueued("close", sessionId);
    const state = this.#session(sessionId, "close");
    state.session = { ...state.session, lifecycle: "closed" };
  }

  /** Resolve a stored session or raise a nonretryable missing-session failure. */
  #session(sessionId, operation) {
    const state = this.#sessions.get(sessionId);
    if (state === undefined) {
      throw backendError("SESSION_NOT_FOUND", operation, false, { sessionId });
    }
    return state;
  }

  /** Reject operations against any non-active session lifecycle. */
  #activeSession(sessionId, operation) {
    const state = this.#session(sessionId, operation);
    if (state.session.lifecycle !== "active") {
      throw backendError("SESSION_CLOSED", operation, false, { sessionId });
    }
    return state;
  }

  /** Attach the input ID when absent and update lifecycle from scripted terminal events. */
  #emitBatch(state, receipt, specs, inputId) {
    for (const spec of specs) {
      this.#emit(state, receipt, {
        ...(inputId === undefined || "inputId" in spec ? {} : { inputId }),
        ...spec,
      });
      if (spec.type === "TaskCompleted") {
        state.session = { ...state.session, lifecycle: "completed" };
      } else if (spec.type === "TaskFailed") {
        state.session = { ...state.session, lifecycle: "failed" };
      }
    }
  }

  /** Assign deterministic event coordinates and snapshot the receipt; explicit script fields may override envelope defaults. */
  #emit(state, receipt, spec) {
    state.pendingEvents.push({
      schemaVersion: PROTOCOL_VERSION,
      eventId: `fake-agent-event-${this.#nextEvent++}`,
      backendId: state.session.backendId,
      sessionId: state.session.sessionId,
      sequence: state.nextSequence++,
      observedAt: this.#now(),
      binding: snapshot(state.session.binding),
      receipt: snapshot(receipt),
      ...snapshot(spec),
    });
  }

  /** Consume one operation failure, preserving Error objects or constructing the typed backend error. */
  #throwQueued(operation, sessionId, correlationId) {
    const queued = this.#failures.get(operation);
    const failure = queued?.shift();
    if (failure === undefined) return;
    if (failure instanceof Error) throw failure;
    throw new FakeAgentBackendError({
      ...failure,
      operation,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(correlationId === undefined ? {} : { correlationId }),
    });
  }
}

/** Provide a fixed ready capability with all fake transport operations enabled. */
function defaultCapability(backendId) {
  return {
    capabilityId: "fake-native-coding-agent",
    backendId,
    runtime: {
      family: "nativeCodingAgent",
      runtimeId: "fake-runtime",
      version: "1.0.0",
    },
    modelId: "fake-model",
    observedAt: "2026-08-18T00:00:00.000Z",
    contextWindowTokens: 128_000,
    tools: ["workspace.read", "workspace.write"],
    permissions: [
      "workspaceRead",
      "workspaceWrite",
      "processExecute",
      "approvalRequest",
    ],
    approvalModes: ["onRequest"],
    workspace: { access: "readWrite", isolatedWorktree: true },
    supports: {
      send: true,
      cancel: true,
      resume: true,
      toolEvents: true,
      approvals: true,
      usage: true,
      artifacts: true,
    },
    readiness: "ready",
    quality: "certified",
  };
}

/** Build a typed failure with optional request coordinates. */
function backendError(code, operation, retryable, coordinates = {}) {
  return new FakeAgentBackendError({
    code,
    operation,
    retryable,
    ...coordinates,
  });
}
