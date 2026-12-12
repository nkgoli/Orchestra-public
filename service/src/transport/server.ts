/** Construct the authenticated loopback HTTP boundary, browser-origin allowlist and frozen error envelopes. Diagnostic records contain bounded metadata only. */
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type {
  IdGeneratorPort,
  OperationalDiagnosticsPort,
} from "../ports/index.js";
import type {
  AuthenticatedSubject,
  RequestAuthenticator,
} from "./auth.js";
import { httpErrorEnvelope } from "./error-envelope.js";

declare module "fastify" {
  interface FastifyRequest {
    orchestraAuth: AuthenticatedSubject;
    orchestraCorrelationId: string;
    orchestraDiagnosticId: string;
  }
}

export interface HttpServerDependencies {
  readonly authenticator: RequestAuthenticator;
  readonly requestIds: IdGeneratorPort;
  readonly correlationIds: IdGeneratorPort;
  /**
   * Exact first-party browser origins permitted to call this listener.
   *
   * Native/non-browser clients omit Origin. Browser callers are denied unless their
   * origin is explicitly named; wildcard loopback trust is never inferred.
   */
  readonly browserOrigins?: readonly string[];
  readonly bodyLimitBytes?: number;
  readonly diagnostics?: OperationalDiagnosticsPort;
  readonly registerRoutes?: (
    server: FastifyInstance,
  ) => Promise<void> | void;
}

export interface LocalListener {
  readonly host: "127.0.0.1";
  readonly port: number;
}

/** Install origin/authentication gates and safe error mapping before registering application routes. */
export async function buildHttpServer(
  dependencies: HttpServerDependencies,
): Promise<FastifyInstance> {
  const browserOrigins = new Set(dependencies.browserOrigins ?? []);
  const server = Fastify({
    bodyLimit: dependencies.bodyLimitBytes ?? 1024 * 1024,
    disableRequestLogging: true,
    genReqId: () => dependencies.requestIds.nextId(),
    logger: false,
    trustProxy: false,
  });
  server.decorateRequest("orchestraAuth");
  server.decorateRequest("orchestraCorrelationId", "");
  server.decorateRequest("orchestraDiagnosticId", "");

  server.addHook("onError", async (request, _reply, error) => {
    const diagnostics = dependencies.diagnostics;
    if (diagnostics === undefined) return;
    const mapped = mapTransportError(error);
    try {
      const receipt = await diagnostics.record({
        severity: "error",
        code: "HTTP_HANDLER_FAILED",
        reasonCode: mapped.code,
        stage: diagnosticErrorClass(error),
        subsystem: "http",
        requestId: request.id,
        correlationId: request.orchestraCorrelationId || request.id,
        routeId: request.routeOptions.url || "/unmatched",
        method: request.method,
        statusCode: mapped.status,
      });
      request.orchestraDiagnosticId = receipt.diagnosticId;
    } catch {
      // Diagnostics must never turn a handled request failure into a second failure.
    }
  });

  server.addHook("onResponse", (request, reply, done) => {
    const diagnostics = dependencies.diagnostics;
    const routineReadSucceeded =
      reply.statusCode < 400 &&
      (request.method === "GET" ||
        request.method === "HEAD" ||
        request.method === "OPTIONS");
    if (
      diagnostics !== undefined &&
      request.orchestraDiagnosticId === "" &&
      !routineReadSucceeded
    ) {
      void diagnostics
        .record({
          severity:
            reply.statusCode >= 500
              ? "error"
              : reply.statusCode >= 400
                ? "warning"
                : "info",
          code:
            reply.statusCode >= 500
              ? "HTTP_REQUEST_FAILED"
              : reply.statusCode >= 400
                ? "HTTP_REQUEST_REFUSED"
                : "HTTP_REQUEST_COMPLETED",
          subsystem: "http",
          requestId: request.id,
          correlationId: request.orchestraCorrelationId || request.id,
          routeId: request.routeOptions.url || "/unmatched",
          method: request.method,
          statusCode: reply.statusCode,
        })
        .catch(() => undefined);
    }
    done();
  });

  server.addHook("onRequest", async (request, reply) => {
    request.orchestraCorrelationId = dependencies.correlationIds.nextId();
    setAuthorityHeaders(request, reply);

    const origin = singleHeader(request.headers.origin);
    if (origin !== undefined) {
      if (!browserOrigins.has(origin) || !validPreflight(request)) {
        await reply
          .code(403)
          .type("application/problem+json")
          .send(
            httpErrorEnvelope(
              403,
              "BROWSER_ORIGIN_DENIED",
              "The browser origin is not permitted",
              request.id,
              request.orchestraCorrelationId,
            ),
          );
        return;
      }
      setBrowserOriginHeaders(reply, origin);
      if (request.method === "OPTIONS") {
        await reply.code(204).send();
        return;
      }
    } else if (request.method === "OPTIONS") {
      await reply
        .code(403)
        .type("application/problem+json")
        .send(
          httpErrorEnvelope(
            403,
            "BROWSER_ORIGIN_DENIED",
            "The browser origin is not permitted",
            request.id,
            request.orchestraCorrelationId,
          ),
        );
      return;
    }

    const localSession = singleHeader(request.headers["x-orchestra-session"]);
    const authorization = singleHeader(request.headers.authorization);
    const result = await dependencies.authenticator.authenticate({
      ...(request.routeOptions.url === undefined ? {} : { route: request.routeOptions.url }),
      ...(localSession === undefined
        ? {}
        : { localSessionHeader: localSession }),
      ...(authorization === undefined
        ? {}
        : { authorizationHeader: authorization }),
    });
    if (result.status !== "authenticated") {
      await reply
        .code(401)
        .type("application/problem+json")
        .send(
          httpErrorEnvelope(
            401,
            "AUTHENTICATION_REQUIRED",
            "Authentication is required",
            request.id,
            request.orchestraCorrelationId,
          ),
        );
      return;
    }
    request.orchestraAuth = result.subject;

    // Agent-attempt credentials are capability tokens for the deliberately small
    // bridge namespace. They must never become ambient service credentials for a
    // newly added human or administrative route (NFR-SEC-001, ADR-113).
    if (
      ((result.subject.method === "agentAttempt" || result.subject.method === "agentRead") &&
      !request.url.startsWith("/agent/v1/")) ||
      (result.subject.method === "agentRead" && !["/agent/v1/mcp/configuration", "/agent/v1/mcp/:connectionId",
        "/agent/v1/mcp/live/connections", "/agent/v1/mcp/live/:connectionId/tools"].includes(request.routeOptions.url ?? "") && (request.method !== "POST" || ![
        "/agent/v1/diagnostics/read_trace", "/agent/v1/diagnostics/investigate_failure", "/agent/v1/corpus/search", "/agent/v1/corpus/fetch",
        "/agent/v1/corpus/repository-reference", "/agent/v1/reports/read", "/agent/v1/diagrams/list", "/agent/v1/diagrams/read",
        "/agent/v1/designs/list", "/agent/v1/designs/read", "/agent/v1/designs/skill", "/agent/v1/engineering/skill",
        "/agent/v1/artifacts/list", "/agent/v1/artifacts/read",
      ].includes(request.url.split("?")[0]!)))
    ) {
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
  });

  server.setNotFoundHandler(async (request, reply) => {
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
  });

  server.setErrorHandler(async (error, request, reply) => {
    if (reply.sent) {
      return;
    }
    setAuthorityHeaders(request, reply);
    const mapped = mapTransportError(error);
    await reply
      .code(mapped.status)
      .type("application/problem+json")
      .send(
        httpErrorEnvelope(
          mapped.status,
          mapped.code,
          mapped.title,
          request.id,
          request.orchestraCorrelationId,
          request.orchestraDiagnosticId || undefined,
        ),
      );
  });

  await dependencies.registerRoutes?.(server);
  await server.ready();
  return server;
}

/** Retain only a bounded class label; exception messages and stacks are excluded from diagnostics. */
function diagnosticErrorClass(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    typeof error.name === "string" &&
    /^[A-Za-z][A-Za-z0-9]{0,63}$/u.test(error.name)
  ) {
    return error.name;
  }
  return "UnknownError";
}

/** Accept only the exact high-port coordinate supplied by supervised recovery. */
export function parseSupervisedRecoveryPort(
  value: string | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]{4,5}$/u.test(value)) {
    throw new Error("SIDECAR_RECOVERY_PORT_INVALID");
  }
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1_024 || port > 65_535) {
    throw new Error("SIDECAR_RECOVERY_PORT_INVALID");
  }
  return port;
}

/**
 * Binds only to IPv4 loopback TCP. Initial startup uses an OS-assigned port;
 * supervised recovery may reclaim only the exact previously negotiated high port.
 */
export async function listenLocal(
  server: FastifyInstance,
  supervisedRecoveryPort?: number,
): Promise<LocalListener> {
  if (
    supervisedRecoveryPort !== undefined &&
    (!Number.isSafeInteger(supervisedRecoveryPort) ||
      supervisedRecoveryPort < 1_024 ||
      supervisedRecoveryPort > 65_535)
  ) {
    throw new Error("SIDECAR_RECOVERY_PORT_INVALID");
  }
  try {
    await server.listen({
      host: "127.0.0.1",
      port: supervisedRecoveryPort ?? 0,
    });
  } catch (error) {
    if (supervisedRecoveryPort !== undefined) {
      throw new Error("SIDECAR_RECOVERY_PORT_UNAVAILABLE", { cause: error });
    }
    throw error;
  }
  const address = server.server.address();
  if (address === null || typeof address === "string") {
    await server.close();
    throw new Error("local listener did not return a TCP address");
  }
  if (address.address !== "127.0.0.1") {
    await server.close();
    throw new Error(`refusing non-loopback listener ${address.address}`);
  }
  return { host: "127.0.0.1", port: address.port };
}

/** Map known domain/transport failures to stable public status and reason codes; hide unexpected internals. */
function mapTransportError(
  error: unknown,
): { readonly status: number; readonly code: string; readonly title: string } {
  const code = property(error, "code");
  const statusCode = property(error, "statusCode");
  const orchestraReasonCode = safeReasonCode(
    property(error, "orchestraReasonCode"),
  );
  const name = property(error, "name");
  const message = property(error, "message");
  if (name === "ProjectGitWorkspaceError") {
    const reason = safeReasonCode(property(error, "reasonCode"));
    if (reason?.startsWith("PROJECT_GIT_")) return {
      status: reason === "PROJECT_GIT_UNAVAILABLE" ? 503 : 409,
      code: reason,
      title: "The requested project Git operation could not be completed",
    };
  }
  if (name === "ProjectRegistryNotFoundError") {
    return {
      status: 404,
      code: "RESOURCE_NOT_FOUND",
      title: "Resource not found",
    };
  }
  if (name === "ProjectRegistryConflictError") {
    return {
      status: 409,
      code: "STATE_CONFLICT",
      title: "The requested state has changed",
    };
  }
  if (name === "ProjectRegistryInvariantError") {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      title: "The request is invalid",
    };
  }
  if (name === "ProviderAccountNotFoundError") {
    return {
      status: 404,
      code: "RESOURCE_NOT_FOUND",
      title: "Resource not found",
    };
  }
  if (name === "ProviderAccountConflictError") {
    return {
      status: 409,
      code: "STATE_CONFLICT",
      title: "The requested state has changed",
    };
  }
  if (name === "ProviderAccountInvariantError") {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      title: "The request is invalid",
    };
  }
  if (name === "ProviderAccountDriverError") {
    return {
      status: 503,
      code: "CAPABILITY_UNAVAILABLE",
      title: "The requested capability is unavailable",
    };
  }
  if (
    name === "CollaborationServiceError" &&
    (message === "notFound" || message === "attachment not found")
  ) {
    return {
      status: 404,
      code: "RESOURCE_NOT_FOUND",
      title: "Resource not found",
    };
  }
  if (
    name === "CollaborationServiceError" &&
    (message === "message requires content or attachments" ||
      message === "invalid attachments")
  ) {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      title: "The request is invalid",
    };
  }
  if (name === "CollaborationServiceError" && message === "attachments unavailable") {
    return {
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      title: "The requested service is unavailable",
    };
  }
  if (
    name === "CollaborationServiceError" &&
    (message === "versionConflict" ||
      message === "idempotencyConflict" ||
      message === "stalePreview")
  ) {
    return {
      status: 409,
      code: "STATE_CONFLICT",
      title: "The requested state has changed",
    };
  }
  if (name === "ChannelInvariantError" && message === "version mismatch") {
    return {
      status: 409,
      code: "STATE_CONFLICT",
      title: "The requested state has changed",
    };
  }
  if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
    return {
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      title: "The request body exceeds the allowed size",
    };
  }
  if (statusCode === 404) {
    return {
      status: 404,
      code: "RESOURCE_NOT_FOUND",
      title: "Resource not found",
    };
  }
  if (statusCode === 413 && orchestraReasonCode === "OUTPUT_FILE_TOO_LARGE") {
    return { status: 413, code: orchestraReasonCode, title: "The file exceeds the preview size limit" };
  }
  if (statusCode === 415 && orchestraReasonCode === "OUTPUT_FILE_FORMAT_UNSUPPORTED") {
    return { status: 415, code: orchestraReasonCode, title: "The file format cannot be previewed" };
  }
  if (statusCode === 403 && orchestraReasonCode !== undefined) {
    return {
      status: 403,
      code: orchestraReasonCode,
      title: "The requested operation is not authorized for this agent role",
    };
  }
  if (statusCode === 409) {
    return {
      status: 409,
      code: orchestraReasonCode ?? "STATE_CONFLICT",
      title: "The requested state has changed",
    };
  }
  if (statusCode === 503) {
    return {
      status: 503,
      code: orchestraReasonCode ?? "CAPABILITY_UNAVAILABLE",
      title: "The requested capability is unavailable",
    };
  }
  if (statusCode === 400 && orchestraReasonCode !== undefined) {
    return {
      status: 400,
      code: orchestraReasonCode,
      title: "The request is invalid",
    };
  }
  if (
    typeof statusCode === "number" &&
    statusCode >= 400 &&
    statusCode < 500
  ) {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      title: "The request is invalid",
    };
  }
  return {
    status: 500,
    code: "INTERNAL_ERROR",
    title: "The request could not be completed",
  };
}

/** Allow only bounded uppercase machine codes into public failure envelopes. */
function safeReasonCode(value: unknown): string | undefined {
  return typeof value === "string" &&
      /^[A-Z][A-Z0-9_]{2,95}$/u.test(value)
    ? value
    : undefined;
}

/** Read an optional field from an unknown thrown value without assuming it is an Error. */
function property(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null && name in value
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

/** Return request correlation while disabling caching and MIME sniffing for authority-bearing responses. */
function setAuthorityHeaders(
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  reply.header("X-Request-Id", request.id);
  reply.header("X-Correlation-Id", request.orchestraCorrelationId);
  reply.header("Cache-Control", "no-store");
  reply.header("X-Content-Type-Options", "nosniff");
}

const ALLOWED_BROWSER_METHODS = new Set(["DELETE", "GET", "POST", "PUT"]);
const ALLOWED_BROWSER_HEADERS = new Set([
  "accept",
  "content-type",
  "idempotency-key",
  "x-orchestra-cockpit-sections",
  "x-orchestra-declared-media-type",
  "x-orchestra-file-name",
  "x-orchestra-idempotency-key",
  "x-orchestra-session",
]);

/** Admit only the explicit browser methods and headers used by the first-party client. */
function validPreflight(request: FastifyRequest): boolean {
  if (request.method !== "OPTIONS") return true;
  const requestedMethod = singleHeader(
    request.headers["access-control-request-method"],
  );
  if (
    requestedMethod === undefined ||
    !ALLOWED_BROWSER_METHODS.has(requestedMethod.toUpperCase())
  ) {
    return false;
  }
  const requestedHeaders = singleHeader(
    request.headers["access-control-request-headers"],
  );
  return requestedHeaders === undefined ||
    requestedHeaders
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .every((value) => ALLOWED_BROWSER_HEADERS.has(value));
}

/** Echo one already-approved origin; never widen the allowlist with a wildcard. */
function setBrowserOriginHeaders(
  reply: FastifyReply,
  origin: string,
): void {
  reply.header("Access-Control-Allow-Origin", origin);
  reply.header("Access-Control-Allow-Methods", "DELETE, GET, POST, PUT");
  reply.header(
    "Access-Control-Allow-Headers",
    "Accept, Content-Type, Idempotency-Key, X-Orchestra-Cockpit-Sections, X-Orchestra-Declared-Media-Type, " +
      "X-Orchestra-File-Name, X-Orchestra-Idempotency-Key, " +
      "X-Orchestra-Session",
  );
  reply.header("Access-Control-Max-Age", "600");
  reply.header("Vary", "Origin");
}

/** Reject ambiguous array-valued security headers rather than choosing one value. */
function singleHeader(
  value: string | readonly string[] | undefined,
): string | undefined {
  return typeof value === "string" ? value : undefined;
}
