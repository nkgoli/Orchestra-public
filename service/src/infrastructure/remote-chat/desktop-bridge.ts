/** ADR-345: transient outbound desktop transport. The bridge admits paired main-chat requests and retains outcomes without retrying local effects. */
import { parseRemoteChatComputerSessions, parseRemoteChatDelivery, parseRemoteChatEnrollment, parseRemoteChatPairing, parseRemoteChatPollResponse,
  type RemoteChatComputerSessions, type RemoteChatDelivery, type RemoteChatPairing, type RemoteChatResult } from "@orchestra/schemas/wire/remote-chat";
import { RemoteChatLocalRouter } from "./local-router.js";
import { privateCredential, remoteFailure, remoteGatewayOrigin, remoteIdentifier, remoteJson, remoteKeys,
  remoteObject, remoteText, type RemoteChatFetch } from "./http.js";

export interface RemoteChatBridgeConfiguration {
  readonly gatewayOrigin: string;
  readonly enrollmentToken: string;
  readonly installationId: string;
  readonly label: string;
  readonly projectId: string;
  readonly localPort: number;
  readonly localSessionToken: string;
  readonly allowInsecureLoopback?: boolean;
}

export interface RemoteChatBridgeDependencies {
  readonly fetch: RemoteChatFetch;
  readonly now: () => number;
  readonly nextId: () => string;
  /** Composition supplies an abortable bounded reconnect wait; deterministic tests control its completion. */
  readonly wait: (signal: AbortSignal) => Promise<void>;
  /** Security ceiling can be lowered by deterministic composition; it cannot exceed the production memory bound. */
  readonly maximumRetainedMutationOutcomes?: number;
}

/** Keep credentials and request outcomes only in memory; no event-store or diagnostic persistence is introduced. */
export class RemoteChatDesktopBridge {
  readonly #configuration: RemoteChatBridgeConfiguration;
  readonly #dependencies: RemoteChatBridgeDependencies;
  readonly #origin: URL;
  readonly #enrollment: string;
  readonly #connectionId: string;
  readonly #abort = new AbortController();
  readonly #router: RemoteChatLocalRouter;
  readonly #outcomes = new Map<string, { readonly fingerprint: string; readonly mutation: boolean; readonly result: Promise<RemoteChatResult> }>();
  readonly #mutationLimit: number;
  readonly #executing = new Set<Promise<void>>();
  #computer: { readonly computerId: string; readonly computerToken: string } | undefined;
  #closed = false;
  #connected = false;
  #completion: Promise<void> | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(configuration: RemoteChatBridgeConfiguration, dependencies: RemoteChatBridgeDependencies) {
    this.#configuration = configuration;
    this.#dependencies = dependencies;
    this.#origin = remoteGatewayOrigin(configuration.gatewayOrigin, configuration.allowInsecureLoopback);
    this.#enrollment = privateCredential(configuration.enrollmentToken);
    this.#connectionId = remoteIdentifier(dependencies.nextId());
    this.#mutationLimit = dependencies.maximumRetainedMutationOutcomes ?? 1000;
    if (!Number.isSafeInteger(this.#mutationLimit) || this.#mutationLimit < 1 || this.#mutationLimit > 1000) throw new Error("REMOTE_CHAT_OUTCOME_LIMIT_INVALID");
    remoteIdentifier(configuration.installationId);
    remoteIdentifier(configuration.projectId);
    remoteText(configuration.label, 128);
    this.#router = new RemoteChatLocalRouter({ port: configuration.localPort, sessionToken: configuration.localSessionToken,
      projectId: configuration.projectId, fetch: dependencies.fetch, now: dependencies.now,
      authorize: delivery => this.#authorize(delivery),
    });
  }

  /** Verify the actual local owner/project before enrolling this installation and creating its one-use invitation. */
  async start(): Promise<RemoteChatPairing> {
    if (this.#completion !== undefined || this.#closed) throw new Error("REMOTE_CHAT_BRIDGE_ALREADY_STARTED");
    try { await this.#router.initialize(); } catch { throw new Error("REMOTE_CHAT_LOCAL_UNAVAILABLE"); }
    const response = await this.#gateway("/computers", "POST", { installationId: this.#configuration.installationId, label: this.#configuration.label }, this.#enrollment);
    // ADR-368: the desktop tells a refused key apart from a gateway that is down or full.
    if (response.status === 401 || response.status === 403) throw new Error("REMOTE_CHAT_ENROLLMENT_REFUSED");
    if (response.status !== 201 && response.status !== 200) throw new Error("REMOTE_CHAT_GATEWAY_UNAVAILABLE");
    const enrollment = parseRemoteChatEnrollment(response.body);
    this.#computer = { computerId: enrollment.computerId, computerToken: privateCredential(enrollment.computerToken) };
    try {
      const pairing = await this.pair();
      this.#connected = true;
      this.#completion = this.#poll();
      return pairing;
    } catch {
      await this.close();
      throw new Error("REMOTE_CHAT_PAIRING_REFUSED");
    }
  }

  /** Create another invitation for this fixed project without exposing the computer grant or local token. */
  async pair(): Promise<RemoteChatPairing> {
    const computer = this.#requireComputer();
    const response = await this.#gateway(`/computers/${encodeURIComponent(computer.computerId)}/pairings`, "POST",
      { projectId: this.#configuration.projectId });
    if (response.status !== 201 && response.status !== 200) throw new Error("REMOTE_CHAT_PAIRING_REFUSED");
    return parseRemoteChatPairing(response.body);
  }

  /** ADR-368: the paired browsers' sessions for this project, without their credentials, for the desktop's phone list. */
  async sessions(): Promise<RemoteChatComputerSessions["sessions"]> {
    const computer = this.#requireComputer();
    const response = await this.#gateway(`/computers/${encodeURIComponent(computer.computerId)}/sessions`, "GET");
    if (response.status !== 200) throw new Error("REMOTE_CHAT_SESSIONS_UNAVAILABLE");
    return parseRemoteChatComputerSessions(response.body).sessions.filter(session => session.projectId === this.#configuration.projectId);
  }

  /** ADR-368: whether the last poll reached the gateway; false while the bridge waits to reconnect. */
  get connected(): boolean {
    return this.#connected && !this.#closed;
  }

  /** The local owner can revoke a lost browser's grant; this never cancels accepted local work. */
  async revokeSession(sessionId: string): Promise<void> {
    const computer = this.#requireComputer();
    const response = await this.#gateway(`/computers/${encodeURIComponent(computer.computerId)}/sessions/${encodeURIComponent(remoteIdentifier(sessionId))}`, "DELETE");
    if (response.status !== 204 && response.status !== 200) throw new Error("REMOTE_CHAT_REVOCATION_REFUSED");
  }

  /** Resolves when transport stops; a revoked/restarted gateway requires explicit local re-enrollment. */
  completed(): Promise<void> {
    return this.#completion ?? Promise.reject(new Error("REMOTE_CHAT_BRIDGE_NOT_STARTED"));
  }

  /** Fence admission first, revoke every remote grant, then drain transport; accepted local runtimes are untouched. */
  close(): Promise<void> {
    this.#closed = true;
    this.#closePromise ??= (async () => {
      const computer = this.#computer;
      if (computer !== undefined) {
        // Use a separate cleanup request: it must remain possible even if the poll was aborted.
        await this.#gateway(`/computers/${encodeURIComponent(computer.computerId)}`, "DELETE", undefined, computer.computerToken, false).catch(() => undefined);
      }
      this.#abort.abort();
      await this.#completion?.catch(() => undefined);
      await Promise.allSettled([...this.#executing]);
      this.#outcomes.clear();
      this.#computer = undefined;
    })();
    return this.#closePromise;
  }

  async #poll(): Promise<void> {
    while (!this.#closed) {
      try {
        const computer = this.#requireComputer();
        const response = await this.#gateway(`/computers/${encodeURIComponent(computer.computerId)}/poll`, "POST", { connectionId: this.#connectionId });
        if (this.#closed) break;
        if ([401, 403, 404, 409].includes(response.status)) {
          this.#closed = true;
          throw new Error("REMOTE_CHAT_COMPUTER_REVOKED");
        }
        if (response.status !== 200) throw new Error("REMOTE_CHAT_GATEWAY_UNAVAILABLE");
        this.#connected = true;
        for (const raw of parseRemoteChatPollResponse(response.body).requests) {
          const delivery = parseRemoteChatDelivery(raw);
          if (this.#executing.size >= 8) {
            await this.#publish({ sessionId: delivery.sessionId, requestId: delivery.requestId, ...remoteFailure(429, "REMOTE_CHAT_COMPUTER_BUSY") });
            continue;
          }
          // Polling continues while local HTTP accepts the command, retaining current presence and revocation checks.
          let work: Promise<void>;
          work = this.#deliver(delivery).catch(() => undefined).finally(() => { this.#executing.delete(work); });
          this.#executing.add(work);
        }
      } catch (error) {
        if (this.#closed) {
          if (error instanceof Error && error.message === "REMOTE_CHAT_COMPUTER_REVOKED") throw error;
          break;
        }
        this.#connected = false;
        await this.#dependencies.wait(this.#abort.signal).catch(() => undefined);
      }
    }
  }

  async #deliver(delivery: RemoteChatDelivery): Promise<void> {
    if (!await this.#authorize(delivery)) return;
    const key = `${delivery.sessionId}\0${delivery.requestId}`;
    const fingerprint = JSON.stringify({ projectId: delivery.projectId, operation: delivery.operation, payload: delivery.payload });
    let previous = this.#outcomes.get(key);
    if (previous !== undefined && previous.fingerprint !== fingerprint) {
      await this.#publish({ sessionId: delivery.sessionId, requestId: delivery.requestId, ...remoteFailure(409, "REMOTE_CHAT_REQUEST_ID_CONFLICT") });
      return;
    }
    if (previous === undefined) {
      const mutation = delivery.operation !== "snapshot" && delivery.operation !== "history" && delivery.operation !== "image";
      // A bounded cache is a refusal boundary, never permission to forget an uncertain effect and execute it again.
      if (mutation && [...this.#outcomes.values()].filter(outcome => outcome.mutation).length >= this.#mutationLimit) {
        await this.#publish({ sessionId: delivery.sessionId, requestId: delivery.requestId, ...remoteFailure(429, "REMOTE_CHAT_SESSION_REQUEST_LIMIT") });
        return;
      }
      const result = this.#router.execute(delivery).then(result => ({ sessionId: delivery.sessionId, requestId: delivery.requestId, ...result }));
      previous = { fingerprint, mutation, result };
      this.#outcomes.set(key, previous);
    }
    const result = await previous.result;
    // Reads have no effects to repeat and must not consume the mutation receipt budget or retain chat bodies after delivery.
    if (!previous.mutation && this.#outcomes.get(key) === previous) this.#outcomes.delete(key);
    if (await this.#authorize(delivery)) await this.#publish(result);
  }

  async #authorize(delivery: RemoteChatDelivery): Promise<boolean> {
    if (this.#closed || delivery.projectId !== this.#configuration.projectId || delivery.expiresAt <= this.#dependencies.now()) return false;
    const computer = this.#requireComputer();
    try {
      const response = await this.#gateway(`/computers/${encodeURIComponent(computer.computerId)}/authorize`, "POST",
        { connectionId: this.#connectionId, sessionId: delivery.sessionId, requestId: delivery.requestId });
      if (response.status !== 200 || this.#closed || delivery.expiresAt <= this.#dependencies.now()) return false;
      const body = remoteObject(response.body);
      remoteKeys(body, ["authorized", "projectId", "expiresAt"]);
      return body["authorized"] === true && body["projectId"] === this.#configuration.projectId &&
        Number(body["expiresAt"]) > this.#dependencies.now();
    } catch {
      return false;
    }
  }

  async #publish(result: RemoteChatResult): Promise<void> {
    if (this.#closed) return;
    const computer = this.#requireComputer();
    // A lost result is never a reason to repeat router.execute; the outcome cache remains authoritative for this request.
    await this.#gateway(`/computers/${encodeURIComponent(computer.computerId)}/results`, "POST", { connectionId: this.#connectionId, result });
  }

  #requireComputer() {
    if (this.#computer === undefined || this.#closed) throw new Error("REMOTE_CHAT_COMPUTER_UNAVAILABLE");
    return this.#computer;
  }

  async #gateway(path: string, method: "GET" | "POST" | "DELETE", body?: Record<string, unknown>, token?: string, abortable = true) {
    const credential = token ?? this.#requireComputer().computerToken;
    const response = await this.#dependencies.fetch(new URL(`/remote-chat/v1${path}`, this.#origin), {
      method, headers: { Accept: "application/json", Authorization: `Bearer ${credential}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), cache: "no-store", credentials: "omit", redirect: "error",
      ...(abortable ? { signal: this.#abort.signal } : {}),
    });
    return { status: response.status, body: response.status === 204 ? {} : await remoteJson(response) };
  }
}
