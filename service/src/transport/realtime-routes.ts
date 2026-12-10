/** Authenticated project/run snapshots and committed-event SSE streams. Feed services own scope authorization and cursor validity; the transport bounds slow-client backpressure. */
import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  type CommittedFeedSession,
  type FeedScope,
  type FeedSessionFrame,
  type SnapshotService,
  encodeCommittedFrame,
  cockpitInvalidatedViews,
} from "../application/index.js";
import { httpErrorEnvelope } from "./error-envelope.js";
import { registerReadStreamShutdown } from "./read-stream-shutdown.js";

export interface RealtimeRouteOptions {
  readonly sessions: CommittedFeedSession;
  readonly snapshots: SnapshotService;
  readonly pageSize?: number;
  readonly backpressureTimeoutMs?: number;
}

const FILTER_HASH = "unfiltered-v1";

/** Pair each project/run event stream with a snapshot endpoint for cursor recovery. */
export function registerRealtimeRoutes(
  server: FastifyInstance,
  options: RealtimeRouteOptions,
): void {
  const trackReadStream = registerReadStreamShutdown(server);
  server.get("/projects/:projectId/events", async (request, reply) => {
    const browserOrigin = validatedBrowserOrigin(
      reply.getHeader("Access-Control-Allow-Origin"),
    );
    const cursor = queryCursor(request);
    const scope: FeedScope = {
      kind: "project",
      resourceId: resourceId(request, "projectId"),
    };
    if (!trackReadStream(reply.raw)) return;
    reply.hijack();
    await streamFeed(
      request,
      reply.raw,
      browserOrigin,
      options,
      scope,
      cursor,
    );
  });
  server.get("/runs/:runId/events", async (request, reply) => {
    const browserOrigin = validatedBrowserOrigin(
      reply.getHeader("Access-Control-Allow-Origin"),
    );
    const cursor = queryCursor(request);
    const scope: FeedScope = {
      kind: "run",
      resourceId: resourceId(request, "runId"),
    };
    if (!trackReadStream(reply.raw)) return;
    reply.hijack();
    await streamFeed(
      request,
      reply.raw,
      browserOrigin,
      options,
      scope,
      cursor,
    );
  });
  server.get("/projects/:projectId/snapshot", async (request, reply) => {
    const scope: FeedScope = {
      kind: "project",
      resourceId: resourceId(request, "projectId"),
    };
    const snapshot = await options.snapshots.read({
      tenantId: request.orchestraAuth.tenantId,
      subjectId: request.orchestraAuth.subjectId,
      scope,
      filterHash: FILTER_HASH,
    });
    if (snapshot === undefined) {
      await reply
        .code(404)
        .type("application/problem+json")
        .send(
          httpErrorEnvelope(
            404,
            "RESOURCE_NOT_FOUND",
            "Resource not found",
            request.id,
            request.orchestraCorrelationId,
          ),
        );
      return;
    }
    await reply.send({
      requestId: request.id,
      correlationId: request.orchestraCorrelationId,
      resource: { type: scope.kind, id: scope.resourceId },
      version: snapshot.version,
      cursor: snapshot.cursor,
      projection: snapshot.projection,
    });
  });
  server.get("/runs/:runId/snapshot", async (request, reply) => {
    const scope: FeedScope = {
      kind: "run",
      resourceId: resourceId(request, "runId"),
    };
    const snapshot = await options.snapshots.read({
      tenantId: request.orchestraAuth.tenantId,
      subjectId: request.orchestraAuth.subjectId,
      scope,
      filterHash: FILTER_HASH,
    });
    if (snapshot === undefined) {
      await reply
        .code(404)
        .type("application/problem+json")
        .send(
          httpErrorEnvelope(
            404,
            "RESOURCE_NOT_FOUND",
            "Resource not found",
            request.id,
            request.orchestraCorrelationId,
          ),
        );
      return;
    }
    await reply.send({
      requestId: request.id,
      correlationId: request.orchestraCorrelationId,
      resource: { type: scope.kind, id: scope.resourceId },
      version: snapshot.version,
      cursor: snapshot.cursor,
      projection: snapshot.projection,
    });
  });
}

/** Own the hijacked response, pass caller/scope to the feed service and stop streaming when the client closes or stops draining. */
async function streamFeed(
  request: FastifyRequest,
  response: ServerResponse,
  browserOrigin: string | undefined,
  options: RealtimeRouteOptions,
  scope: FeedScope,
  cursor: string | undefined,
): Promise<void> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  response.once("close", stop);
  let headersWritten = false;

  try {
    response.writeHead(200, {
    ...(browserOrigin === undefined
      ? {}
      : {
          "Access-Control-Allow-Origin": browserOrigin,
          "Access-Control-Allow-Methods": "GET, POST",
          "Access-Control-Allow-Headers":
            "Accept, Content-Type, X-Orchestra-Session",
          "Access-Control-Max-Age": "600",
          Vary: "Origin",
        }),
    "Cache-Control": "no-store",
    "Content-Type": "text/event-stream; charset=utf-8",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
    "X-Correlation-Id": request.orchestraCorrelationId,
    "X-Request-Id": request.id,
    });
    headersWritten = true;
    const stream = options.sessions.stream({
      tenantId: request.orchestraAuth.tenantId,
      subjectId: request.orchestraAuth.subjectId,
      scope,
      filterHash: FILTER_HASH,
      snapshotUrl:
        scope.kind === "project"
          ? `/projects/${encodeURIComponent(scope.resourceId)}/snapshot`
          : `/runs/${encodeURIComponent(scope.resourceId)}/snapshot`,
      ...(cursor === undefined ? {} : { cursor }),
      pageSize: options.pageSize ?? 100,
      signal: abort.signal,
    });
    for await (const frame of stream) {
      const accepted = await writeBounded(
        response,
        encodeSessionFrame(frame, scope.kind === "project" && (request.query as Record<string, unknown>)["view"] === "cockpit-v1"),
        options.backpressureTimeoutMs ?? 5_000,
      );
      if (!accepted) {
        abort.abort();
        break;
      }
    }
  } finally {
    response.off("close", stop);
    abort.abort();
    if (!headersWritten) {
      response.destroy();
    } else if (!response.writableEnded) {
      response.end();
    }
  }
}

/** Reuse only the origin header already admitted by the server hook; this function does not authorize origins. */
function validatedBrowserOrigin(
  value: string | number | string[] | undefined,
): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Encode committed records or compact cockpit invalidations while retaining heartbeat and recovery frame semantics. */
function encodeSessionFrame(frame: FeedSessionFrame, cockpit = false): Uint8Array {
  if (frame.event === "committed") {
    if (cockpit) return Buffer.from(`event: cockpit_invalidated\nid: ${frame.id}\ndata: ${JSON.stringify({ version: 1, views: cockpitInvalidatedViews(frame.data.aggregate.type) })}\n\n`, "utf8");
    return encodeCommittedFrame(frame);
  }
  if (frame.event === "heartbeat") {
    return Buffer.from(": heartbeat\n\n", "utf8");
  }
  if (frame.event === "projection_invalidated") {
    return Buffer.from("event: projection_invalidated\ndata: {}\n\n", "utf8");
  }
  return Buffer.from(
    `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`,
    "utf8",
  );
}

/** Wait for drain only when Node’s write buffer is full; close or timeout ends the stream instead of accumulating an unbounded queue. */
async function writeBounded(
  response: ServerResponse,
  bytes: Uint8Array,
  timeoutMs: number,
): Promise<boolean> {
  if (response.destroyed || response.writableEnded) {
    return false;
  }
  if (response.write(bytes)) {
    return true;
  }
  return await new Promise<boolean>((resolve) => {
    let settled = false;

    /** Settle backpressure once and remove both listeners and the timer whichever event wins. */
    const finish = (accepted: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      response.off("drain", onDrain);
      response.off("close", onClose);
      resolve(accepted);
    };

    /** Allow the producer to continue after the response buffer drains. */
    const onDrain = (): void => finish(true);

    /** Stop the producer when the response closes while awaiting drain. */
    const onClose = (): void => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    response.once("drain", onDrain);
    response.once("close", onClose);
  });
}

/** Bound the optional resume token; the feed service authenticates and interprets its contents. */
function queryCursor(request: FastifyRequest): string | undefined {
  const query = request.query;
  if (typeof query !== "object" || query === null || !("after" in query)) {
    return undefined;
  }

  const after = (query as Record<string, unknown>).after;
  if (after === undefined) {
    return undefined;
  }
  if (typeof after !== "string" || after.length === 0 || after.length > 8_192) {
    throw invalidRequest();
  }
  return after;
}

/** Require a bounded route resource ID before constructing the feed scope. */
function resourceId(request: FastifyRequest, name: string): string {
  const params = request.params;
  const value =
    typeof params === "object" && params !== null
      ? (params as Record<string, unknown>)[name]
      : undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    throw invalidRequest();
  }
  return value;
}

/** Classify malformed realtime coordinates as a client request failure. */
function invalidRequest(): Error {
  return Object.assign(new Error("invalid realtime request"), {
    statusCode: 400,
  });
}
