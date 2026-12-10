/** Serve an attempt-token-authenticated loopback bridge on the worker and queue requests for the origin’s encrypted polling lane. Pending requests and tokens are process-local; the proxy does not replay uncertain origin effects. */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

import type { RemoteAgentBackendRoute } from "../../ports/index.js";

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const ALLOWED_PATH = /^\/agent\/v1\/(?:task(?:\/validate)?|jira|updates|delivery-preview(?:\/(?:node|static|browser))?)$/u;

export interface RemoteBridgeRequest {
  readonly requestId: string;
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly contentType: string | null;
  readonly bodyBase64: string;
}

export interface RemoteBridgeResponse {
  readonly statusCode: number;
  readonly contentType: string;
  readonly bodyBase64: string;
}

interface PendingRequest {
  readonly route: RemoteAgentBackendRoute;
  readonly request: RemoteBridgeRequest;
  readonly resolve: (response: RemoteBridgeResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: NodeJS.Timeout;
}

interface AttemptBinding {
  readonly attemptId: string;
  readonly route: RemoteAgentBackendRoute;
  readonly token: string;
}

/**
 * Worker-local loopback facade for the normal Orchestra attempt bridge.
 *
 * The managed agent sees the same HTTP/MCP contract as a local agent. Requests
 * wait in memory until the authenticated origin polls them over the encrypted
 * remote lane. The origin URL and bearer token never cross to the worker.
 */
export class RemoteWorkerBridgeProxy {
  readonly #bindings = new Map<string, AttemptBinding>();
  readonly #tokens = new Map<string, AttemptBinding>();
  readonly #queued: PendingRequest[] = [];
  readonly #pending = new Map<string, PendingRequest>();
  readonly #pollWaiters: (() => void)[] = [];
  #server: Server | undefined;
  #port: number | undefined;

  /** Bind a loopback HTTP listener and translate rejected bridge requests into the fixed unavailable response. */
  async start(): Promise<void> {
    if (this.#server !== undefined) return;
    const server = createServer((request, response) => {
      void this.#serve(request).then(
        (result) => {
          response.statusCode = result.statusCode;
          response.setHeader("Content-Type", result.contentType);
          response.setHeader("Cache-Control", "no-store");
          response.end(Buffer.from(result.bodyBase64, "base64"));
        },
        () => {
          response.statusCode = 503;
          response.setHeader("Content-Type", "application/json");
          response.setHeader("Cache-Control", "no-store");
          response.end('{"error":{"code":"REMOTE_BRIDGE_UNAVAILABLE"}}');
        },
      );
    });
    await new Promise<void>((resolve, reject) => {

      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };

      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      await closeServer(server);
      throw new Error("REMOTE_BRIDGE_LISTENER_INVALID");
    }
    this.#server = server;
    this.#port = address.port;
  }

  /** Reuse a token only for the same attempt route, otherwise provision a new worker-local token after starting the listener. */
  async register(input: {
    readonly attemptId: string;
    readonly route: RemoteAgentBackendRoute;
  }): Promise<{ readonly url: string; readonly token: string }> {
    await this.start();
    const prior = this.#bindings.get(input.attemptId);
    if (prior !== undefined) {
      if (!sameRoute(prior.route, input.route)) {
        throw new Error("REMOTE_BRIDGE_ATTEMPT_ROUTE_CHANGED");
      }
      return { url: this.#url(), token: prior.token };
    }
    const token = randomBytes(32).toString("base64url");
    const binding: AttemptBinding = {
      attemptId: input.attemptId,
      route: structuredClone(input.route),
      token,
    };
    this.#bindings.set(input.attemptId, binding);
    this.#tokens.set(token, binding);
    return { url: this.#url(), token };
  }

  /** Supply only the worker-local bridge URL and exact registered attempt token to its runtime. */
  environment(attemptId: string): Readonly<Record<string, string>> {
    const binding = this.#bindings.get(attemptId);
    if (binding === undefined) throw new Error("REMOTE_BRIDGE_ATTEMPT_NOT_REGISTERED");
    return {
      ORCHESTRA_AGENT_BRIDGE_URL: this.#url(),
      ORCHESTRA_AGENT_BRIDGE_TOKEN: binding.token,
    };
  }

  /** Take one queued request for the exact route, waiting at most 30 seconds for a queue wakeup when requested. */
  async poll(
    route: RemoteAgentBackendRoute,
    waitMs: number,
  ): Promise<RemoteBridgeRequest | null> {

    const take = (): RemoteBridgeRequest | null => {
      const index = this.#queued.findIndex((pending) => sameRoute(pending.route, route));
      if (index < 0) return null;
      return this.#queued.splice(index, 1)[0]!.request;
    };
    const ready = take();
    if (ready !== null || waitMs <= 0) return ready;
    await new Promise<void>((resolve) => {
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        const index = this.#pollWaiters.indexOf(wake);
        if (index >= 0) this.#pollWaiters.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(finish, Math.min(waitMs, 30_000));

      const wake = () => {
        clearTimeout(timer);
        finish();
      };
      this.#pollWaiters.push(wake);
    });
    return take();
  }

  /** Resolve a pending request only through its matching route and validated response, then cancel its timeout. */
  complete(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly requestId: string;
    readonly response: RemoteBridgeResponse;
  }): "completed" | "absent" {
    const pending = this.#pending.get(input.requestId);
    if (pending === undefined) return "absent";
    if (!sameRoute(pending.route, input.route)) {
      throw new Error("REMOTE_BRIDGE_RESPONSE_ROUTE_MISMATCH");
    }
    validateResponse(input.response);
    this.#pending.delete(input.requestId);
    clearTimeout(pending.timeout);
    pending.resolve(structuredClone(input.response));
    return "completed";
  }

  /**
   * Revokes every currently provisioned attempt without destroying the reusable
   * loopback listener. This is used by the human stop-sharing control so an old
   * pairing credential cannot leave a bridged request or agent turn alive.
   */
  revokeAll(): void {
    const error = new Error("REMOTE_BRIDGE_REVOKED");
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.#pending.clear();
    this.#queued.splice(0);
    for (const wake of this.#pollWaiters.splice(0)) wake();
    this.#bindings.clear();
    this.#tokens.clear();
  }

  /** Revokes one exact Attempt route while preserving unrelated remote work. */
  revoke(route: RemoteAgentBackendRoute): void {
    const error = new Error("REMOTE_BRIDGE_REVOKED");
    for (const [attemptId, binding] of this.#bindings) {
      if (!sameRoute(binding.route, route)) continue;
      this.#bindings.delete(attemptId);
      this.#tokens.delete(binding.token);
    }
    for (const [requestId, pending] of this.#pending) {
      if (!sameRoute(pending.route, route)) continue;
      clearTimeout(pending.timeout);
      this.#pending.delete(requestId);
      pending.reject(error);
    }
    for (let index = this.#queued.length - 1; index >= 0; index -= 1) {
      const pending = this.#queued[index]!;
      if (!sameRoute(pending.route, route)) continue;
      clearTimeout(pending.timeout);
      this.#queued.splice(index, 1);
      pending.reject(error);
    }
    for (const wake of this.#pollWaiters.splice(0)) wake();
  }

  /** Revoke all tokens and pending requests before closing and clearing the loopback listener. */
  async close(): Promise<void> {
    this.revokeAll();
    const server = this.#server;
    this.#server = undefined;
    this.#port = undefined;
    if (server !== undefined) await closeServer(server);
  }

  /** Validate the fixed method/path surface and attempt token, bound the body, then hold the request until origin completion or timeout. */
  async #serve(request: IncomingMessage): Promise<RemoteBridgeResponse> {
    const method = request.method;
    const path = request.url;
    if (
      (method !== "GET" && method !== "POST" && method !== "DELETE") ||
      path === undefined ||
      !ALLOWED_PATH.test(path)
    ) throw new Error("REMOTE_BRIDGE_REQUEST_INVALID");
    const authorization = request.headers.authorization;
    if (authorization === undefined || !authorization.startsWith("Bearer ")) {
      throw new Error("REMOTE_BRIDGE_AUTHENTICATION_REQUIRED");
    }
    const candidate = authorization.slice("Bearer ".length);
    const binding = [...this.#tokens.entries()].find(([token]) => safeEqual(token, candidate))?.[1];
    if (binding === undefined) throw new Error("REMOTE_BRIDGE_AUTHENTICATION_REQUIRED");
    const bytes = await readBounded(request);
    const requestId = `remote-bridge:${randomUUID()}`;
    const bridgeRequest: RemoteBridgeRequest = {
      requestId,
      method,
      path,
      contentType: request.headers["content-type"] ?? null,
      bodyBase64: bytes.toString("base64"),
    };
    return await new Promise<RemoteBridgeResponse>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(requestId);
        const index = this.#queued.findIndex(({ request: queued }) => queued.requestId === requestId);
        if (index >= 0) this.#queued.splice(index, 1);
        reject(new Error("REMOTE_BRIDGE_REQUEST_TIMEOUT"));
      }, REQUEST_TIMEOUT_MS);
      timeout.unref();
      const pending: PendingRequest = {
        route: structuredClone(binding.route),
        request: bridgeRequest,
        resolve,
        reject,
        timeout,
      };
      this.#pending.set(requestId, pending);
      this.#queued.push(pending);
      for (const wake of this.#pollWaiters.splice(0)) wake();
    });
  }

  /** Return the bound loopback address only while the proxy listener is available. */
  #url(): string {
    if (this.#port === undefined) throw new Error("REMOTE_BRIDGE_NOT_STARTED");
    return `http://127.0.0.1:${this.#port}`;
  }
}

/** Collect a request body up to two MiB and reject further bytes. */
async function readBounded(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    total += bytes.byteLength;
    if (total > MAX_REQUEST_BYTES) throw new Error("REMOTE_BRIDGE_REQUEST_BOUNDS");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/** Require a valid HTTP status, nonempty content type and canonical base64 response body. */
function validateResponse(response: RemoteBridgeResponse): void {
  if (
    !Number.isSafeInteger(response.statusCode) ||
    response.statusCode < 100 ||
    response.statusCode > 599 ||
    response.contentType.length === 0 ||
    Buffer.from(response.bodyBase64, "base64").toString("base64") !== response.bodyBase64
  ) throw new Error("REMOTE_BRIDGE_RESPONSE_INVALID");
}

/** Compare equal-length bearer bytes with the timing-safe primitive. */
function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/** Compare complete JSON-serialized route authority, including property order. */
function sameRoute(left: RemoteAgentBackendRoute, right: RemoteAgentBackendRoute): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Wait for the HTTP listener’s close callback and propagate close failures. */
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error));
  });
}
