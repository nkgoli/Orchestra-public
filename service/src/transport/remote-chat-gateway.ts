/** ADR-345 / remote-chat.v1.schema.json: same-origin, deny-by-default gateway with no durable content store. */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  parseRemoteChatEnrollmentRequest, parseRemoteChatPairingRequest,
  parseRemoteChatPollRequest, parseRemoteChatRequest, parseRemoteChatResultRequest,
  parseRemoteChatSessionRequest,
} from "@orchestra/schemas/wire/remote-chat";
import { RemoteChatRelay, RemoteChatRelayError } from "../application/index.js";
import type { RemoteChatRelayDependencies } from "../ports/index.js";
import { httpErrorEnvelope } from "./error-envelope.js";

const PREFIX = "/remote-chat/v1";
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

export interface RemoteChatGatewayOptions extends RemoteChatRelayDependencies {
  readonly publicOrigin: string;
  readonly allowInsecureLoopback?: boolean;
  /** Only deployment-owned enrollment authority may create computer credentials. */
  readonly authorizeEnrollment: (credential: string) => boolean;
  readonly loadAsset?: (pathname: string) => Promise<{ readonly contentType: string; readonly bytes: Uint8Array } | undefined>;
}

/** Build a separately hosted relay; it never uses local-service/provider credentials or executes work. */
export async function buildRemoteChatGateway(options: RemoteChatGatewayOptions): Promise<FastifyInstance> {
  const origin = gatewayOrigin(options.publicOrigin, options.allowInsecureLoopback === true);
  const relay = new RemoteChatRelay(options);
  // preClose revokes relay authority before Fastify destroys retained/aborted HTTP sockets.
  // Waiting for their keep-alive timeout can otherwise delay gateway shutdown for over a minute.
  const app = Fastify({ logger: false, trustProxy: false, forceCloseConnections: true,
    bodyLimit: 4 * 1024 * 1024, genReqId: () => options.ids.nextId() });
  app.addHook("preClose", async () => relay.close());

  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Pragma", "no-cache")
      .header("Content-Security-Policy", CSP).header("Referrer-Policy", "no-referrer")
      .header("X-Content-Type-Options", "nosniff").header("X-Frame-Options", "DENY")
      .header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), usb=()");
    const browserOrigin = request.headers.origin;
    if (request.method === "OPTIONS" || (browserOrigin !== undefined && browserOrigin !== origin) ||
      request.headers["sec-fetch-site"] === "cross-site") throw new RemoteChatRelayError(403, "BROWSER_ORIGIN_DENIED");
    const pathname = request.url.split("?", 1)[0]!;
    if (pathname.startsWith(PREFIX) && request.url.includes("?")) throw new RemoteChatRelayError(400, "REMOTE_CHAT_QUERY_DENIED");
    // Browser POSTs are tied to the served origin; non-browser pairing clients must also name it.
    if (pathname === `${PREFIX}/sessions` && request.method === "POST" && browserOrigin !== origin) {
      throw new RemoteChatRelayError(403, "BROWSER_ORIGIN_DENIED");
    }
    if (pathname === `${PREFIX}/computers` && request.method === "POST") {
      if (!options.authorizeEnrollment(bearer(request))) throw new RemoteChatRelayError(401, "AUTHENTICATION_REQUIRED");
    } else if (pathname.startsWith(`${PREFIX}/computers/`)) {
      const computerId = pathname.slice(`${PREFIX}/computers/`.length).split("/", 1)[0]!;
      relay.checkComputer(computerId, bearer(request));
    } else if (pathname === `${PREFIX}/requests` || pathname === `${PREFIX}/connection` ||
      (pathname === `${PREFIX}/sessions` && request.method === "DELETE")) {
      relay.connection(bearer(request));
    }
  });

  app.setErrorHandler((error, request, reply) => {
    const suppliedStatus = typeof error === "object" && error !== null && "statusCode" in error ? error.statusCode : undefined;
    const status = error instanceof RemoteChatRelayError ? error.status
      : typeof suppliedStatus === "number" && suppliedStatus >= 400 && suppliedStatus < 500 ? suppliedStatus : 500;
    const code = error instanceof RemoteChatRelayError ? error.code
      : status === 413 ? "REMOTE_CHAT_BODY_TOO_LARGE"
      : status < 500 ? "REMOTE_CHAT_INPUT_INVALID" : "REMOTE_CHAT_GATEWAY_FAILED";
    reply.code(status).type("application/problem+json")
      .send(httpErrorEnvelope(status, code, code, request.id, request.id));
  });
  app.setNotFoundHandler((request, reply) => reply.code(404).type("application/problem+json")
    .send(httpErrorEnvelope(404, "REMOTE_CHAT_ROUTE_DENIED", "Route unavailable", request.id, request.id)));

  app.post(`${PREFIX}/computers`, async request => relay.enroll(validate(() => parseRemoteChatEnrollmentRequest(request.body))));
  app.post<{ Params: { computerId: string } }>(`${PREFIX}/computers/:computerId/pairings`, async request => {
    const input = validate(() => parseRemoteChatPairingRequest(request.body));
    return relay.issuePairing(request.params.computerId, bearer(request), input.projectId);
  });
  app.post(`${PREFIX}/sessions`, async request => relay.redeem(validate(() => parseRemoteChatSessionRequest(request.body)).pairingToken));
  app.get(`${PREFIX}/connection`, async request => relay.connection(bearer(request)));
  app.delete(`${PREFIX}/sessions`, async request => { relay.revokeSession(bearer(request)); return { revoked: true }; });
  app.get<{ Params: { computerId: string } }>(`${PREFIX}/computers/:computerId/sessions`, async request => ({
    sessions: relay.sessions(request.params.computerId, bearer(request)),
  }));
  app.delete<{ Params: { computerId: string; sessionId: string } }>(`${PREFIX}/computers/:computerId/sessions/:sessionId`, async request => {
    relay.revokeComputerSession(request.params.computerId, bearer(request), request.params.sessionId); return { revoked: true };
  });
  app.delete<{ Params: { computerId: string } }>(`${PREFIX}/computers/:computerId`, async request => {
    relay.revokeComputer(request.params.computerId, bearer(request)); return { revoked: true };
  });
  app.post<{ Params: { computerId: string } }>(`${PREFIX}/computers/:computerId/poll`, async (request, reply) => {
    const input = validate(() => parseRemoteChatPollRequest(request.body));
    const lifetime = connectionLifetime(request, reply);
    try { return { requests: await relay.poll(request.params.computerId, bearer(request), input.connectionId, lifetime.signal) }; }
    finally { lifetime.dispose(); }
  });
  app.post<{ Params: { computerId: string } }>(`${PREFIX}/computers/:computerId/authorize`, async request => {
    const input = fields(request.body, ["connectionId", "sessionId", "requestId"]);
    return relay.authorize(request.params.computerId, bearer(request), text(input.connectionId), text(input.sessionId), text(input.requestId));
  });
  app.post<{ Params: { computerId: string } }>(`${PREFIX}/computers/:computerId/results`, async request => {
    const input = validate(() => parseRemoteChatResultRequest(request.body));
    relay.complete(request.params.computerId, bearer(request), input.connectionId, input.result);
    return { accepted: true };
  });
  app.post(`${PREFIX}/requests`, { bodyLimit: 256 * 1024 }, async (request, reply) => {
    const input = validate(() => parseRemoteChatRequest(request.body));
    const lifetime = connectionLifetime(request, reply);
    try { return await relay.submit(bearer(request), input, lifetime.signal); }
    finally { lifetime.dispose(); }
  });

  app.get("/*", async (request, reply) => {
    const pathname = request.url.split("?", 1)[0]!;
    const assetPath = pathname === "/" || pathname === "/chat.html" ? "/chat.html" : pathname;
    if (!/^\/(?:chat\.html|assets\/[A-Za-z0-9_.-]+\.(?:js|css|svg|png|jpg|jpeg|webp|woff|woff2|ico))$/u.test(assetPath)) {
      throw new RemoteChatRelayError(404, "REMOTE_CHAT_ROUTE_DENIED");
    }
    const asset = await options.loadAsset?.(assetPath);
    if (asset === undefined) throw new RemoteChatRelayError(404, "REMOTE_CHAT_ASSET_UNAVAILABLE");
    return reply.type(asset.contentType).send(Buffer.from(asset.bytes));
  });
  await app.ready();
  return app;
}

/** Parse only deployment-configured HTTPS origins; insecure development remains explicit and loopback-only. */
function gatewayOrigin(value: string, allowInsecureLoopback: boolean): string {
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    (url.protocol !== "https:" && !(allowInsecureLoopback && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw new Error("REMOTE_CHAT_ORIGIN_INVALID");
  }
  return url.origin;
}

/** Credentials never enter URLs, diagnostics or persistence. */
function bearer(request: FastifyRequest): string {
  const authorization = request.headers.authorization;
  const match = typeof authorization === "string" ? /^Bearer ([!-~]{32,256})$/u.exec(authorization) : undefined;
  if (match?.[1] === undefined) throw new RemoteChatRelayError(401, "AUTHENTICATION_REQUIRED");
  return match[1];
}

/** Map schema failures to a bounded refusal without reflecting invalid payloads or parser details. */
function validate<T>(parse: () => T): T {
  try { return parse(); } catch { throw new RemoteChatRelayError(400, "REMOTE_CHAT_INPUT_INVALID"); }
}
function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).some(key => !names.includes(key)) || names.some(key => !Object.hasOwn(value, key))) {
    throw new RemoteChatRelayError(400, "REMOTE_CHAT_INPUT_INVALID");
  }
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value)) throw new RemoteChatRelayError(400, "REMOTE_CHAT_INPUT_INVALID");
  return value;
}

/** Drop waiting work when either client disconnects; delivered mutation outcomes remain explicitly uncertain. */
function connectionLifetime(request: FastifyRequest, reply: FastifyReply): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const closed = () => { if (!reply.raw.writableEnded) abort(); };
  request.raw.once("aborted", abort); reply.raw.once("close", closed);
  if (request.raw.aborted) abort();
  return { signal: controller.signal, dispose() { request.raw.off("aborted", abort); reply.raw.off("close", closed); } };
}
