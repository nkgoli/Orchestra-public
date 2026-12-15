/** FR-RUNTIME-003/005/008: one loopback transport and resource owner for model providers. */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/** Carry an HTTP failure selected by the proxy or provider policy without coupling transport code to a provider SDK. */
export class ProviderHttpError extends Error {
  /** Retain the selected HTTP status, symbolic code and user-visible explanation. */
  constructor(readonly status: number, readonly code: string, message = code) { super(message); }
}
export interface ProviderHttpRoute {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs?: number;
  /** Provider protocol policy only; the core still owns streaming and cancellation. */
  readonly mapResponse?: (response: Response) => Promise<Response>;
}
export interface ProviderHttpProxyOptions {
  readonly routeToken: string;
  readonly parentPid?: number;
  readonly fetchImpl?: typeof fetch;
  readonly route: (method: string, path: string, body: string) => ProviderHttpRoute;
  readonly failure: (error: unknown) => { status: number; code: string; message: string };
}

/** Own one authenticated loopback listener, upstream cancellations and parent-process cleanup for an admitted provider route. */
export async function startProviderHttpProxy(options: ProviderHttpProxyOptions) {
  if (!/^provider-adapter-[0-9a-f-]{36}$/u.test(options.routeToken)) throw new Error("PROVIDER_ROUTE_TOKEN_INVALID");
  const active = new Set<AbortController>();
  const runs = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  let parentMonitor: ReturnType<typeof setInterval> | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
  const server = createServer((request, response) => {
    const run = handle(request, response).catch(error => {
      if (response.destroyed) return;
      const failure = error instanceof ProviderHttpError ? error : options.failure(error);
      jsonError(response, failure.status, failure.code, failure.message);
    });
    runs.add(run);
    void run.finally(() => runs.delete(run)).catch(() => undefined);
  });
  /** Authenticate before routing, attach disconnect cancellation and stream the provider result without transport-level replay. */
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const actual = Buffer.from(request.headers.authorization ?? ""), expected = Buffer.from(`Bearer ${options.routeToken}`);
    const authorized = actual.length === expected.length && timingSafeEqual(actual, expected) && !request.headers.origin;
    actual.fill(0); expected.fill(0);
    if (!authorized) throw new ProviderHttpError(401, "PROVIDER_PROXY_UNAUTHORIZED");
    if (request.method === "POST" && request.url === "/shutdown") {
      response.writeHead(204); response.end(); setImmediate(() => { void close(); }); return;
    }
    if (closing) throw new ProviderHttpError(503, "PROVIDER_PROXY_CLOSING");
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify({ status: "ready" })); return;
    }
    const controller = new AbortController(); active.add(controller);
    /** Abort upstream work when the requesting connection disappears before its response ends. */
    /** Tear down both ends of an in-progress response when the request is cancelled. */
  const cancel = () => { if (!response.writableEnded) controller.abort(); };
    response.once("close", cancel);
    request.once("aborted", cancel);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const body = await readBody(request);
      controller.signal.throwIfAborted();
      const route = options.route(request.method ?? "", request.url ?? "", body);
      timer = setTimeout(() => controller.abort(), route.timeoutMs ?? 24 * 60 * 60 * 1000);
      const upstream = await (options.fetchImpl ?? fetch)(route.url, {
        method: route.method, headers: route.headers, redirect: "error", signal: controller.signal,
        ...(route.body === undefined ? {} : { body: route.body }),
      });
      let mapped = upstream;
      try {
        if (route.mapResponse) mapped = await route.mapResponse(upstream);
        await streamResponse(mapped, response, controller.signal, providerRetryHeaders(upstream.headers));
      } catch (error) {
        if (!response.headersSent && error instanceof ProviderHttpError)
          for (const [name, value] of Object.entries(providerRetryHeaders(upstream.headers))) response.setHeader(name, value);
        throw error;
      } finally {
        if (!mapped.bodyUsed) await mapped.body?.cancel().catch(() => undefined);
        if (mapped !== upstream && !upstream.bodyUsed) await upstream.body?.cancel().catch(() => undefined);
      }
    } finally {
      clearTimeout(timer); active.delete(controller);
      response.off("close", cancel); request.off("aborted", cancel);
    }
  }
  /** Stop accepting work, abort active requests and wait for handlers before resolving the shared shutdown promise. */
  function close(): Promise<void> {
    return closing ??= (async () => {
      clearInterval(parentMonitor);
      for (const controller of active) controller.abort();
      const stopped = new Promise<void>(resolve => { server.close(() => resolve()); });
      server.closeAllConnections();
      await stopped;
      await Promise.allSettled([...runs]);
      resolveClosed();
    })();
  }
  server.requestTimeout = 0; server.headersTimeout = 30_000; server.keepAliveTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") { await close(); throw new Error("PROVIDER_LISTENER_FAILED"); }
  if (options.parentPid !== undefined) {
    parentMonitor = setInterval(() => {
      try { process.kill(options.parentPid!, 0); } catch { void close(); }
    }, 10_000);
    parentMonitor.unref();
  }
  return { processId: process.pid, baseUrl: `http://127.0.0.1:${address.port}/v1`, routeToken: options.routeToken, close, closed };
}

// Only the authenticated runtime host knows the private route token. Its per-turn
// hint is consumed locally and never copied into provider-specific route headers.
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_MEDIA_REQUEST_BYTES = 64 * 1024 * 1024;

/** Collect at most the request bound before allowing provider-specific parsing. */
async function readBody(request: IncomingMessage): Promise<string> {
  const limit = request.method === "POST" && request.url === "/v1/chat/completions" &&
    request.headers["x-orchestra-media-project"] === "1" ? MAX_MEDIA_REQUEST_BYTES : MAX_REQUEST_BYTES;
  const rejectSize = (): never => {
    request.resume();
    throw new ProviderHttpError(413, "PROVIDER_REQUEST_TOO_LARGE");
  };
  if (Number(request.headers["content-length"]) > limit) rejectSize();
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) rejectSize();
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

/** Decode and reject alternate model routing before any provider request is sent. */
export function exactModelPayload(body: string, model: string, reason: string, invalidReason = reason): Record<string, unknown> {
  let value: Record<string, unknown>;
  try { value = JSON.parse(body); } catch { throw new ProviderHttpError(400, invalidReason); }
  if (!value || Array.isArray(value) || value.model !== model || !Array.isArray(value.messages) || value.models !== undefined) {
    throw new ProviderHttpError(400, reason);
  }
  return value;
}

/** Forward status and bounded header choices, honor downstream backpressure and release the upstream reader. */
async function streamResponse(upstream: Response, downstream: ServerResponse, signal: AbortSignal, retryHeaders: Record<string, string>) {
  signal.throwIfAborted();
  if (downstream.destroyed) return;
  downstream.writeHead(upstream.status, {
    "Content-Type": upstream.headers.get("content-type") ?? "application/json", "Cache-Control": "no-store",
    ...retryHeaders,
    ...(upstream.headers.has("x-request-id") ? { "X-Request-Id": upstream.headers.get("x-request-id")! } : {}),
    // Internal native-adapter classification, restricted to two fixed values; no provider prose crosses this header.
    ...(["true", "false"].includes(upstream.headers.get("x-orchestra-provider-retryable") ?? "")
      ? { "X-Orchestra-Provider-Retryable": upstream.headers.get("x-orchestra-provider-retryable")! } : {}),
  });
  if (!upstream.body) { downstream.end(); return; }
  const reader = upstream.body.getReader();
  const cancel = () => { downstream.destroy(); void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done || downstream.destroyed) break;
      if (!downstream.write(value)) await new Promise<void>(resolve => {
        /** Release the backpressure wait on drain or disconnect, removing both listeners. */
        const finish = () => { downstream.off("drain", finish); downstream.off("close", finish); resolve(); };
        downstream.once("drain", finish); downstream.once("close", finish);
        if (downstream.destroyed) finish();
      });
    }
    if (!downstream.destroyed) downstream.end();
  } finally { signal.removeEventListener("abort", cancel); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

/** Retain only provider retry control, never arbitrary upstream header content. */
export function providerRetryHeaders(source: Headers): Record<string, string> {
  const headers: Record<string, string> = {};
  const retry = source.get("x-should-retry"), after = source.get("retry-after");
  if (retry === "true" || retry === "false") headers["x-should-retry"] = retry;
  if (after !== null && after.length <= 64 && (
    /^\d{1,16}$/u.test(after) && Number.isSafeInteger(Number(after)) ||
    /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(after) && new Date(after).toUTCString() === after
  )) headers["retry-after"] = after;
  return headers;
}

/** Read a bounded private input, normalize its bearer prefix and clear temporary byte buffers in every outcome. */
export async function readProviderSecret(input: NodeJS.ReadableStream, valid: (key: string) => boolean, reason: string): Promise<string> {
  const chunks: Buffer[] = []; let size = 0;
  try {
    for await (const chunk of input) {
      const bytes = Buffer.from(chunk); chunks.push(bytes); size += bytes.length;
      if (size > 4096) throw new Error(reason);
    }
    const joined = Buffer.concat(chunks);
    try {
      const value = joined.toString("utf8").trim().replace(/^Bearer\s+/iu, "").trim();
      if (!valid(value)) throw new Error(reason);
      return value;
    } finally { joined.fill(0); }
  } finally { for (const chunk of chunks) chunk.fill(0); }
}
/** Send a structured provider error before headers; after streaming starts, close instead of appending a second response. */
function jsonError(response: ServerResponse, status: number, code: string, message: string) {
  if (response.headersSent) { response.destroy(); return; }
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify({ error: { code, message } }));
}
