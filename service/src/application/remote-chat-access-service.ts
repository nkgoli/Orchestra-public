/** ADR-368: phone access — the gateway address and key reference as one versioned record, and the one bridge the service runs for the project in view. */
import type { JsonObject } from "../domain/index.js";
import type {
  ClockPort, EventStorePort, IdGeneratorPort, RemoteChatAccessBridge, RemoteChatAccessBridgeFactoryPort,
  RemoteChatAccessPairing, RemoteChatKeyHandle, RemoteChatKeyPort, RemoteChatPairedSession,
} from "../ports/index.js";

const SETTINGS_AGGREGATE = "remote_chat_access_settings";
/** The gateway shows no computer name to the phone, so every desktop enrolls under one fixed label. */
const COMPUTER_LABEL = "Orchestra desktop";
const REMEMBERED_OPERATIONS = 64;
const CREDENTIAL_REF = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;

/** The saved gateway address and the vault reference of its key, with the record version for optimistic updates. */
export interface RemoteChatAccessSettings {
  readonly version: number;
  readonly gatewayOrigin?: string;
  readonly key?: RemoteChatKeyHandle;
}

/** Why phone access stopped on its own. */
export type RemoteChatAccessStopReason = "keyRefused" | "keyUnavailable" | "serverUnreachable" | "serverRestarted" | "projectUnavailable";

/** Phone access as the desktop shows it; every time is the gateway's or the service's, never the browser's. */
export type RemoteChatAccessState =
  | { readonly state: "off" }
  | { readonly state: "starting"; readonly projectId: string }
  | {
    readonly state: "on";
    readonly projectId: string;
    readonly connected: boolean;
    /** The pairing code still waiting for a phone; gone once a phone used it or it expired. */
    readonly pairing?: RemoteChatAccessPairing;
    /** Absent when the gateway could not list the paired phones just now. */
    readonly phones?: readonly RemoteChatPairedSession[];
    /** The settings changed after phone access turned on; they apply the next time it turns on. */
    readonly settingsChanged: boolean;
  }
  | { readonly state: "stopped"; readonly projectId: string; readonly reason: RemoteChatAccessStopReason };

/** A refused phone access request, with the HTTP status the route returns. */
export class RemoteChatAccessError extends Error {
  constructor(readonly code: string, readonly statusCode: number) { super(code); }
}

/** A human command's identity and replay fence. */
export interface RemoteChatAccessCommand {
  readonly subjectId: string;
  readonly correlationId: string;
  readonly idempotencyKey: string;
}

type Access =
  | { readonly state: "off" }
  | { readonly state: "starting"; readonly projectId: string; readonly generation: number }
  | {
    readonly state: "on"; readonly projectId: string; readonly generation: number; readonly bridge: RemoteChatAccessBridge;
    readonly settingsVersion: number; pairing?: RemoteChatAccessPairing; knownAtPairing: ReadonlySet<string>;
    phones?: readonly RemoteChatPairedSession[];
  }
  | { readonly state: "stopped"; readonly projectId: string; readonly reason: RemoteChatAccessStopReason };

/**
 * Phone access for the local human. The key never leaves the native vault except into the bridge's memory while it
 * enrolls. The bridge, the relay and their fences are unchanged; this service only starts, asks and stops them.
 * Nothing here turns phone access on by itself, and stopping the service ends it.
 */
export class RemoteChatAccessService {
  #access: Access = { state: "off" };
  #generation = 0;
  readonly #operations = new Map<string, { readonly fingerprint: string; readonly result: Promise<void> }>();

  constructor(private readonly deps: {
    readonly events: EventStorePort;
    readonly clock: ClockPort;
    readonly ids: IdGeneratorPort;
    readonly settingsOwner: { readonly tenantId: string; readonly subjectId: string };
    readonly bridges: RemoteChatAccessBridgeFactoryPort;
    /** Absent without the native shell; the stdin start of ADR-345 remains for source runs. */
    readonly keys?: RemoteChatKeyPort;
  }) {}

  /** Whether a native vault can hold and return the gateway key on this installation. */
  get keyStorage(): "available" | "unavailable" {
    return this.deps.keys === undefined ? "unavailable" : "available";
  }

  /** The saved gateway address and key reference with their version. */
  async settings(): Promise<RemoteChatAccessSettings> {
    const [latest] = await this.deps.events.loadAggregate({ tenantId: this.deps.settingsOwner.tenantId,
      aggregateType: SETTINGS_AGGREGATE, aggregateId: this.deps.settingsOwner.subjectId, limit: 1 });
    if (latest === undefined) return { version: 0 };
    return { version: latest.aggregate.sequence, ...savedSettings(latest.payload as Record<string, unknown>) };
  }

  /** Replace the gateway address and key reference under the version fence; null clears either. */
  async saveSettings(command: RemoteChatAccessCommand & { readonly expectedVersion: number;
    readonly gatewayOrigin: unknown; readonly key: unknown }): Promise<RemoteChatAccessSettings> {
    const gatewayOrigin = command.gatewayOrigin === null ? undefined : origin(command.gatewayOrigin);
    const key = command.key === null ? undefined : handle(command.key);
    const payload = { ...(gatewayOrigin === undefined ? {} : { gatewayOrigin }), ...(key === undefined ? {} : { key }) };
    const result = await this.deps.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: JSON.stringify({ expectedVersion: command.expectedVersion, ...payload }),
      expectedVersion: command.expectedVersion,
      event: {
        id: this.deps.ids.nextId(), schema: "orchestra.remoteChatAccessSettings.event.v1",
        tenantId: this.deps.settingsOwner.tenantId, aggregateType: SETTINGS_AGGREGATE, aggregateId: this.deps.settingsOwner.subjectId,
        occurredAt: this.deps.clock.now(), actor: { kind: "human", id: command.subjectId }, correlationId: command.correlationId,
        classification: ["internal"], payload: payload as unknown as JsonObject,
      },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") throw new RemoteChatAccessError("REMOTE_CHAT_ACCESS_SETTINGS_CHANGED", 409);
    return this.settings();
  }

  /** Phone access now. While it is on, the gateway is asked for the paired phones, and a used or expired code is dropped. */
  async state(): Promise<RemoteChatAccessState> {
    const access = this.#access;
    if (access.state !== "on") return access.state === "starting" ? { state: "starting", projectId: access.projectId }
      : access.state === "stopped" ? { state: "stopped", projectId: access.projectId, reason: access.reason } : { state: "off" };
    let phones: readonly RemoteChatPairedSession[] | undefined;
    try { phones = await access.bridge.sessions(); } catch { phones = undefined; }
    if (this.#access !== access) return this.state();
    if (phones !== undefined) {
      access.phones = phones;
      // Only this computer issues its codes, and each use makes one new session, so a new session means the code was used.
      if (phones.some(phone => !access.knownAtPairing.has(phone.sessionId))) delete access.pairing;
    }
    if (access.pairing !== undefined && access.pairing.expiresAt <= Date.parse(this.deps.clock.now())) delete access.pairing;
    const settings = await this.settings();
    return { state: "on", projectId: access.projectId, connected: access.bridge.connected,
      ...(access.pairing === undefined ? {} : { pairing: access.pairing }), ...(phones === undefined ? {} : { phones }),
      settingsChanged: settings.version !== access.settingsVersion };
  }

  /** Turn phone access on for one project, replacing access for any other project. Waits until enrolled or stopped. */
  async turnOn(command: RemoteChatAccessCommand & { readonly projectId: unknown }): Promise<void> {
    const projectId = identifier(command.projectId);
    return this.#once(command.idempotencyKey, `on:${projectId}`, () => this.#turnOn(projectId));
  }

  /** Make another pairing code for the project phone access is on for. */
  async newCode(command: RemoteChatAccessCommand): Promise<void> {
    return this.#once(command.idempotencyKey, "code", async () => {
      const access = this.#on();
      const known = new Set((await access.bridge.sessions().catch(() => access.phones ?? [])).map(phone => phone.sessionId));
      let pairing: RemoteChatAccessPairing;
      try { pairing = await access.bridge.pair(); } catch { throw new RemoteChatAccessError("REMOTE_CHAT_GATEWAY_UNAVAILABLE", 502); }
      if (this.#access !== access) return;
      access.pairing = pairing;
      access.knownAtPairing = known;
    });
  }

  /** End one paired phone's session. Work it already started on this computer continues. */
  async disconnect(command: RemoteChatAccessCommand & { readonly sessionId: unknown }): Promise<void> {
    const sessionId = identifier(command.sessionId);
    return this.#once(command.idempotencyKey, `disconnect:${sessionId}`, async () => {
      const access = this.#on();
      try { await access.bridge.revokeSession(sessionId); } catch { throw new RemoteChatAccessError("REMOTE_CHAT_GATEWAY_UNAVAILABLE", 502); }
    });
  }

  /** Turn phone access off: the bridge revokes this computer's grants at the gateway, and local work continues. */
  async turnOff(command: RemoteChatAccessCommand): Promise<void> {
    return this.#once(command.idempotencyKey, "off", () => this.#stop({ state: "off" }));
  }

  /** The service is stopping; phone access ends with it. */
  close(): Promise<void> {
    return this.#stop({ state: "off" });
  }

  async #turnOn(projectId: string): Promise<void> {
    const current = this.#access;
    if ((current.state === "on" || current.state === "starting") && current.projectId === projectId) return;
    const settings = await this.settings();
    if (settings.gatewayOrigin === undefined || settings.key === undefined) throw new RemoteChatAccessError("REMOTE_CHAT_ACCESS_NOT_SET_UP", 409);
    if (this.deps.keys === undefined) throw new RemoteChatAccessError("REMOTE_CHAT_KEY_STORAGE_UNAVAILABLE", 503);
    await this.#stop({ state: "off" });
    const generation = ++this.#generation;
    this.#access = { state: "starting", projectId, generation };
    let enrollmentToken: string;
    try { enrollmentToken = gatewayKey(await this.deps.keys.read(settings.key)); } catch {
      if (this.#generation === generation) this.#access = { state: "stopped", projectId, reason: "keyUnavailable" };
      return;
    }
    const loopback = new URL(settings.gatewayOrigin).protocol === "http:";
    let bridge: RemoteChatAccessBridge | undefined;
    let pairing: RemoteChatAccessPairing;
    try {
      bridge = this.deps.bridges.create({ gatewayOrigin: settings.gatewayOrigin, enrollmentToken,
        // A fresh identity every time: a revocation the gateway never received cannot block this start.
        installationId: `orchestra-${this.deps.ids.nextId()}`, label: COMPUTER_LABEL, projectId,
        ...(loopback ? { allowInsecureLoopback: true } : {}) });
      pairing = await bridge.start();
    } catch (error) {
      await bridge?.close().catch(() => undefined);
      if (this.#generation === generation) this.#access = { state: "stopped", projectId, reason: stopReason(error) };
      return;
    }
    if (this.#generation !== generation) { await bridge.close().catch(() => undefined); return; }
    const access: Access = { state: "on", projectId, generation, bridge, settingsVersion: settings.version, pairing, knownAtPairing: new Set() };
    this.#access = access;
    // The poll ends by itself only when the gateway revoked this computer, which a gateway restart does.
    const ended = (): void => {
      if (this.#access !== access) return;
      this.#access = { state: "stopped", projectId, reason: "serverRestarted" };
      void bridge.close().catch(() => undefined);
    };
    bridge.completed().then(ended, ended);
  }

  async #stop(next: Access): Promise<void> {
    const previous = this.#access;
    this.#generation += 1;
    this.#access = next;
    if (previous.state === "on") await previous.bridge.close().catch(() => undefined);
  }

  #on(): Extract<Access, { state: "on" }> {
    const access = this.#access;
    if (access.state !== "on") throw new RemoteChatAccessError("REMOTE_CHAT_ACCESS_OFF", 409);
    return access;
  }

  /** A repeated request with the same key returns the first outcome instead of acting twice. */
  #once(idempotencyKey: string, fingerprint: string, run: () => Promise<void>): Promise<void> {
    const previous = this.#operations.get(idempotencyKey);
    if (previous !== undefined) {
      if (previous.fingerprint !== fingerprint) return Promise.reject(new RemoteChatAccessError("REMOTE_CHAT_ACCESS_REQUEST_CONFLICT", 409));
      return previous.result;
    }
    const result = run();
    this.#operations.set(idempotencyKey, { fingerprint, result });
    if (this.#operations.size > REMEMBERED_OPERATIONS) this.#operations.delete(this.#operations.keys().next().value!);
    return result;
  }
}

/** Saved values a later Orchestra no longer accepts read as not set. */
function savedSettings(payload: Record<string, unknown>): Omit<RemoteChatAccessSettings, "version"> {
  let gatewayOrigin: string | undefined;
  let key: RemoteChatKeyHandle | undefined;
  try { gatewayOrigin = payload["gatewayOrigin"] === undefined ? undefined : origin(payload["gatewayOrigin"]); } catch { gatewayOrigin = undefined; }
  try { key = payload["key"] === undefined ? undefined : handle(payload["key"]); } catch { key = undefined; }
  return { ...(gatewayOrigin === undefined ? {} : { gatewayOrigin }), ...(key === undefined ? {} : { key }) };
}

/** An HTTPS origin without path, query or credentials; plain HTTP only for a gateway on this computer (ADR-345). */
function origin(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) throw invalid("REMOTE_CHAT_GATEWAY_ADDRESS_INVALID");
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw invalid("REMOTE_CHAT_GATEWAY_ADDRESS_INVALID"); }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    throw invalid("REMOTE_CHAT_GATEWAY_ADDRESS_INVALID");
  }
  return url.origin;
}

function handle(value: unknown): RemoteChatKeyHandle {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid("REMOTE_CHAT_KEY_REFERENCE_INVALID");
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).some(key => key !== "credentialRef" && key !== "vaultVersion") ||
    typeof fields["credentialRef"] !== "string" || !CREDENTIAL_REF.test(fields["credentialRef"]) ||
    !Number.isSafeInteger(fields["vaultVersion"]) || Number(fields["vaultVersion"]) < 1) {
    throw invalid("REMOTE_CHAT_KEY_REFERENCE_INVALID");
  }
  return { credentialRef: fields["credentialRef"], vaultVersion: Number(fields["vaultVersion"]) };
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw invalid("REMOTE_CHAT_ACCESS_REQUEST_INVALID");
  return value;
}

/** Only a value the gateway accepts is sent: 32 to 256 printable characters with no spaces. */
function gatewayKey(value: string): string {
  const key = value.trim();
  if (key.length < 32 || key.length > 256 || !/^[!-~]+$/u.test(key)) throw new Error("REMOTE_CHAT_KEY_INVALID");
  return key;
}

/** The bridge names a refused key and a missing local project; anything else means the gateway was not reached. */
function stopReason(error: unknown): RemoteChatAccessStopReason {
  const code = error instanceof Error ? error.message : "";
  if (code === "REMOTE_CHAT_ENROLLMENT_REFUSED") return "keyRefused";
  if (code === "REMOTE_CHAT_LOCAL_UNAVAILABLE") return "projectUnavailable";
  return "serverUnreachable";
}

function invalid(code: string): RemoteChatAccessError {
  return new RemoteChatAccessError(code, 400);
}
