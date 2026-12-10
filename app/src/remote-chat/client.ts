/** FR-REMOTE-010: same-origin gateway transport; never expose or accept a local service URL. */
import {
  parseRemoteChatBrowserResult, parseRemoteChatConnection, parseRemoteChatHistory,
  parseRemoteChatRequest, parseRemoteChatSession, parseRemoteChatSessionRequest,
  parseRemoteChatSnapshot,
  type RemoteChatConnection, type RemoteChatHistory, type RemoteChatOperation,
  type RemoteChatProjection, type RemoteChatSession,
} from "@orchestra/schemas/wire/remote-chat";
import { boundedJson } from "../client/live-cockpit.js";
import type { ChatImageGalleryEntry } from "@orchestra/schemas/wire";
import { assembleChatImage } from "../client/chat-images.js";

export type RemoteChatTarget = Omit<RemoteChatSession, "sessionToken">;
export type RemoteChatFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Bounded failure metadata, never a server body, network address or credential. */
export class RemoteChatFailure extends Error {
  constructor(readonly code: string, readonly uncertain = false, readonly requestId?: string) {
    super(code);
    this.name = "RemoteChatFailure";
  }
}

/** Keep the paired credential only in this instance and preserve every command's original identity. */
export class RemoteChatClient {
  #session: RemoteChatSession | undefined;
  #online = false;
  constructor(readonly fetchPort: RemoteChatFetch = globalThis.fetch.bind(globalThis),
    readonly newId: () => string = () => crypto.randomUUID(), readonly now: () => number = Date.now) {}

  get target(): RemoteChatTarget | undefined {
    if (this.#session === undefined) return undefined;
    const { sessionToken: _credential, ...target } = this.#session;
    return target;
  }

  /** Exchange one short-lived capability; session scope is authored only by the gateway. */
  async pair(pairingToken: string): Promise<RemoteChatTarget> {
    this.forget();
    const request = parseRemoteChatSessionRequest({ pairingToken });
    const response = await this.#fetch("/remote-chat/v1/sessions", {
      method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!response.ok) throw await refusal(response, "PAIRING_REFUSED");
    this.#session = parseRemoteChatSession(await boundedJson(response));
    if (this.#session.expiresAt <= this.now()) { this.forget(); throw new RemoteChatFailure("SESSION_EXPIRED"); }
    return this.target!;
  }

  /** Recheck presence and exact session scope before considering the computer available. */
  async connection(signal?: AbortSignal): Promise<RemoteChatConnection> {
    try {
      const response = await this.#fetch("/remote-chat/v1/connection", {
        method: "GET", headers: this.#headers(), signal,
      });
      if (!response.ok) throw await refusal(response, "CONNECTION_UNAVAILABLE");
      const connection = parseRemoteChatConnection(await boundedJson(response));
      const target = this.target!;
      if (connection.computerId !== target.computerId || connection.installationId !== target.installationId ||
        connection.projectId !== target.projectId || connection.expiresAt !== target.expiresAt) {
        throw new RemoteChatFailure("SESSION_SCOPE_MISMATCH");
      }
      if (!signal?.aborted) this.#online = connection.online && connection.expiresAt > this.now();
      return connection;
    } catch (error: unknown) { if (!signal?.aborted) this.#online = false; throw error; }
  }

  /** Replace presentation with authoritative main-chat state, including current decision fences. */
  async snapshot(signal?: AbortSignal): Promise<RemoteChatProjection> {
    try {
      const projection = parseRemoteChatSnapshot(await this.#request("snapshot", undefined, signal)).projection;
      if (projection.loadedProjectId !== this.target?.projectId || projection.scope.projectId !== this.target?.projectId) {
        throw new RemoteChatFailure("SESSION_SCOPE_MISMATCH");
      }
      return projection;
    } catch (error: unknown) { if (!signal?.aborted) this.#online = false; throw error; }
  }

  async history(before: string, signal?: AbortSignal): Promise<RemoteChatHistory> {
    return parseRemoteChatHistory(await this.#request("history", { before }, signal));
  }

  /** Fetch the selected generated image as read-only chunks in this exact paired session. */
  async loadImage(image: ChatImageGalleryEntry, signal?: AbortSignal): Promise<Blob> {
    if (!this.#online) throw new RemoteChatFailure("COMPUTER_OFFLINE");
    const session = this.#session;
    return assembleChatImage(image, async (offset, readSignal) => {
      if (this.#session !== session) throw new RemoteChatFailure("SESSION_SCOPE_MISMATCH");
      const chunk = await this.#request("image", { imageId: image.imageId, offset }, readSignal);
      if (this.#session !== session) throw new RemoteChatFailure("SESSION_SCOPE_MISMATCH");
      return chunk;
    }, signal);
  }

  /** Do not retry a mutation, including when its receipt is missing or malformed. */
  async command(operation: "send" | "question" | "decision" | "stop", payload: Record<string, unknown>): Promise<void> {
    if (!this.#online) throw new RemoteChatFailure("COMPUTER_OFFLINE");
    const idempotencyKey = this.newId();
    const body = await this.#request(operation, { ...payload, idempotencyKey });
    const receipt = typeof body === "object" && body !== null ? body as Record<string, unknown> : undefined;
    const valid = receipt?.accepted === true && (operation === "send"
      ? Number.isSafeInteger(receipt.channelVersion) && (receipt.channelVersion as number) > 0
      : operation === "question" ? typeof receipt.messageId === "string" && receipt.messageId.length > 0
      : operation === "decision" ? Number.isSafeInteger(receipt.version) && (receipt.version as number) > 0
      : validStopReceipt(receipt.control, payload));
    if (!valid) {
      this.#online = false;
      throw new RemoteChatFailure("REQUEST_OUTCOME_UNCERTAIN", true, idempotencyKey);
    }
  }

  /** Revoke this exact session when reachable, then discard local access regardless of the network result. */
  async disconnect(): Promise<void> {
    const headers = this.#headers();
    this.forget();
    const response = await this.#fetch("/remote-chat/v1/sessions", { method: "DELETE", headers });
    if (!response.ok) throw await refusal(response, "SESSION_REVOCATION_UNCONFIRMED");
  }

  markOffline(): void { this.#online = false; }
  forget(): void { this.#session = undefined; this.#online = false; }

  async #request(operation: RemoteChatOperation, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const mutation = operation !== "snapshot" && operation !== "history" && operation !== "image";
    const requestId = this.newId();
    const request = parseRemoteChatRequest({ requestId, operation, ...(payload === undefined ? {} : { payload }) });
    let response: Response;
    try {
      response = await this.#fetch("/remote-chat/v1/requests", {
        method: "POST", headers: this.#headers(), body: JSON.stringify(request), signal,
      });
    } catch (error: unknown) {
      if (signal?.aborted) throw error;
      this.#online = false;
      if (mutation) throw new RemoteChatFailure("REQUEST_OUTCOME_UNCERTAIN", true, requestId);
      throw new RemoteChatFailure("CONNECTION_UNAVAILABLE");
    }
    if (!response.ok) throw await refusal(response, "REQUEST_REFUSED", requestId, mutation);
    let result;
    try { result = parseRemoteChatBrowserResult(await boundedJson(response)); }
    catch { throw new RemoteChatFailure(mutation ? "REQUEST_OUTCOME_UNCERTAIN" : "RESPONSE_INVALID", mutation, requestId); }
    if (result.requestId !== requestId) throw new RemoteChatFailure("RESPONSE_ID_MISMATCH", mutation, requestId);
    if (result.status < 200 || result.status >= 300) {
      const code = safeCode(result.body) ?? "LOCAL_COMMAND_REFUSED";
      throw new RemoteChatFailure(code, mutation && result.status >= 500, requestId);
    }
    return result.body;
  }

  #headers(): Record<string, string> {
    if (this.#session === undefined) throw new RemoteChatFailure("SESSION_REQUIRED");
    if (this.#session.expiresAt <= this.now()) { this.forget(); throw new RemoteChatFailure("SESSION_EXPIRED"); }
    return { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${this.#session.sessionToken}` };
  }

  async #fetch(path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const relayAbort = () => controller.abort();
    init.signal?.addEventListener("abort", relayAbort, { once: true });
    if (init.signal?.aborted) controller.abort();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      return await this.fetchPort(path, { ...init, signal: controller.signal,
        mode: "same-origin", cache: "no-store", credentials: "omit", redirect: "error" });
    } finally {
      clearTimeout(timeout);
      init.signal?.removeEventListener("abort", relayAbort);
    }
  }
}

function safeCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,79}$/u.test(code) ? code : undefined;
}

function validStopReceipt(value: unknown, payload: Record<string, unknown>): boolean {
  if (typeof value !== "object" || value === null) return false;
  const control = value as Record<string, unknown>;
  return control.agentId === payload.agentId && control.agentAttemptId === payload.agentAttemptId &&
    control.version === payload.expectedVersion && control.state === "interruptRequested";
}

async function refusal(response: Response, fallback: string, requestId?: string, mutation = false): Promise<RemoteChatFailure> {
  let code: string | undefined;
  try { code = safeCode(await boundedJson(response)); } catch { /* Preserve only a stable generic refusal. */ }
  if (response.status === 401) code = "SESSION_UNAUTHORIZED";
  const uncertain = mutation && (code === "REQUEST_OUTCOME_UNCERTAIN" || response.status >= 500);
  return new RemoteChatFailure(code ?? fallback, uncertain, requestId);
}
