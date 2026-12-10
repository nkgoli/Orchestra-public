/** Coordinate one desktop’s process-local holder, fencing epoch and bounded first-in-first-out wait queue. Acquisition, hand-over and expiry update lease state only; agent execution is owned by the caller. */
import type {
  DesktopControlLeaseResult,
  DesktopControlProjection,
  DesktopControlSupervisorPort,
} from "../../ports/index.js";

export interface DesktopControlSupervisorOptions {
  readonly desktopId?: string;
  readonly now?: () => string;
  readonly nowMs?: () => number;
}

const DEFAULT_DESKTOP_ID = "windows-interactive";
const MAX_HEARTBEAT_AGE_MS = 30_000;
const MAX_WAITERS = 8;
const ATTEMPT_ID = /^(?:attempt:[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}|local-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;

interface LeaseState {
  readonly attemptId: string;
  readonly agentId: string;
  readonly taskTitle?: string;
  readonly leaseEpoch: number;
  readonly acquiredAt: string;
  lastHeartbeatMs: number;
}

interface WaiterState {
  readonly agentId: string;
  readonly taskTitle?: string;
  readonly enqueuedAt: string;
  /** Last acquire poll; polling waiters that stop asking leave the queue. */
  lastSeenMs: number;
  /** Present for an in-process waitForLease caller, which stays queued until it settles. */
  readonly settle?: (result: DesktopControlLeaseResult | Error) => void;
}

/**
 * In-memory single-desktop lease with a first-in-first-out wait queue. Like
 * DeliveryPreviewSupervisor, state is bounded process-local runtime
 * coordination and is rebuilt by behavior, not persisted; the desktop identity
 * keys the lease for this sidecar instance. When control frees (release,
 * heartbeat expiry) the oldest waiter becomes the holder; a polling waiter must
 * then acquire or renew within the heartbeat window like any holder.
 */
export class DesktopControlSupervisor implements DesktopControlSupervisorPort {
  readonly #desktopId: string;
  readonly #now: () => string;
  readonly #nowMs: () => number;
  #holder: LeaseState | undefined;
  readonly #waiters = new Map<string, WaiterState>();
  #nextEpoch = 0;
  #expiryTimer: NodeJS.Timeout | undefined;
  readonly #stopListeners = new Set<() => void>();
  /** Register a process-local stop listener and return its removal function. */
  onStop(listener: () => void): () => void { this.#stopListeners.add(listener); return () => this.#stopListeners.delete(listener); }

  /** Bind this supervisor to one desktop identity and injectable observation/heartbeat clocks. */
  constructor(options: DesktopControlSupervisorOptions = {}) {
    this.#desktopId = options.desktopId ?? DEFAULT_DESKTOP_ID;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Grant a free desktop to the oldest waiter (or this caller when none waits); otherwise queue or refresh this attempt. */
  async acquire(input: {
    readonly attemptId: string;
    readonly agentId: string;
    readonly taskTitle?: string;
    readonly idempotencyKey: string;
  }): Promise<DesktopControlLeaseResult> {
    return this.#acquireNow(input);
  }

  /** Synchronous acquisition core, so a waiter can queue and attach its wake-up in one step. */
  #acquireNow(input: {
    readonly attemptId: string;
    readonly agentId: string;
    readonly taskTitle?: string;
    readonly idempotencyKey: string;
  }): DesktopControlLeaseResult {
    this.#validate(input);
    const holder = this.#currentHolder();
    if (holder?.attemptId === input.attemptId) {
      holder.lastHeartbeatMs = this.#nowMs();
      if (input.taskTitle !== undefined && holder.taskTitle === undefined) this.#holder = { ...holder, taskTitle: input.taskTitle };
      return { granted: true, leaseEpoch: holder.leaseEpoch, waiters: this.#waiters.size };
    }
    if (holder === undefined && this.#waiters.size === 0) {
      return this.#grant(input.attemptId, input.agentId, input.taskTitle);
    }
    const waiting = this.#waiters.get(input.attemptId);
    if (waiting !== undefined) {
      waiting.lastSeenMs = this.#nowMs();
    } else {
      this.#enqueue(input);
    }
    return { granted: false, waiters: this.#waiters.size };
  }

  /**
   * Wait in first-in-first-out order for control, up to `timeoutMs`. The wait
   * ends with a typed error on timeout (`DESKTOP_CONTROL_WAIT_TIMEOUT`),
   * cancellation (`DESKTOP_CONTROL_WAIT_CANCELLED`) or stop
   * (`DESKTOP_CONTROL_STOPPED`), and the caller leaves the queue. ADR-410: with
   * `keepPlace`, a timed-out caller stays queued as a polling waiter, so waiting
   * again within the heartbeat window resumes its place.
   */
  async waitForLease(input: {
    readonly attemptId: string;
    readonly agentId: string;
    readonly taskTitle?: string;
    readonly idempotencyKey: string;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly keepPlace?: boolean;
  }): Promise<DesktopControlLeaseResult> {
    if (input.signal?.aborted) throw desktopError("DESKTOP_CONTROL_WAIT_CANCELLED");
    // Queue and attach the wake-up without yielding, so no hand-over, stop or
    // cancellation can fall between them.
    const immediate = this.#acquireNow(input);
    if (immediate.granted) return immediate;
    return await new Promise<DesktopControlLeaseResult>((resolve, reject) => {
      let settled = false;
      /** Settle once, leaving the queue on every non-granted outcome but a timeout that keeps its place. */
      const finish = (result: DesktopControlLeaseResult | Error, keepPlace = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
        if (result instanceof Error) {
          const queued = this.#waiters.get(input.attemptId);
          if (queued?.settle === finish) {
            // Map.set on a queued key keeps its position.
            if (keepPlace) this.#waiters.set(input.attemptId, { agentId: queued.agentId,
              ...(queued.taskTitle === undefined ? {} : { taskTitle: queued.taskTitle }),
              enqueuedAt: queued.enqueuedAt, lastSeenMs: this.#nowMs() });
            else this.#waiters.delete(input.attemptId);
          }
          reject(result);
        } else resolve(result);
      };
      const onAbort = () => finish(desktopError("DESKTOP_CONTROL_WAIT_CANCELLED"));
      const timer = setTimeout(() => finish(desktopError("DESKTOP_CONTROL_WAIT_TIMEOUT"), input.keepPlace === true), input.timeoutMs);
      timer.unref?.();
      input.signal?.addEventListener("abort", onAbort, { once: true });
      const queued = this.#waiters.get(input.attemptId);
      // Keep the caller's queue position; attach the in-process wake-up to it.
      this.#waiters.set(input.attemptId, {
        agentId: input.agentId,
        ...(input.taskTitle === undefined ? {} : { taskTitle: input.taskTitle }),
        enqueuedAt: queued?.enqueuedAt ?? this.#now(),
        lastSeenMs: this.#nowMs(),
        settle: finish,
      });
      this.#armExpiry();
    });
  }

  /** Refresh only the current unexpired attempt and, when supplied, its matching lease epoch. */
  async renew(input: { readonly attemptId: string; readonly leaseEpoch?: number }): Promise<DesktopControlLeaseResult> {
    assertAttemptId(input.attemptId);
    const holder = this.#currentHolder();
    if (holder !== undefined && holder.attemptId === input.attemptId && (input.leaseEpoch === undefined || input.leaseEpoch === holder.leaseEpoch)) {
      holder.lastHeartbeatMs = this.#nowMs();
      return { granted: true, leaseEpoch: holder.leaseEpoch, waiters: this.#waiters.size };
    }
    return { granted: false, waiters: this.#waiters.size };
  }

  /** Release a matching holder and hand control to the oldest waiter, or remove this attempt from the queue. */
  async release(input: { readonly attemptId: string; readonly leaseEpoch?: number }): Promise<{ readonly released: boolean }> {
    assertAttemptId(input.attemptId);
    const holder = this.#holder;
    if (holder?.attemptId === input.attemptId && (input.leaseEpoch === undefined || input.leaseEpoch === holder.leaseEpoch)) {
      this.#holder = undefined;
      this.#promote();
      return { released: true };
    }
    const waiting = this.#waiters.get(input.attemptId);
    this.#waiters.delete(input.attemptId);
    waiting?.settle?.(desktopError("DESKTOP_CONTROL_WAIT_CANCELLED"));
    return { released: false };
  }

  /** Clear the holder and every waiter, end in-process waits and notify stop listeners. */
  async stop(): Promise<DesktopControlProjection> {
    this.#holder = undefined;
    const waiting = [...this.#waiters.values()];
    this.#waiters.clear();
    for (const waiter of waiting) waiter.settle?.(desktopError("DESKTOP_CONTROL_STOPPED"));
    for (const listener of [...this.#stopListeners]) {
      try { listener(); } catch { /* A listener cannot block stop. */ }
    }
    return this.observe();
  }

  /** Project current ownership and waiter count after expiring stale holders and waiters. */
  observe(): DesktopControlProjection {
    const holder = this.#currentHolder();
    return {
      desktopId: this.#desktopId,
      state: holder === undefined ? "free" : "controlled",
      ...(holder === undefined ? {} : {
        controller: {
          agentId: holder.agentId,
          attemptId: holder.attemptId,
          ...(holder.taskTitle === undefined ? {} : { taskTitle: holder.taskTitle }),
        },
      }),
      waiters: this.#waiters.size,
      observedAt: this.#now(),
    };
  }

  /** Validate identities and replay key before any state change. */
  #validate(input: { readonly attemptId: string; readonly agentId: string; readonly taskTitle?: string; readonly idempotencyKey: string }): void {
    assertAttemptId(input.attemptId);
    assertAgentId(input.agentId);
    if (!IDEMPOTENCY_KEY.test(input.idempotencyKey)) {
      throw new Error("DESKTOP_CONTROL_REQUEST_INVALID");
    }
    if (input.taskTitle !== undefined) assertTaskTitle(input.taskTitle);
  }

  /** Append a polling waiter at the back of the bounded queue. */
  #enqueue(input: { readonly attemptId: string; readonly agentId: string; readonly taskTitle?: string }): void {
    if (this.#waiters.size >= MAX_WAITERS) throw desktopError("DESKTOP_CONTROL_QUEUE_FULL");
    this.#waiters.set(input.attemptId, {
      agentId: input.agentId,
      ...(input.taskTitle === undefined ? {} : { taskTitle: input.taskTitle }),
      enqueuedAt: this.#now(),
      lastSeenMs: this.#nowMs(),
    });
  }

  /** Make an attempt the holder under a fresh fencing epoch. */
  #grant(attemptId: string, agentId: string, taskTitle?: string): DesktopControlLeaseResult {
    const leaseEpoch = this.#grantEpoch();
    this.#holder = {
      attemptId,
      agentId,
      ...(taskTitle === undefined ? {} : { taskTitle }),
      leaseEpoch,
      acquiredAt: this.#now(),
      lastHeartbeatMs: this.#nowMs(),
    };
    return { granted: true, leaseEpoch, waiters: this.#waiters.size };
  }

  /** Hand a free desktop to the oldest live waiter, waking an in-process waiter immediately. */
  #promote(): void {
    this.#dropStaleWaiters();
    if (this.#holder !== undefined) return;
    const next = this.#waiters.entries().next();
    if (next.done) return;
    const [attemptId, waiter] = next.value;
    this.#waiters.delete(attemptId);
    const granted = this.#grant(attemptId, waiter.agentId, waiter.taskTitle);
    waiter.settle?.(granted);
    this.#armExpiry();
  }

  /** Remove polling waiters that stopped asking; in-process waiters leave only when their wait settles. */
  #dropStaleWaiters(): void {
    for (const [attemptId, waiter] of this.#waiters) {
      if (waiter.settle === undefined && this.#nowMs() - waiter.lastSeenMs > MAX_HEARTBEAT_AGE_MS) this.#waiters.delete(attemptId);
    }
  }

  /** While anyone waits in-process, wake up at the holder's heartbeat deadline so a crashed holder frees the queue. */
  #armExpiry(): void {
    clearTimeout(this.#expiryTimer);
    this.#expiryTimer = undefined;
    const holder = this.#holder;
    if (holder === undefined || ![...this.#waiters.values()].some((waiter) => waiter.settle !== undefined)) return;
    const remaining = Math.max(0, MAX_HEARTBEAT_AGE_MS - (this.#nowMs() - holder.lastHeartbeatMs)) + 1;
    this.#expiryTimer = setTimeout(() => {
      this.#expiryTimer = undefined;
      this.#currentHolder();
      this.#armExpiry();
    }, remaining);
    this.#expiryTimer.unref?.();
  }

  /** Expire a holder whose heartbeat exceeds the timeout and pass control to the next waiter. */
  #currentHolder(): LeaseState | undefined {
    const holder = this.#holder;
    if (holder !== undefined && this.#nowMs() - holder.lastHeartbeatMs > MAX_HEARTBEAT_AGE_MS) {
      this.#holder = undefined;
      this.#promote();
    } else if (holder === undefined) {
      this.#promote();
    }
    return this.#holder;
  }

/** Issue the next process-local fencing epoch for a new desktop lease. */
  #grantEpoch(): number {
    this.#nextEpoch += 1;
    return this.#nextEpoch;
  }
}

/** Require the supported Task-attempt or local-attempt identifier spelling. */
function assertAttemptId(value: string): void {
  if (!ATTEMPT_ID.test(value)) throw new Error("DESKTOP_CONTROL_REQUEST_INVALID");
}

/** Bound the controller identity before storing it in the desktop projection. */
function assertAgentId(value: string): void {
  if (!AGENT_ID.test(value)) throw new Error("DESKTOP_CONTROL_REQUEST_INVALID");
}

/** Bound an optional human-readable Task title independently of authority coordinates. */
function assertTaskTitle(value: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw new Error("DESKTOP_CONTROL_REQUEST_INVALID");
  }
}

/** Typed desktop contention outcome; the reason code is the message. */
function desktopError(code: string): Error {
  return Object.assign(new Error(code), { orchestraReasonCode: code });
}
