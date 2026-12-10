/** ADR-345 deterministic clock, identity and HTTP fixtures for remote main chat; no authority or routing policy lives here. */

/** Callback clock matching RemoteChatClockPort; every callback runs only on explicit advancement. */
export class FakeRemoteChatClock {
  #now;
  #sequence = 0;
  #scheduled = new Map();
  #advancing = false;

  cancellationCount = 0;

  constructor(startMs = 0) {
    assertMilliseconds(startMs, "startMs");
    this.#now = startMs;
  }

  now() { return this.#now; }

  get pendingCount() { return this.#scheduled.size; }
  get pendingSchedules() { return this.#scheduled.size; }

  /** Cancellation removes a job immediately and remains harmless after cancellation or delivery. */
  schedule(callback, delayMs) {
    if (typeof callback !== "function") throw new TypeError("callback must be a function");
    assertDuration(delayMs);
    const dueAt = this.#now + delayMs;
    assertMilliseconds(dueAt, "dueAt");
    const sequence = this.#sequence++;
    this.#scheduled.set(sequence, { dueAt, callback });
    return () => {
      if (this.#scheduled.delete(sequence)) this.cancellationCount += 1;
    };
  }

  advanceBy(durationMs) {
    assertDuration(durationMs);
    this.advanceTo(this.#now + durationMs);
  }

  /** Newly scheduled due jobs also run, ordered by deadline then original registration order. */
  advanceTo(targetMs) {
    assertMilliseconds(targetMs, "targetMs");
    if (targetMs < this.#now) throw new RangeError("FakeRemoteChatClock cannot move backwards");
    if (this.#advancing) throw new Error("FakeRemoteChatClock cannot advance recursively");
    this.#advancing = true;
    try {
      for (;;) {
        const due = [...this.#scheduled.entries()]
          .filter(([, job]) => job.dueAt <= targetMs)
          .sort(([leftId, left], [rightId, right]) => left.dueAt - right.dueAt || leftId - rightId)[0];
        if (due === undefined) break;
        const [sequence, job] = due;
        this.#scheduled.delete(sequence);
        this.#now = job.dueAt;
        job.callback();
      }
      this.#now = targetMs;
    } finally {
      this.#advancing = false;
    }
  }
}

/** Instance-local, UUID-shaped identifiers never depend on randomness or another fixture's order. */
export class FakeRemoteChatIds {
  #sequence;

  constructor(start = 1) {
    assertSequence(start);
    this.#sequence = start;
  }

  nextId() {
    const sequence = this.#sequence++;
    assertSequence(sequence);
    return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
  }
}

/** Predictable fixture tokens and injective fixture digests; these values provide no production security. */
export class FakeRemoteChatSecrets {
  #sequence;

  constructor(start = 1) {
    assertSequence(start);
    this.#sequence = start;
  }

  token() {
    const sequence = this.#sequence++;
    assertSequence(sequence);
    return `fixture-remote-token-${sequence.toString(16).padStart(12, "0")}`;
  }

  digest(token) {
    if (typeof token !== "string") throw new TypeError("token must be a string");
    return `fixture-digest-${[...new TextEncoder().encode(token)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }
}

/**
 * Fetch-shaped script runner for either HTTP boundary. A step is a Response, Error,
 * response fixture, deferred request, or injected handler. Repeated steps deliver
 * duplicates verbatim; fixtures never select or replay commands themselves.
 */
export class FakeRemoteChatFetch {
  #steps;
  #pending = new Map();
  #nextPending = 0;

  calls = [];
  streams = [];

  constructor(steps = []) { this.#steps = [...steps]; }

  get remainingSteps() { return this.#steps.length; }
  get pendingRequests() { return this.#pending.size; }
  get pendingStreams() { return this.streams.filter((stream) => !stream.closed).length; }

  enqueue(...steps) { this.#steps.push(...steps); }

  /** Record a detached request before consuming exactly one scripted transport outcome. */
  fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : undefined;
    const signal = init.signal ?? request?.signal;
    const call = {
      url: request?.url ?? String(input),
      method: init.method ?? request?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers ?? request?.headers).entries()),
      body: init.body ?? (request === undefined ? undefined : await request.clone().text()),
      signal,
    };
    this.calls.push(call);
    if (signal?.aborted) throw abortError(signal);
    if (this.#steps.length === 0) throw new Error("FAKE_REMOTE_CHAT_SCRIPT_EXHAUSTED");
    let step = this.#steps.shift();
    if (typeof step === "function") step = await step({ url: call.url, init, call });
    if (signal?.aborted) throw abortError(signal);
    if (step instanceof Error) throw step;
    if (step?.defer === true) return this.#defer(signal);
    return this.#response(step, signal);
  };

  /** Resolve the oldest retained fetch; aborted fetches have already left the queue. */
  resolveNext(step) {
    const pending = this.#pending.entries().next().value;
    if (pending === undefined) throw new Error("FAKE_REMOTE_CHAT_NO_PENDING_REQUEST");
    const [id, entry] = pending;
    this.#pending.delete(id);
    entry.signal?.removeEventListener("abort", entry.onAbort);
    try { entry.resolve(this.#response(step, entry.signal)); } catch (error) { entry.reject(error); }
  }

  rejectNext(error = new Error("Scripted remote chat disconnection")) {
    const pending = this.#pending.entries().next().value;
    if (pending === undefined) throw new Error("FAKE_REMOTE_CHAT_NO_PENDING_REQUEST");
    const [id, entry] = pending;
    this.#pending.delete(id);
    entry.signal?.removeEventListener("abort", entry.onAbort);
    entry.reject(error);
  }

  #defer(signal) {
    const id = this.#nextPending++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#pending.delete(id);
        reject(abortError(signal));
      };
      this.#pending.set(id, { resolve, reject, signal, onAbort });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #response(step, signal) {
    if (step instanceof Response) return step.clone();
    if (step === undefined || step === null || typeof step !== "object") throw new TypeError("Invalid remote chat response fixture");
    const headers = new Headers(step.headers);
    let body = step.body ?? null;
    if (Object.hasOwn(step, "json")) {
      body = JSON.stringify(step.json);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
    if (step.chunks !== undefined) body = this.#stream(step, signal);
    return new Response(body, { status: step.status ?? 200, headers });
  }

  /** One pull delivers one scripted chunk, so mid-stream loss occurs at an observable read boundary. */
  #stream(step, signal) {
    const chunks = step.chunks.map((chunk) => typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk));
    const disconnectAt = step.disconnectAt ?? (step.error === undefined ? undefined : chunks.length);
    if (disconnectAt !== undefined && (!Number.isInteger(disconnectAt) || disconnectAt < 0 || disconnectAt > chunks.length)) {
      throw new TypeError("disconnectAt must name a scripted chunk boundary");
    }
    const state = { chunksDelivered: 0, cancelled: false, closed: false, error: undefined };
    this.streams.push(state);
    let onAbort;
    const close = () => {
      state.closed = true;
      signal?.removeEventListener("abort", onAbort);
    };
    return new ReadableStream({
      start: (controller) => {
        onAbort = () => {
          if (state.closed) return;
          state.error = abortError(signal);
          close();
          controller.error(state.error);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      },
      pull: (controller) => {
        if (disconnectAt === state.chunksDelivered) {
          state.error = step.error ?? new Error("Scripted remote chat stream disconnection");
          close();
          controller.error(state.error);
        } else if (state.chunksDelivered < chunks.length) {
          controller.enqueue(chunks[state.chunksDelivered++].slice());
        } else if (step.holdOpen !== true) {
          close();
          controller.close();
        }
      },
      cancel: () => {
        state.cancelled = true;
        close();
      },
    }, { highWaterMark: 0 });
  }
}

/** Distinct fixture names make credential-boundary injection explicit without adding gateway policy. */
export class FakeRemoteChatGateway extends FakeRemoteChatFetch {}

/** Local-service transport fixtures use the same fetch contract and retain only the caller's script. */
export class FakeRemoteChatLocalService extends FakeRemoteChatFetch {}

/**
 * ADR-368 phone access: one scripted bridge matching RemoteChatAccessBridge. Pairing links, sessions and failures are
 * the test's script; the fake never decides who may pair. `revokeByGateway` ends it the way a gateway restart does.
 */
export class FakeRemoteChatAccessBridge {
  #pairings;
  #settle;
  #completion;
  #closed = false;

  calls = [];
  sessionList = [];
  sessionsError = undefined;
  startError = undefined;
  connected = true;

  constructor({ pairings = [], sessions = [], startError } = {}) {
    this.#pairings = [...pairings];
    this.sessionList = [...sessions];
    this.startError = startError;
    this.#completion = new Promise((resolve, reject) => { this.#settle = { resolve, reject }; });
    this.#completion.catch(() => undefined);
  }

  get closed() { return this.#closed; }

  async start() {
    this.calls.push("start");
    if (this.startError !== undefined) throw this.startError;
    return this.#nextPairing();
  }

  async pair() {
    this.calls.push("pair");
    return this.#nextPairing();
  }

  async sessions() {
    this.calls.push("sessions");
    if (this.sessionsError !== undefined) throw this.sessionsError;
    return this.sessionList.map((session) => ({ ...session }));
  }

  async revokeSession(sessionId) {
    this.calls.push(`revoke:${sessionId}`);
    this.sessionList = this.sessionList.filter((session) => session.sessionId !== sessionId);
  }

  completed() { return this.#completion; }

  async close() {
    this.calls.push("close");
    this.#closed = true;
    this.connected = false;
    this.#settle.resolve();
  }

  /** The gateway restarted or revoked this computer: the poll ends with the bridge's revocation error. */
  revokeByGateway() {
    this.connected = false;
    this.#settle.reject(new Error("REMOTE_CHAT_COMPUTER_REVOKED"));
  }

  #nextPairing() {
    const pairing = this.#pairings.shift();
    if (pairing === undefined) throw new Error("FAKE_REMOTE_CHAT_PAIRING_SCRIPT_EXHAUSTED");
    return { ...pairing };
  }
}

/** Factory matching RemoteChatAccessBridgeFactoryPort; it records each configuration and hands out scripted bridges in order. */
export class FakeRemoteChatAccessBridges {
  #bridges;
  configurations = [];

  constructor(bridges = []) { this.#bridges = [...bridges]; }

  enqueue(...bridges) { this.#bridges.push(...bridges); }

  create(configuration) {
    this.configurations.push({ ...configuration });
    const bridge = this.#bridges.shift();
    if (bridge === undefined) throw new Error("FAKE_REMOTE_CHAT_BRIDGE_SCRIPT_EXHAUSTED");
    return bridge;
  }
}

/** Native gateway key vault matching RemoteChatKeyPort: a key is returned only for its exact reference and version. */
export class FakeRemoteChatKeys {
  #keys = new Map();
  reads = [];

  store(handle, key) { this.#keys.set(`${handle.credentialRef}\0${handle.vaultVersion}`, key); }

  async read(handle) {
    this.reads.push({ ...handle });
    const key = this.#keys.get(`${handle.credentialRef}\0${handle.vaultVersion}`);
    if (key === undefined) throw new Error("CREDENTIAL_UNAVAILABLE");
    return key;
  }
}

function assertMilliseconds(value, name) {
  if (!Number.isSafeInteger(value)) throw new TypeError(`${name} must be a safe integer`);
}

function assertDuration(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError("durationMs must be a non-negative safe integer");
}

function assertSequence(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 0xffffffffffff) throw new TypeError("sequence must be a positive 48-bit integer");
}

function abortError(signal) {
  return signal?.reason ?? new DOMException("The operation was aborted", "AbortError");
}
