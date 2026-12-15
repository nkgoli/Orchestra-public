/** FR-RUNTIME-007/008/009: bounded retries before provider output is delivered. */
import { setTimeout as wait } from "node:timers/promises";
import { isOpenCodeProvider } from "./open-code-providers.js";

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const RETRY_CAUSE = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT",
  "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET", "ACP_RUNTIME_PROVIDER_UNAVAILABLE",
]);
const OTHER_CAUSE = new Set(["ENOTFOUND", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]);
const BACKOFF_MS = [500, 1500];
const MAX_RETRY_DELAY_MS = 5000;

/** The pinned OpenCode V2 session owns its transient inference retries.
 * Admission selects the owner, not a request header or provider response. */
export function providerRetryOwner(agent, method) {
  return method === "POST" && isOpenCodeProvider(agent) ? "opencode" : "orchestra";
}

/** Closed diagnostic facts only; provider bodies are forwarded by the caller. */
export function providerFailureDetails(error) {
  const code = Object.hasOwn(error ?? {}, "providerCauseCode") ? error.providerCauseCode : error?.cause?.code ?? error?.code;
  const aborted = error?.name === "AbortError" || code === "ABORT_ERR";
  const causeCode = aborted ? "ACP_RUNTIME_PROVIDER_ABORTED"
    : RETRY_CAUSE.has(code) || OTHER_CAUSE.has(code) ? code : undefined;
  return {
    retryable: !aborted && RETRY_CAUSE.has(causeCode),
    ...(causeCode === undefined ? {} : { causeCode }),
    attempts: error?.providerAttempts ?? 1,
  };
}

/** Unknown/local failures must not masquerade as retryable provider outages. */
export function providerFailureResponse(error) {
  const details = providerFailureDetails(error);
  const code = error?.code ?? error?.message;
  if (code === "TURN_LIMIT_EXCEEDED") return { status: 422, error: { code, retryable: false } };
  if (code === "TURN_ALREADY_COMPLETED") return { status: 409, error: { code, retryable: false } };
  if (["SHELL_TOOL_TIMEOUT", "MODEL_IDLE_TIMEOUT", "COMPACTION_TIMEOUT", "COMPACTION_FAILED", "PROVIDER_REQUEST_TOO_LARGE"].includes(code)) return { status: 409, error: { code, retryable: false, attempts: 0 } };
  if (code === "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE") {
    return { status: 413, error: { code, retryable: false, attempts: 0 } };
  }
  if (code === "ACP_RUNTIME_PROVIDER_ABORTED" || code === "ACP_RUNTIME_PROVIDER_REQUEST_ABORTED" || details.causeCode === "ACP_RUNTIME_PROVIDER_ABORTED") {
    return { status: 499, error: { code: "ACP_RUNTIME_PROVIDER_ABORTED", ...details, retryable: false } };
  }
  if (["ACP_RUNTIME_PROVIDER_BINDING_CHANGED", "ACP_RUNTIME_PROVIDER_BINDING_INVALID"].includes(code)) {
    return { status: 409, error: { code, retryable: false, attempts: 0 } };
  }
  return { status: details.retryable ? 503 : 424, error: {
    code: details.retryable ? "ACP_RUNTIME_PROVIDER_UNAVAILABLE" : "ACP_RUNTIME_PROVIDER_REQUEST_FAILED", ...details,
  } };
}

/** Respect bounded Retry-After values; return a long cooldown to the caller instead of shortening it or sleeping indefinitely. */
function retryDelay(response, attempt) {
  const backoff = Math.min(MAX_RETRY_DELAY_MS, attempt === 0 ? BACKOFF_MS[0] : BACKOFF_MS[1] * 2 ** (attempt - 1));
  const value = response.headers.get("retry-after");
  if (value === null) return backoff;
  const seconds = Number(value);
  const requested = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(requested)) return backoff;
  // A long provider cooldown is returned to the caller, never shortened.
  if (requested > MAX_RETRY_DELAY_MS) return undefined;
  return Math.max(backoff, requested);
}

/** Retry only this inference/catalog request, never an agent turn or MCP tool. */
export async function fetchProviderResponse(resolveRoute, request, signal, retryOwner = "orchestra", {
  customRequestRetries = 0, beforeRetry = async () => {}, waitForRetry = wait,
} = {}) {
  const retries = retryOwner === "opencode" ? 0 : BACKOFF_MS.length;
  let customRetries = 0;
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    // Admission failures are local fences, never provider outages or permission to retry.
    if (attempt > 0) await beforeRetry();
    signal.throwIfAborted();
    let upstream;
    let target;
    try {
      // Reattachment can replace a dead local adapter. The admitted provider kind
      // and exact model/request bytes remain unchanged across attempts.
      target = await resolveRoute();
      upstream = await fetch(new URL(request.path, target.baseUrl), {
        method: request.method,
        headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json",
          // The private adapter consumes this hint. Never relay it to Ollama or copy inbound model headers.
          ...(request.mediaProject && target.token && target.kind !== "ollama" ? { "X-Orchestra-Media-Project": "1" } : {}),
          ...(target.token === undefined ? {} : { Authorization: `Bearer ${target.token}` }) },
        ...(request.body === undefined ? {} : { body: request.body }), signal, redirect: "error",
      });
    } catch (error) {
      if (signal.aborted) throw error;
      const failure = providerFailureDetails(error);
      if (!failure.retryable || attempt >= retries) {
        throw Object.assign(new Error("ACP_RUNTIME_PROVIDER_UNAVAILABLE", { cause: error }), {
          code: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", providerAttempts: attempt + 1,
          providerCauseCode: failure.causeCode,
        });
      }
      await waitForRetry(BACKOFF_MS[attempt], undefined, { signal });
      continue;
    }
    // Only the native custom adapter marks an unidentified 400. Known invalid requests retain their detailed refusal.
    const nativeRetry = retryOwner === "opencode" && upstream.headers.get("x-should-retry") === "true";
    const customRetry = !nativeRetry && target.kind === "custom" && request.method === "POST" && upstream.status === 400 &&
      upstream.headers.get("x-orchestra-provider-retryable") === "true" && customRetries < customRequestRetries;
    if (upstream.headers.get("x-should-retry") === "false" ||
        !customRetry && (!RETRY_STATUS.has(upstream.status) || attempt >= retries)) return upstream;
    const delay = retryDelay(upstream, attempt);
    if (delay === undefined) return upstream;
    if (customRetry) customRetries += 1;
    await upstream.body?.cancel().catch(() => undefined);
    await waitForRetry(delay, undefined, { signal });
  }
}
