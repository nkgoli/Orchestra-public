/** ADR-368: authenticated loopback client for phone access. Responses are parsed by the shared wire contract; the client never derives a state. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { parseRemoteChatAccess, type RemoteChatAccessView, type RemoteChatKeyReference } from "@orchestra/schemas/wire/remote-chat-access";
import type { RemoteChatAccessClientPort } from "../core/remote-chat-access-port.js";
export type { RemoteChatAccessClientPort } from "../core/remote-chat-access-port.js";
import { ServiceRequestError } from "./service-request-error.js";

const REASON_CODE = /^[A-Z][A-Z0-9_]{1,127}$/u;

/** Loopback HTTP implementation of the phone access client. */
export class RemoteChatAccessClient implements RemoteChatAccessClientPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Retain the service bootstrap and injected HTTP implementation. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  load(signal?: AbortSignal): Promise<RemoteChatAccessView> {
    return this.#request("GET", "/remote-chat/access", undefined, signal);
  }

  saveSettings(expectedVersion: number, gatewayOrigin: string | null, key: RemoteChatKeyReference | null): Promise<RemoteChatAccessView> {
    return this.#request("PUT", "/remote-chat/access/settings", { expectedVersion, idempotencyKey: crypto.randomUUID(), gatewayOrigin, key });
  }

  turnOn(projectId: string): Promise<RemoteChatAccessView> {
    return this.#request("POST", "/remote-chat/access", { idempotencyKey: crypto.randomUUID(), projectId });
  }

  newCode(): Promise<RemoteChatAccessView> {
    return this.#request("POST", "/remote-chat/access/pairings");
  }

  disconnect(sessionId: string): Promise<RemoteChatAccessView> {
    return this.#request("DELETE", `/remote-chat/access/phones/${encodeURIComponent(sessionId)}`);
  }

  turnOff(): Promise<RemoteChatAccessView> {
    return this.#request("DELETE", "/remote-chat/access");
  }

  /** Send one authenticated request, refusing redirects and caching; a refusal keeps only the service's reason code. */
  async #request(method: "GET" | "PUT" | "POST" | "DELETE", path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<RemoteChatAccessView> {
    const replayKey = method === "GET" ? undefined : String(body?.["idempotencyKey"] ?? crypto.randomUUID());
    const response = await this.#fetch(new URL(path, this.#base), {
      method,
      headers: {
        Accept: "application/json",
        "X-Orchestra-Session": this.#session,
        ...(replayKey === undefined ? {} : { "Idempotency-Key": replayKey }),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) {
      const code = await response.json().then((value: unknown) => (value as { code?: unknown } | null)?.code, () => undefined);
      throw new ServiceRequestError(typeof code === "string" && REASON_CODE.test(code) ? code : "REMOTE_CHAT_ACCESS_REFUSED", response);
    }
    return parseRemoteChatAccess(await response.json());
  }
}
