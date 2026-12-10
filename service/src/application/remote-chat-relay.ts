/** FR-REMOTE-010: volatile pairing and routing only; all work and canonical chat remain on the computer. */
import type {
  RemoteChatBrowserResult, RemoteChatConnection, RemoteChatDelivery,
  RemoteChatEnrollment, RemoteChatEnrollmentRequest, RemoteChatPairing,
  RemoteChatRelayDependencies, RemoteChatRelayLimits, RemoteChatRequest,
  RemoteChatResult, RemoteChatSession,
} from "../ports/index.js";

const DEFAULT_LIMITS: RemoteChatRelayLimits = {
  pairingTtlMs: 120_000, sessionTtlMs: 3_600_000, requestTimeoutMs: 15_000,
  pollTimeoutMs: 15_000, presenceTtlMs: 20_000, maxComputers: 64,
  maxSessions: 256, maxPairings: 256, maxPendingRequests: 128,
  maxCommandsPerSession: 1024,
};
const READ_OPERATIONS = new Set(["snapshot", "history", "image"]);
const OPERATIONS = new Set(["snapshot", "history", "image", "send", "question", "decision", "stop"]);

interface Poll {
  readonly connectionId: string;
  readonly finish: (requests: readonly RemoteChatDelivery[]) => void;
  readonly cancel: () => void;
}
interface Computer {
  readonly computerId: string;
  readonly installationId: string;
  readonly label: string;
  readonly credentialDigest: string;
  connectionId?: string;
  presenceUntil: number;
  /** When the computer enrolled or last polled; a full gateway gives way for the one offline longest. */
  seenAt: number;
  poll?: Poll;
}
interface Pairing {
  readonly computerId: string;
  readonly projectId: string;
  readonly expiresAt: number;
  readonly cancel: () => void;
}
interface Session {
  readonly sessionId: string;
  readonly computerId: string;
  readonly projectId: string;
  readonly credentialDigest: string;
  readonly pairedAt: number;
  readonly expiresAt: number;
  readonly cancel: () => void;
  readonly commands: Set<string>;
}
interface Pending {
  readonly key: string;
  readonly delivery: RemoteChatDelivery;
  readonly computerId: string;
  readonly connectionId: string;
  readonly mutation: boolean;
  readonly succeed: (result: RemoteChatBrowserResult) => void;
  readonly fail: (error: RemoteChatRelayError) => void;
  readonly cancel: () => void;
  delivered: boolean;
}

/** Stable content-free errors never authorize command replay. */
export class RemoteChatRelayError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

/** Own bounded, in-memory capabilities and current connections, never durable work or a chat archive. */
export class RemoteChatRelay {
  readonly #dependencies: RemoteChatRelayDependencies;
  readonly #limits: RemoteChatRelayLimits;
  readonly #computers = new Map<string, Computer>();
  readonly #pairings = new Map<string, Pairing>();
  readonly #sessions = new Map<string, Session>();
  readonly #sessionCredentials = new Map<string, string>();
  readonly #pending = new Map<string, Pending>();
  #closed = false;

  constructor(dependencies: RemoteChatRelayDependencies) {
    this.#dependencies = dependencies;
    this.#limits = { ...DEFAULT_LIMITS, ...dependencies.limits };
    for (const value of Object.values(this.#limits)) {
      if (!Number.isSafeInteger(value) || value <= 0 || value > 86_400_000) throw new Error("REMOTE_CHAT_LIMIT_INVALID");
    }
  }

  /** Enrollment authority is checked by the HTTP boundary before creating a new computer credential. */
  enroll(input: RemoteChatEnrollmentRequest): RemoteChatEnrollment {
    this.#open();
    if ([...this.#computers.values()].some(computer => computer.installationId === input.installationId)) {
      throw refused(409, "COMPUTER_ALREADY_ENROLLED");
    }
    if (this.#computers.size >= this.#limits.maxComputers) {
      // ADR-368: a desktop that crashed never revokes its computer, so a long-running gateway fills up.
      // The computer offline longest gives way; a connected computer is never displaced.
      const offline = [...this.#computers.values()].filter(computer => !this.#online(computer))
        .sort((left, right) => left.seenAt - right.seenAt)[0];
      if (offline === undefined) throw refused(429, "REMOTE_CHAT_CAPACITY_REACHED");
      this.#forget(offline);
    }
    const computerId = this.#dependencies.ids.nextId();
    const computerToken = this.#dependencies.secrets.token();
    this.#computers.set(computerId, { computerId, installationId: input.installationId,
      label: input.label, credentialDigest: this.#dependencies.secrets.digest(computerToken), presenceUntil: 0, seenAt: this.#now() });
    return { computerId, computerToken };
  }

  /** Pairing is installation/project-specific, expires promptly, and is consumed before session issuance. */
  issuePairing(computerId: string, credential: string, projectId: string): RemoteChatPairing {
    this.#computer(computerId, credential);
    if (this.#pairings.size >= this.#limits.maxPairings) throw refused(429, "REMOTE_CHAT_CAPACITY_REACHED");
    const pairingToken = this.#dependencies.secrets.token();
    const digest = this.#dependencies.secrets.digest(pairingToken);
    const expiresAt = this.#now() + this.#limits.pairingTtlMs;
    const cancel = this.#dependencies.clock.schedule(() => this.#pairings.delete(digest), this.#limits.pairingTtlMs);
    this.#pairings.set(digest, { computerId, projectId, expiresAt, cancel });
    return { pairingToken, expiresAt };
  }

  /** Possessing a one-use pairing capability grants only its explicitly selected computer and project. */
  redeem(pairingToken: string): RemoteChatSession {
    this.#open();
    const digest = this.#dependencies.secrets.digest(pairingToken);
    const pairing = this.#pairings.get(digest);
    if (pairing === undefined || pairing.expiresAt <= this.#now() || !this.#computers.has(pairing.computerId)) {
      throw refused(401, "PAIRING_INVALID_OR_EXPIRED");
    }
    if (this.#sessions.size >= this.#limits.maxSessions) throw refused(429, "REMOTE_CHAT_CAPACITY_REACHED");
    this.#pairings.delete(digest); pairing.cancel();
    const sessionId = this.#dependencies.ids.nextId();
    const sessionToken = this.#dependencies.secrets.token();
    const credentialDigest = this.#dependencies.secrets.digest(sessionToken);
    const pairedAt = this.#now();
    const expiresAt = pairedAt + this.#limits.sessionTtlMs;
    const cancel = this.#dependencies.clock.schedule(() => this.#revoke(sessionId), this.#limits.sessionTtlMs);
    this.#sessions.set(sessionId, { sessionId, computerId: pairing.computerId,
      projectId: pairing.projectId, credentialDigest, pairedAt, expiresAt, cancel, commands: new Set() });
    this.#sessionCredentials.set(credentialDigest, sessionId);
    return { sessionToken, sessionId, computerId: pairing.computerId,
      installationId: this.#computers.get(pairing.computerId)!.installationId,
      projectId: pairing.projectId, expiresAt };
  }

  /** Presence reports the current outbound link, never infers that cached chat is current. */
  connection(credential: string): RemoteChatConnection {
    const session = this.#session(credential);
    const computer = this.#computers.get(session.computerId)!;
    return { computerId: computer.computerId, installationId: computer.installationId,
      projectId: session.projectId, online: this.#online(computer), expiresAt: session.expiresAt };
  }

  /** Authenticate before the HTTP boundary allocates a desktop request body. */
  checkComputer(computerId: string, credential: string): void { this.#computer(computerId, credential); }

  /** Only current authenticated desktop connections may receive bounded waiting requests. */
  poll(computerId: string, credential: string, connectionId: string, signal?: AbortSignal): Promise<readonly RemoteChatDelivery[]> {
    const computer = this.#computer(computerId, credential);
    if (signal?.aborted) throw refused(503, "COMPUTER_OFFLINE");
    if (computer.connectionId !== undefined && computer.connectionId !== connectionId) {
      computer.poll?.finish([]);
      delete computer.poll;
      this.#failComputer(computerId, "COMPUTER_CONNECTION_REPLACED");
    }
    computer.connectionId = connectionId;
    computer.presenceUntil = this.#now() + this.#limits.presenceTtlMs;
    computer.seenAt = this.#now();
    if (computer.poll !== undefined) throw refused(409, "COMPUTER_POLL_IN_PROGRESS");
    const queued = [...this.#pending.values()].find(pending => pending.computerId === computerId && !pending.delivered);
    if (queued !== undefined) { queued.delivered = true; return Promise.resolve([queued.delivery]); }
    return new Promise(resolve => {
      let cancelTimer: () => void = () => undefined;
      const finish = (requests: readonly RemoteChatDelivery[]) => {
        cancelTimer(); signal?.removeEventListener("abort", disconnected);
        if (computer.poll?.finish === finish) delete computer.poll;
        resolve(requests);
      };
      const disconnected = () => {
        computer.presenceUntil = 0;
        finish([]);
        this.#failComputer(computerId, "COMPUTER_OFFLINE");
      };
      cancelTimer = this.#dependencies.clock.schedule(() => finish([]), this.#limits.pollTimeoutMs);
      computer.poll = { connectionId, finish, cancel: cancelTimer };
      signal?.addEventListener("abort", disconnected, { once: true });
    });
  }

  /** Requests are bound to session scope; unavailable computers never accumulate offline work. */
  submit(credential: string, request: RemoteChatRequest, signal?: AbortSignal): Promise<RemoteChatBrowserResult> {
    const session = this.#session(credential);
    const computer = this.#computers.get(session.computerId)!;
    if (!OPERATIONS.has(request.operation)) throw refused(403, "REMOTE_CHAT_OPERATION_DENIED");
    if (!this.#online(computer) || computer.connectionId === undefined) throw refused(503, "COMPUTER_OFFLINE");
    if (signal?.aborted) throw refused(499, "REMOTE_CHAT_REQUEST_CANCELLED");
    const key = pendingKey(session.sessionId, request.requestId);
    const mutation = !READ_OPERATIONS.has(request.operation);
    if (this.#pending.has(key) || (mutation && session.commands.has(request.requestId))) throw refused(409, "REMOTE_CHAT_REQUEST_ALREADY_SUBMITTED");
    if (this.#pending.size >= this.#limits.maxPendingRequests || (mutation && session.commands.size >= this.#limits.maxCommandsPerSession)) {
      throw refused(429, "REMOTE_CHAT_CAPACITY_REACHED");
    }
    const expiresAt = Math.min(this.#now() + this.#limits.requestTimeoutMs, session.expiresAt);
    const delivery: RemoteChatDelivery = { ...request, sessionId: session.sessionId, projectId: session.projectId, expiresAt };
    if (mutation) session.commands.add(request.requestId);
    return new Promise((resolve, reject) => {
      let cancelTimer: () => void = () => undefined;
      const abort = () => this.#failPending(key, "REMOTE_CHAT_REQUEST_CANCELLED", 499);
      const cancel = () => { cancelTimer(); signal?.removeEventListener("abort", abort); };
      cancelTimer = this.#dependencies.clock.schedule(() => this.#failPending(key, "REMOTE_CHAT_REQUEST_EXPIRED", 504), expiresAt - this.#now());
      const pending: Pending = { key, delivery, computerId: computer.computerId,
        connectionId: computer.connectionId!, mutation, delivered: false,
        succeed: resolve, fail: reject, cancel };
      this.#pending.set(key, pending);
      signal?.addEventListener("abort", abort, { once: true });
      const poll = computer.poll;
      if (poll !== undefined) { pending.delivered = true; poll.finish([delivery]); }
    });
  }

  /** Recheck retained authority immediately before desktop execution and result publication. */
  authorize(computerId: string, credential: string, connectionId: string, sessionId: string, requestId: string): { authorized: true; projectId: string; expiresAt: number } {
    const computer = this.#computer(computerId, credential);
    const session = this.#sessions.get(sessionId);
    const pending = this.#pending.get(pendingKey(sessionId, requestId));
    if (computer.connectionId !== connectionId || session?.computerId !== computerId ||
      session.expiresAt <= this.#now() || pending?.computerId !== computerId ||
      pending.connectionId !== connectionId || !pending.delivered || pending.delivery.expiresAt <= this.#now()) {
      throw refused(403, "REMOTE_CHAT_DELIVERY_AUTHORITY_REVOKED");
    }
    return { authorized: true, projectId: session.projectId, expiresAt: pending.delivery.expiresAt };
  }

  /** Results preserve the local service's status/body and are discarded after expiry, revocation or connection replacement. */
  complete(computerId: string, credential: string, connectionId: string, result: RemoteChatResult): void {
    this.authorize(computerId, credential, connectionId, result.sessionId, result.requestId);
    const key = pendingKey(result.sessionId, result.requestId);
    const pending = this.#pending.get(key)!;
    this.#pending.delete(key); pending.cancel();
    pending.succeed({ requestId: result.requestId, status: result.status, body: result.body });
  }

  /** A browser can discard only its own grant; subsequent retained deliveries lose authority. */
  revokeSession(credential: string): void { this.#revoke(this.#session(credential).sessionId); }

  /** The installation can inspect/revoke only sessions it owns, without their credential material. */
  sessions(computerId: string, credential: string): readonly { sessionId: string; projectId: string; expiresAt: number; pairedAt: number }[] {
    this.#computer(computerId, credential);
    return [...this.#sessions.values()].filter(session => session.computerId === computerId && session.expiresAt > this.#now())
      .map(({ sessionId, projectId, expiresAt, pairedAt }) => ({ sessionId, projectId, expiresAt, pairedAt }));
  }

  /** Installation ownership, rather than knowledge of a session ID, grants revocation authority. */
  revokeComputerSession(computerId: string, credential: string, sessionId: string): void {
    this.#computer(computerId, credential);
    if (this.#sessions.get(sessionId)?.computerId !== computerId) throw refused(403, "REMOTE_CHAT_SESSION_DENIED");
    this.#revoke(sessionId);
  }

  /** Forgetting an installation removes its credentials, grants, invitations and retained delivery authority. */
  revokeComputer(computerId: string, credential: string): void {
    this.#forget(this.#computer(computerId, credential));
  }

  /** Process shutdown cancels every timer and waiter; no content can survive restart. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const computer of this.#computers.values()) computer.poll?.finish([]);
    for (const key of this.#pending.keys()) this.#failPending(key, "COMPUTER_OFFLINE", 503);
    for (const pairing of this.#pairings.values()) pairing.cancel();
    for (const session of this.#sessions.values()) session.cancel();
    this.#computers.clear(); this.#pairings.clear(); this.#sessions.clear(); this.#sessionCredentials.clear();
  }

  #open(): void { if (this.#closed) throw refused(503, "REMOTE_CHAT_GATEWAY_UNAVAILABLE"); }
  #now(): number { return this.#dependencies.clock.now(); }
  #computer(computerId: string, credential: string): Computer {
    this.#open();
    const computer = this.#computers.get(computerId);
    if (computer === undefined || computer.credentialDigest !== this.#dependencies.secrets.digest(credential)) throw refused(401, "AUTHENTICATION_REQUIRED");
    return computer;
  }
  #session(credential: string): Session {
    this.#open();
    const session = this.#sessions.get(this.#sessionCredentials.get(this.#dependencies.secrets.digest(credential)) ?? "");
    if (session === undefined || session.expiresAt <= this.#now() || !this.#computers.has(session.computerId)) throw refused(401, "AUTHENTICATION_REQUIRED");
    return session;
  }
  #online(computer: Computer): boolean { return computer.poll !== undefined || computer.presenceUntil > this.#now(); }
  #forget(computer: Computer): void {
    computer.poll?.finish([]);
    this.#failComputer(computer.computerId, "COMPUTER_REVOKED");
    for (const session of [...this.#sessions.values()]) if (session.computerId === computer.computerId) this.#revoke(session.sessionId);
    for (const [digest, pairing] of this.#pairings) if (pairing.computerId === computer.computerId) { pairing.cancel(); this.#pairings.delete(digest); }
    this.#computers.delete(computer.computerId);
  }
  #revoke(sessionId: string): void {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) return;
    this.#sessions.delete(sessionId); this.#sessionCredentials.delete(session.credentialDigest); session.cancel();
    for (const pending of this.#pending.values()) if (pending.delivery.sessionId === sessionId) this.#failPending(pending.key, "REMOTE_CHAT_SESSION_REVOKED", 403);
  }
  #failComputer(computerId: string, code: string): void {
    for (const pending of this.#pending.values()) if (pending.computerId === computerId) this.#failPending(pending.key, code, 503);
  }
  #failPending(key: string, code: string, status: number): void {
    const pending = this.#pending.get(key);
    if (pending === undefined) return;
    this.#pending.delete(key); pending.cancel();
    pending.fail(refused(pending.mutation && pending.delivered ? 504 : status,
      pending.mutation && pending.delivered ? "REQUEST_OUTCOME_UNCERTAIN" : code));
  }
}

/** Composite scope prevents request identifiers from crossing browser sessions. */
function pendingKey(sessionId: string, requestId: string): string { return `${sessionId}\0${requestId}`; }
function refused(status: number, code: string): RemoteChatRelayError { return new RemoteChatRelayError(status, code); }
