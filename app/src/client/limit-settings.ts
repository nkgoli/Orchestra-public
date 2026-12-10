/** ADR-327/P10LIMITS-01: authenticated client for the human's adjustable limits. Responses are parsed by the shared wire contract; the client never derives a value. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { parseLimitSettings, type LimitSettingsView } from "@orchestra/schemas/wire/limits";
import type { LimitSettingsClientPort } from "../core/limit-settings-port.js";
export type { LimitSettingsClientPort } from "../core/limit-settings-port.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** Loopback HTTP implementation of the limit settings client. */
export class LimitSettingsClient implements LimitSettingsClientPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Retain the service bootstrap and injected HTTP implementation. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  async load(signal?: AbortSignal): Promise<LimitSettingsView> {
    return parseLimitSettings(await this.#request("GET", undefined, signal));
  }

  async save(expectedVersion: number, values: Readonly<Record<string, number | null>>): Promise<LimitSettingsView> {
    return parseLimitSettings(await this.#request("PUT", { expectedVersion, idempotencyKey: crypto.randomUUID(), values }));
  }

  /** Send one authenticated request, refusing redirects and caching. */
  async #request(method: "GET" | "PUT", body?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const response = await this.#fetch(new URL("/settings/limits", this.#base), {
      method,
      headers: {
        Accept: "application/json",
        "X-Orchestra-Session": this.#session,
        ...(body === undefined ? {} : { "Content-Type": "application/json", "Idempotency-Key": String(body["idempotencyKey"]) }),
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw serviceRequestFailure(response, "LIMIT_SETTINGS_REFUSED");
    return response.json();
  }
}
