/** In-memory custody for one supervised runtime: controller fencing, exact turn receipts and bounded event replay. Task authority and recovery decisions remain outside this state machine. */
import { createHash } from "node:crypto";
import { TurnTiming } from "./turn-timing.js";

const MAX_EVENTS_BYTES = 64 * 1024 * 1024;
const MAX_TURNS = 256;
const CONTROLLER_LEASE_MS = 15_000;
const FINISHED_REPLAY_GRACE_MS = 60_000;
export const RUNTIME_SERVICE_VERSION = "orchestra.acp-runtime-service.v1";

/** Attach a stable code that the runtime HTTP boundary can expose without serializing an error object. */
export function runtimeServiceError(code) {
  return Object.assign(new Error(code), { code });
}

/** Fingerprint structured binding/command data independently of object-key insertion order. */
export function runtimeServiceDigest(value) {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

/** Sort object keys recursively while preserving array order and primitive values. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

/** Transport custody only: no Task creation, assignment, retry or acceptance policy. */
export class RuntimeServiceState {
  #controller;
  #controllerPid;
  #retiredRequestDigest;
  #launchedAt;
  #epoch = 0;
  #events = [];
  #eventBytes = 0;
  #turns = new Map();
  #providerBudgetExhaustedTurns = new Set();
  #inputReceipts = new Map();
  #execution;
  #failure;
  #lastActivityAt;

  /** Copy the admitted execution binding and inject time, IDs and the replay-byte budget. */
  constructor({ binding, now, newId, maxEventBytes = MAX_EVENTS_BYTES, timingNow, launcherPid, retiredRequestDigest }) {
    this.#retiredRequestDigest = retiredRequestDigest;
    this.binding = structuredClone(binding);
    this.timingNow = timingNow;
    this.now = now;
    // The service can exit between spawning a detached host and taking its first lease.
    // Tracking the launcher confers no controller or bridge authority.
    if (Number.isSafeInteger(launcherPid) && launcherPid > 0) {
      this.#controllerPid = launcherPid;
      this.#launchedAt = now();
    }
    this.newId = newId;
    this.maxEventBytes = maxEventBytes;
  }

  /** Renew the same controller or rotate the lease and epoch when a different controller takes custody. */
  attach(controllerId, controllerPid) {
    if (typeof controllerId !== "string" || !/^[a-zA-Z0-9:-]{1,160}$/u.test(controllerId)) {
      throw runtimeServiceError("ACP_RUNTIME_CONTROLLER_INVALID");
    }
    if (this.#controller?.id !== controllerId) {
      this.#controller = { id: controllerId, lease: this.newId(), epoch: ++this.#epoch, renewedAt: this.now() };
    } else this.#controller.renewedAt = this.now();
    // Older controllers do not report their PID. Never infer their death from a timeout.
    this.#controllerPid = Number.isSafeInteger(controllerPid) && controllerPid > 0 ? controllerPid : undefined;
    return { ...this.#controller };
  }

  /** Reject stale or missing leases before a caller can mutate runtime custody. */
  requireController(lease) {
    if (!this.#controller || this.#controller.lease !== lease) {
      throw runtimeServiceError("ACP_RUNTIME_CONTROLLER_FENCED");
    }
    return this.#controller;
  }

  /** Refresh the active lease timestamp after verifying its fence. */
  renew(lease) { this.requireController(lease).renewedAt = this.now(); }

  /** Release only the addressed current controller, leaving retained execution and receipts intact. */
  detach(lease) { this.requireController(lease); this.#controller = undefined; this.#controllerPid = undefined; }

  /** Report whether the controller heartbeat is recent enough for bridge forwarding. */
  controllerAvailable(maxAgeMs = CONTROLLER_LEASE_MS) {
    return this.#controller !== undefined && this.now() - this.#controller.renewedAt <= maxAgeMs;
  }

  /** Admit one exact request for the runtime binding; reject changed retries and overlapping unfinished execution. */
  bindExecution(request) {
    if (!request?.binding || runtimeServiceDigest(request.binding) !== runtimeServiceDigest(this.binding)) {
      throw runtimeServiceError("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
    }
    this.#requireFreshRequest(request.requestId);
    if (this.#execution?.request.requestId === request.requestId) {
      if (runtimeServiceDigest(this.#execution.request) !== runtimeServiceDigest(request)) {
        throw runtimeServiceError("ACP_RUNTIME_EXECUTION_REQUEST_CHANGED");
      }
      return;
    }
    if (this.#execution && !this.#execution.finished) {
      throw runtimeServiceError("ACP_RUNTIME_EXECUTION_ALREADY_ACTIVE");
    }
    this.#execution = { request: structuredClone(request), finished: false };
    this.#inputReceipts.clear();
  }

  /** Retain queued input without replacing the receipt of the native prompt that is still running. */
  bindInput(input) {
    if (!this.#execution || !input?.receipt || typeof input.inputId !== "string" ||
        input.receipt.correlationId !== this.#execution.request.receipt.correlationId) {
      throw runtimeServiceError("ACP_RUNTIME_EXECUTION_INPUT_INVALID");
    }
    const fingerprint = runtimeServiceDigest(input);
    const prior = this.#inputReceipts.get(input.inputId);
    if (prior !== undefined) {
      if (prior !== fingerprint) {
        throw runtimeServiceError("ACP_RUNTIME_EXECUTION_INPUT_CHANGED");
      }
      return;
    }
    if (input.inputId === this.#execution.request.requestId) {
      throw runtimeServiceError("ACP_RUNTIME_EXECUTION_INPUT_INVALID");
    }
    const pending = this.#execution.pendingInputs ??= [];
    if (this.#inputReceipts.size >= MAX_TURNS) throw runtimeServiceError("ACP_RUNTIME_TURN_RECEIPT_LIMIT");
    this.#inputReceipts.set(input.inputId, fingerprint);
    pending.push(structuredClone(input));
    this.#execution.finished = false;
  }

  /** Once an idle host has retired, absence of its journal is not permission to repeat the last execution. */
  #requireFreshRequest(requestId) {
    if (this.#retiredRequestDigest && typeof requestId === "string" &&
        runtimeServiceDigest([this.binding, requestId]) === this.#retiredRequestDigest) {
      throw runtimeServiceError("ACP_RUNTIME_TURN_OUTCOME_UNCERTAIN");
    }
  }

  /** Carry only a binding-scoped fingerprint across native retirement, never messages or results. */
  retirementDigest() {
    return this.#execution?.finished ? runtimeServiceDigest([this.binding, this.#execution.request.requestId]) : this.#retiredRequestDigest;
  }

  /** Return retained work only for the exact binding/request, distinguishing absence from a conflicting active execution. */
  restoreExecution(binding, expectedRequestId) {
    this.#requireFreshRequest(expectedRequestId);
    if (expectedRequestId !== undefined && runtimeServiceDigest(binding) === runtimeServiceDigest(this.binding) &&
        (!this.#execution || this.#execution.finished && this.#execution.request.requestId !== expectedRequestId)) return undefined;
    if (runtimeServiceDigest(binding) !== runtimeServiceDigest(this.binding) || !this.#execution) {
      throw runtimeServiceError("ACP_RUNTIME_EXECUTION_NOT_FOUND");
    }
    if (this.#failure) throw runtimeServiceError(this.#failure);
    if (expectedRequestId !== undefined && this.#execution.request.requestId !== expectedRequestId) {
      throw runtimeServiceError("ACP_RUNTIME_EXECUTION_ALREADY_ACTIVE");
    }
    return structuredClone(this.#execution);
  }

  /** Reserve a bounded turn receipt; an identical replay is a no-op and changed parameters are rejected. */
  admitTurn(params, { nativeOnly = false } = {}) {
    const key = `${params.sessionKey}\0${params.requestId}`;
    const fingerprint = runtimeServiceDigest(params);
    const prior = this.#turns.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw runtimeServiceError("ACP_RUNTIME_TURN_CHANGED");
      if (!nativeOnly && prior.delivery === "promptRequired") {
        if (this.#execution && prior.undeliveredInput) (this.#execution.pendingInputs ??= []).push(prior.undeliveredInput);
        prior.status = this.activeTurnKey(params.sessionKey) === undefined ? "starting" : "queued";
        prior.accepted = false;
        prior.delivery = undefined;
        return true;
      }
      return false;
    }
    if (this.#turns.size >= MAX_TURNS) throw runtimeServiceError("ACP_RUNTIME_TURN_RECEIPT_LIMIT");
    const queued = this.activeTurnKey(params.sessionKey) !== undefined;
    this.#turns.set(key, { fingerprint, sessionKey: params.sessionKey, requestId: params.requestId,
      mediaProject: params.mediaProject === true,
      status: nativeOnly ? "steering" : queued ? "queued" : "starting", accepted: false });
    return true;
  }

  /** Observe deadlines only for an admitted unfinished turn; late adapter events do not revive it. */
  isActiveTurn({ sessionKey, requestId }) {
    const turn = this.#turns.get(sessionKey + "\0" + requestId);
    return turn !== undefined && ["starting", "accepted", "running"].includes(turn.status);
  }

  /** Mark the dispatch receipt accepted without undoing a terminal observation that arrived first. */
  acceptTurn(params, result = {}) {
    const turn = this.#turns.get(`${params.sessionKey}\0${params.requestId}`);
    if (!turn) throw runtimeServiceError("ACP_RUNTIME_TURN_NOT_FOUND");
    turn.accepted = true;
    if (result.delivery === "steered") { this.deliverSteeredInput(params, result.activeRequestId); return; }
    turn.delivery = result.delivery;
    if (!["finished", "running"].includes(turn.status)) turn.status = result.queued === true ? "queued" : "accepted";
  }

  /** A native-only refusal is proof that this input was not consumed. Its exact
   * receipt permits one ordinary dispatch, without resetting execution counts. */
  acceptSteering(params, result) {
    const turn = this.#turns.get(`${params.sessionKey}\0${params.requestId}`);
    if (!turn) throw runtimeServiceError("ACP_RUNTIME_TURN_NOT_FOUND");
    if (result?.status === "injected") this.deliverSteeredInput(params, result.activeRequestId);
    else if (result?.status === "promptRequired") {
      turn.accepted = true;
      turn.status = "finished";
      turn.delivery = "promptRequired";
      if (this.#execution) {
        const pending = this.#execution.pendingInputs ?? [];
        const index = pending.findIndex(input => input.inputId === params.requestId);
        if (index >= 0) turn.undeliveredInput = pending.splice(index, 1)[0];
        const activeInputId = this.#execution.input?.inputId ?? this.#execution.request.requestId;
        const active = [...this.#turns.values()].some(candidate => candidate.requestId === activeInputId && candidate.status !== "finished");
        if (!active && pending.length === 0) this.#execution.finished = true;
      }
    } else throw runtimeServiceError("ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
  }

  /** Injected input joins the original owner; it cannot become a provider,
   * output or deadline owner. Retain it for reconnect deduplication only. */
  deliverSteeredInput(params, activeRequestId) {
    const turn = this.#turns.get(`${params.sessionKey}\0${params.requestId}`);
    const active = this.#turns.get(`${params.sessionKey}\0${activeRequestId}`);
    if (!turn || !active || activeRequestId === params.requestId ||
        !["starting", "accepted", "running", "finished"].includes(active.status) ||
        this.#execution && activeRequestId !== (this.#execution.input?.inputId ?? this.#execution.request.requestId)) {
      throw runtimeServiceError("ACP_RUNTIME_STEERING_BINDING_INVALID");
    }
    turn.accepted = true;
    turn.delivery = "steered";
    turn.activeRequestId = activeRequestId;
    turn.status = active.status === "finished" ? "finished" : "steered";
    if (this.#execution) {
      const pending = this.#execution.pendingInputs ?? [];
      const index = pending.findIndex(input => input.inputId === params.requestId);
      if (index >= 0) (this.#execution.deliveredInputs ??= []).push(pending.splice(index, 1)[0]);
    }
  }

  /** Roll back an unaccepted reservation only after the child host definitively refused dispatch. */
  rejectTurn(params, code) {
    const turn = this.#turns.get(`${params.sessionKey}\0${params.requestId}`);
    if (!turn || turn.accepted) throw runtimeServiceError("ACP_RUNTIME_TURN_OUTCOME_UNCERTAIN");
    turn.status = "finished";
    turn.rejectionCode = code;
    if (this.#execution) {
      this.#execution.pendingInputs = (this.#execution.pendingInputs ?? [])
        .filter(input => input.inputId !== params.requestId);
      const activeInputId = this.#execution.input?.inputId ?? this.#execution.request.requestId;
      const active = [...this.#turns.values()].some(candidate =>
        candidate.requestId === activeInputId && candidate.status !== "finished");
      if (!active && this.#execution.pendingInputs.length === 0) this.#execution.finished = true;
    }
  }

  /** Promote only the input whose native prompt actually started, never an accepted queued tail. */
  startTurn(params) {
    const turn = this.#turns.get(`${params.sessionKey}\0${params.requestId}`);
    if (!turn || turn.status === "finished") return;
    const active = this.activeTurnKey(params.sessionKey);
    if (active !== undefined && active !== `${params.sessionKey}\0${params.requestId}`) {
      throw runtimeServiceError("ACP_RUNTIME_CONCURRENT_TURN");
    }
    if (turn.cancelRequested) throw runtimeServiceError("ACP_RUNTIME_TURN_CANCELLED");
    if (this.timingNow) turn.timing ??= new TurnTiming(this.timingNow);
    turn.status = "running";
    turn.accepted = true;
    if (this.#execution) {
      const pending = this.#execution.pendingInputs ?? [];
      const index = pending.findIndex(input => input.inputId === params.requestId);
      if (index >= 0) {
        this.#execution.input = pending.splice(index, 1)[0];
        this.#execution.finished = false;
      }
    }
  }

  /** Fence queued starts while native cancellation settles; the host owns the actual join. */
  beginCancellation(sessionKey) {
    for (const turn of this.#turns.values()) {
      if (turn.sessionKey === sessionKey && turn.status !== "finished") turn.cancelRequested = true;
    }
  }

  /** Discard unstarted tails only after the host has returned a settled cancellation receipt. */
  settleCancellation(sessionKey) {
    const cancelledIds = new Set();
    for (const turn of this.#turns.values()) {
      if (turn.sessionKey === sessionKey && turn.cancelRequested) {
        turn.status = "finished";
        delete turn.timing;
        cancelledIds.add(turn.requestId);
      }
    }
    if (this.#execution) {
      this.#execution.pendingInputs = (this.#execution.pendingInputs ?? [])
        .filter(input => !cancelledIds.has(input.inputId));
      const activeInputId = this.#execution.input?.inputId ?? this.#execution.request.requestId;
      if (cancelledIds.has(activeInputId)) this.#execution.finished = true;
    }
  }

  /** Reconnect to a known accepted turn; a dispatch with no accepted outcome cannot be safely replayed. */
  attachTurn(params) {
    const turn = this.#turns.get(`${params.sessionKey}\0${params.requestId}`);
    if (turn?.rejectionCode !== undefined) throw runtimeServiceError(turn.rejectionCode);
    if (!turn || !turn.accepted) throw runtimeServiceError("ACP_RUNTIME_TURN_OUTCOME_UNCERTAIN");
    return { requestId: params.requestId, status: turn.delivery === "promptRequired" ? "promptRequired" : "accepted",
      ...(turn.status === "queued" ? { queued: true } : {}),
      ...(turn.delivery === undefined ? {} : { delivery: turn.delivery }),
      ...(turn.activeRequestId === undefined ? {} : { activeRequestId: turn.activeRequestId }) };
  }

  /** Return the running or starting owner; queued input cannot steal provider or tool attribution. */
  activeTurnKey(sessionKey) {
    for (const [key, turn] of this.#turns) {
      if ((sessionKey === undefined || turn.sessionKey === sessionKey) &&
          ["starting", "accepted", "running"].includes(turn.status)) return key;
    }
    return undefined;
  }

  /** Only a controller-admitted turn can raise the model request bound. Queued inputs do not affect the active turn. */
  isMediaTurn(turnKey) {
    return this.#turns.get(turnKey)?.mediaProject === true;
  }

  /** Retain the captured Task budget until an explicit new execution binding; late work cannot fall back to a fresh budget. */
  providerConsumptionKey(params) {
    return this.#execution !== undefined
      ? this.#execution.request.requestId
      : params === undefined ? this.activeTurnKey() : `${params.sessionKey}\0${params.requestId}`;
  }

  /** Preserve the provider boundary's terminal cause if the adapter wraps its refusal as success. */
  markProviderBudgetExhausted(turnKey) {
    if (turnKey !== undefined && this.#turns.has(turnKey)) this.#providerBudgetExhaustedTurns.add(turnKey);
  }

  /** Attribute a proxied inference request to its original turn only.
   * Unobserved provider routes have no provider timing field. */
  waitForProvider(turnKey) {
    return this.#turns.get(turnKey)?.timing?.waitForProvider();
  }

  /** Permission frames inform timing only. They never enter the activity journal. */
  observePrivateActivity({ sessionKey, requestId, activity }) {
    this.#turns.get(sessionKey + "\0" + requestId)?.timing?.observe(activity, true);
  }

  /** Append ordered replay data within the memory budget and settle only the matching turn/execution on terminal observations. */
  observe(event) {
    // The adapter may wrap a provider 422 as a generic error or even report a
    // completed turn. The provider boundary's terminal budget cause wins.
    const turnKey = `${event.sessionKey}\0${event.requestId}`;
    if (event.kind === "turn.event" && event.event?.type === "status") {
      if (event.event.tag === "turn_started") this.startTurn(event);
      else if (event.event.tag === "input_delivered" && event.event.delivery === "steered") {
        this.deliverSteeredInput(event, event.event.activeRequestId);
      }
      else if (event.event.tag === "turn_queued") {
        const turn = this.#turns.get(turnKey);
        if (turn && !["running", "finished"].includes(turn.status)) {
          turn.status = "queued";
          turn.accepted = true;
        }
      }
    }
    if (this.#providerBudgetExhaustedTurns.has(turnKey)) {
      if (event.kind === "turn.result") {
        event = { ...event, result: { status: "failed", error: { code: "TURN_LIMIT_EXCEEDED", retryable: false } } };
      } else if (event.kind === "turn.failure") {
        event = { ...event, code: "TURN_LIMIT_EXCEEDED", retryable: false, message: undefined };
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.#eventBytes + bytes > this.maxEventBytes) {
      this.fail("ACP_RUNTIME_EVENT_REPLAY_LIMIT");
      throw runtimeServiceError("ACP_RUNTIME_EVENT_REPLAY_LIMIT");
    }
    const entry = { sequence: this.#events.length + 1, observedAt: new Date(this.now()).toISOString(), payload: structuredClone(event) };
    const measured = this.#turns.get(turnKey);
    if (measured?.timing) {
      if (event.kind === "turn.event") measured.timing.observe(event.event);
      else if (event.kind === "turn.result" || event.kind === "turn.failure") {
        // Optional envelope metadata, outside model replay and its byte budget.
        // Leave room for the SSE envelope on near-limit frames.
        if (bytes < 511 * 1024) {
          const { toolActivity, ...timing } = measured.timing.finish();
          entry.turnTiming = bytes < 508 * 1024 && toolActivity ? { ...timing, toolActivity } : timing;
        }
        delete measured.timing;
      }
    }
    this.#events.push(entry);
    this.#eventBytes += bytes;
    this.#lastActivityAt = this.now();
    if (event.kind === "turn.result" || event.kind === "turn.failure") {
      const turn = this.#turns.get(`${event.sessionKey}\0${event.requestId}`);
      if (turn) { turn.status = "finished"; turn.accepted = true; }
      for (const delivered of this.#turns.values()) {
        if (delivered.sessionKey === event.sessionKey && delivered.activeRequestId === event.requestId && delivered.status === "steered") {
          delivered.status = "finished";
        }
      }
      if (this.#execution && event.requestId === (this.#execution.input?.inputId ?? this.#execution.request.requestId)) {
        const completed = event.kind === "turn.result" && event.result?.status === "completed";
        if (!completed) {
          const discardedIds = new Set((this.#execution.pendingInputs ?? []).map(input => input.inputId));
          this.#execution.pendingInputs = [];
          for (const pending of this.#turns.values()) {
            if (pending.status === "queued" && discardedIds.has(pending.requestId)) pending.status = "finished";
          }
        }
        this.#execution.finished = !completed || (this.#execution.pendingInputs?.length ?? 0) === 0;
      }
    }
    return structuredClone(entry);
  }

  /** Clone all retained observations after a validated cursor. */
  events(after) {
    this.#requireCursor(after);
    return this.#events.slice(after).map(entry => structuredClone(entry));
  }

  /** Read one observation after a cursor for backpressure-aware streaming. */
  nextEvent(after) {
    this.#requireCursor(after);
    return this.#events[after] === undefined ? undefined : structuredClone(this.#events[after]);
  }

  /** Reject negative, fractional or future positions rather than silently skipping replay history. */
  #requireCursor(after) {
    if (!Number.isSafeInteger(after) || after < 0 || after > this.#events.length) {
      throw runtimeServiceError("ACP_RUNTIME_EVENT_CURSOR_INVALID");
    }
  }

  /** Latch the first runtime failure so later symptoms cannot replace its cause. */
  fail(reason) { this.#failure ??= reason; }

  /** A missing controller is actionable only after lease expiry and positive process-exit evidence. */
  orphaned() {
    if (!this.#controllerPid || this.controllerAvailable()) return false;
    if (!this.#controller && this.now() - this.#launchedAt <= CONTROLLER_LEASE_MS) return false;
    try { process.kill(this.#controllerPid, 0); }
    catch (error) { return error.code === "ESRCH"; }
    return false;
  }

  /** Retire only after controller custody expires and every admitted turn has a terminal observation. */
  canRetire() {
    // A host can finish after its controller has disappeared. Give the replacement
    // time to reclaim that exact result before dropping the in-memory journal.
    if (this.#controllerPid && this.#execution?.finished && this.#lastActivityAt !== undefined &&
        (this.#controller?.renewedAt ?? 0) <= this.#lastActivityAt &&
        this.now() - this.#lastActivityAt < FINISHED_REPLAY_GRACE_MS) return false;
    return !this.controllerAvailable() &&
      (this.#execution === undefined || this.#execution.finished) &&
      [...this.#turns.values()].every(turn => turn.status === "finished");
  }

  /** Project custody and execution state with its replay watermark; this is not authoritative Task status. */
  status() {
    const activeTurn = [...this.#turns.values()].some(turn => turn.status !== "finished");
    return {
      schemaVersion: RUNTIME_SERVICE_VERSION,
      binding: structuredClone(this.binding),
      state: this.#failure ? "failed" : !this.controllerAvailable() ? "waitingForController" :
        activeTurn || this.#execution?.finished === false ? "working" :
          this.#execution?.finished === true ? "finished" : "ready",
      sequence: this.#events.length,
      ...(this.#lastActivityAt === undefined ? {} : { lastActivityAt: this.#lastActivityAt }),
      ...(this.#failure === undefined ? {} : { reasonCode: this.#failure }),
    };
  }
}
