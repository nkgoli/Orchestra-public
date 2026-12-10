/** Retain safe correlation headers from failed loopback requests and distinguish connection loss from ordinary command rejection. */
import { ServiceReadTimeout } from "./service-read.js";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

/**
 * A content-free failure coordinate for one loopback request.
 *
 * Response bodies and URLs are intentionally absent. The IDs come from authenticated
 * response headers and let desktop.jsonl and sidecar.jsonl be joined without copying
 * prompts, messages, or project data into either log.
 */
export class ServiceRequestError extends Error {
  readonly status?: number;
  readonly requestId?: string;
  readonly correlationId?: string;
  readonly retryAfterMs?: number;

  /** Keep the HTTP status and validated request/correlation IDs while excluding response bodies and destinations. */
  constructor(
    code: string,
    response: Pick<Response, "headers"> & Partial<Pick<Response, "status">>,
  ) {
    super(code);
    this.name = "ServiceRequestError";
    if (response.status !== undefined) this.status = response.status;
    this.requestId = safeHeader(response.headers.get("x-request-id"));
    this.correlationId = safeHeader(
      response.headers.get("x-correlation-id"),
    );
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter !== null && /^\d{1,7}$/u.test(retryAfter)) {
      const milliseconds = Number(retryAfter) * 1_000;
      // setTimeout's signed 32-bit bound is a platform contract, not a request budget.
      if (milliseconds <= 2_147_483_647) this.retryAfterMs = milliseconds;
    }
  }
}

/** Wrap a response using a caller-selected stable code, never the server response body. */
export function serviceRequestFailure(
  response: Pick<Response, "headers"> & Partial<Pick<Response, "status">>,
  code: string,
): ServiceRequestError {
  return new ServiceRequestError(code, response);
}

/** Only transport loss or a replaced/unready service triggers bootstrap recovery. */
export function isServiceConnectionFailure(error: unknown): boolean {
  return error instanceof ServiceRequestError && [401, 502, 503, 504].includes(error.status ?? 0) ||
    error instanceof Error && ["PROJECT_REGISTRY_TRANSPORT_FAILED", "COCKPIT_TRANSPORT_FAILED", "COCKPIT_FEED_CLOSED"].includes(error.message);
}

/** Retry only idempotent reads refused temporarily by an otherwise reachable service; session recovery stays separate. */
export function isRetryableServiceReadFailure(error: unknown): error is ServiceRequestError {
  return error instanceof ServiceRequestError && [429, 500].includes(error.status ?? 0);
}

/** Project only bounded codes and typed request coordinates into the logging contract. */
export function diagnosticContext(error: unknown): {
  readonly reasonCode?: string;
  readonly requestId?: string;
  readonly correlationId?: string;
} {
  const reasonCode = safeCode(
    error instanceof ServiceReadTimeout ? error.reasonCode : typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : undefined,
  );
  if (!(error instanceof ServiceRequestError)) {
    return reasonCode === undefined ? {} : { reasonCode };
  }
  return {
    ...(reasonCode === undefined ? {} : { reasonCode }),
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    ...(error.correlationId === undefined
      ? {}
      : { correlationId: error.correlationId }),
  };
}

/** Drop absent, oversized or non-symbolic correlation headers. */
function safeHeader(value: string | null): string | undefined {
  return value !== null && SAFE_ID.test(value) ? value : undefined;
}

/** Accept only short uppercase diagnostic codes; arbitrary exception messages are omitted. */
function safeCode(value: string | undefined): string | undefined {
  return value !== undefined && /^[A-Z][A-Z0-9_]{2,63}$/.test(value)
    ? value
    : undefined;
}
