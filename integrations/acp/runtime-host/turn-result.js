/** Normalize adapter terminal outcomes without confusing loop exhaustion with completion; provider explanations remain bounded user-visible output, separate from diagnostics. */
import { providerFailureDetails } from "./provider-request-retry.js";

// ACPX exposes AUTH_REQUIRED as a detailCode. The JSON-RPC number
// alone is ambiguous, as some adapters use -32000 for unrelated failures.
const AUTH_CODES = new Set([
  "AUTH_REQUIRED", "AUTHENTICATION_REQUIRED", "AUTHENTICATION_FAILED", "LOGIN_REQUIRED", "SIGN_IN_REQUIRED",
  "CREDENTIALS_MISSING", "CREDENTIALS_EXPIRED", "MISSING_CREDENTIALS", "INVALID_CREDENTIALS",
  "INVALID_API_KEY", "API_KEY_INVALID", "API_KEY_MISSING", "PROVIDER_API_KEY_INVALID", "CUSTOM_MODEL_HTTP_401",
  "TOKEN_EXPIRED", "ACCESS_TOKEN_EXPIRED", "REFRESH_TOKEN_EXPIRED", "REFRESH_TOKEN_REUSED", "INVALID_GRANT",
]);

const PROVIDER_SIGN_IN_MESSAGES = [
  /\b(?:auth(?:entication)?|log[ -]?in|sign[ -]?in) (?:is )?required\b|\brequires? (?:sign[ -]?in|authentication)\b/iu,
  /\bnot (?:logged in|signed in|authenticated)\b|\bplease (?:run \/login|(?:log out and )?sign in again)\b/iu,
  /\b(?:credentials?|api[ _-]?key|(?:oauth |access |refresh )token|oauth session) (?:(?:is|are|has|have) )?(?:missing|expired|invalid|required|revoked)\b/iu,
  /\b(?:invalid|missing(?: or expired)?|expired) (?:credentials?|api[ _-]?key|(?:oauth |access |refresh )token)\b/iu,
  /\b(?:CUSTOM_MODEL_HTTP_401|API error:?\s*401|401 Unauthorized)\b/iu,
  /"(?:code|type)"\s*:\s*"(?:invalid_api_key|authentication_error|refresh_token_reused|token_expired)"/iu,
];

/** Check only terminal provider envelopes. Never treat a tool's access refusal,
 * a controller lease error or a network failure as a reason to replace an account. */
function providerSignInRequired(error) {
  if (typeof error.code === "string" && /^(?:MCP_|ACP_PERMISSION_|PERMISSION_|NATIVE_CREDENTIAL_|PROVIDER_PROXY_)/u.test(error.code)) return false;
  if (providerFailureDetails(error).causeCode !== undefined) return false;
  for (const detail of [error, error.acp, error.cause]) {
    if (!isRecord(detail)) continue;
    if ([detail.code, detail.detailCode, detail.data?.code].some(code =>
      typeof code === "string" && AUTH_CODES.has(code.toUpperCase()))) return true;
    if (detail.code === -32000 && (detail.data?.authRequired === true ||
        typeof detail.data?.methodId === "string" && detail.data.methodId.trim() ||
        Array.isArray(detail.data?.methods) && detail.data.methods.length > 0)) return true;
    for (const value of [detail.message, detail.data?.message, detail.data?.details]) {
      if (typeof value !== "string") continue;
      const message = value.slice(0, 4000);
      if (/\b(?:mcp|permission denied|tool permission|connection (?:failed|refused|reset)|network error|timed? ?out|timeout)\b/iu.test(message)) continue;
      if (PROVIDER_SIGN_IN_MESSAGES.some(pattern => pattern.test(message))) return true;
    }
  }
  return false;
}

/**
 * Reduces adapter-owned terminal results to Orchestra's closed vocabulary.
 * Bounded provider error detail travels only to user-visible output, never logs.
 */
export function normalizeTurnResult(value) {
  if (!isRecord(value)) return failed("ACP_RUNTIME_FAILURE", false);
  if (value.status === "completed") {
    if (isLoopExhaustionStopReason(value.stopReason)) {
      // The agent already spent its whole step budget. Replaying the same
      // instruction is the costliest way to fail again, so no layer may treat
      // exhaustion as a transient outcome (P10RETRYLOOP-01, ADR-253).
      return failed("TURN_LIMIT_EXCEEDED", false);
    }
    // ACPX reports every stop reason except `cancelled` as completed. A refusal
    // did not do the work; asking again for a report repeats the refusal (ADR-260).
    if (value.stopReason === "refusal") return failed("PROVIDER_REFUSED", false);
    return {
      status: "completed",
      ...safeStopReason(value.stopReason),
    };
  }
  if (value.status === "cancelled") {
    return {
      status: "cancelled",
      ...safeStopReason(value.stopReason),
    };
  }
  if (value.status !== "failed" || !isRecord(value.error)) {
    return failed("ACP_RUNTIME_FAILURE", false);
  }
  const code = normalizedFailureCode(value.error);
  return failed(
    code,
    code === "ACP_RUNTIME_FAILURE" && value.error.retryable === true,
    runtimeErrorMessage(value.error),
  );
}

/** Recognize reviewed step/turn/tool-loop budget stop reasons that mean the task did not complete. */
function isLoopExhaustionStopReason(value) {
  // `max_turn_requests` is the ACP schema's own name for this stop (ADR-260).
  return typeof value === "string" &&
    /^(?:max[_-]?(?:steps|turns|turn[_-]?requests)|(?:step|turn|tool[_-]?loop)[_-]?limit(?:[_-]?exceeded)?)$/iu
      .test(value);
}

/**
 * ADR-260: provider conditions recognized from the adapter's error text, checked
 * before the generic configuration test so an overloaded or rate-limited
 * "model" is not reported as a configuration error. Every one is terminal after
 * a turn was admitted (ADR-253); the code only tells the decision owner why.
 */
const PROVIDER_CONDITIONS = [
  // Quota and billing exhaustion needs a human; it never clears by retrying.
  ["PROVIDER_QUOTA_EXHAUSTED", /insufficient[_ ]quota|quota (?:has been )?exceeded|exceeded your current quota|out of budget|billing[_ ](?:hard[_ ])?limit[_ ](?:(?:has been|was) )?(?:reached|exceeded)|credit balance is too low|usage limit reached|monthly usage limit|FreeUsageLimitError|GoUsageLimitError/iu],
  // The request no longer fits the model's context window. Rate-limit wording
  // ("too many tokens per minute") is excluded first.
  ["CONTEXT_WINDOW_EXCEEDED", /prompt (?:is )?too long|request_too_large|input is too long for requested model|exceeds the context window|maximum context length|context[_ ](?:window|length)[_ ]exceeded|context window exceeds limit|exceeded model token limit|longer than the model'?s context length|exceeds the available context size|greater than the context length|input token count.*exceeds the maximum|model_context_window_exceeded|exceeds (?:the )?maximum allowed input length/iu],
  // Provider load and throttling; a later retry may succeed, but only a decision owner schedules it.
  // The custom adapter's symbolic status needs its prefix because `_` is a word character.
  ["PROVIDER_RATE_LIMITED", /rate.?limit|too many requests|\b(?:CUSTOM_MODEL_HTTP_)?429\b|overloaded|high demand|resource.?exhausted/iu],
];

/** Recognize a provider condition from bounded error text, or undefined. */
function providerCondition(diagnostic) {
  const throttled = /rate.?limit|too many requests|\b(?:CUSTOM_MODEL_HTTP_)?429\b|per.?minute/iu.test(diagnostic);
  for (const [code, pattern] of PROVIDER_CONDITIONS) {
    if (code === "CONTEXT_WINDOW_EXCEEDED" && throttled) continue;
    if (pattern.test(diagnostic)) return code;
  }
  return undefined;
}

/** A provider can report an exhausted allowance as HTTP 429 without a reset time.
 * Match only its terminal message through known adapter wrappers. Keep any reset
 * text intact for the service to validate against the original event time. */
function exhaustedProviderWindow(error) {
  const message = runtimeErrorMessage(error);
  if (!message) return false;
  const reason = message.trim()
    .replace(/^(?:runtime error:\s*)?(?:internal error:\s*)?/iu, "")
    .replace(/^turn failed \(terminal 'failed', kind 'modelError'\):\s*/iu, "")
    .replace(/^api error 429(?: \[request_id=[\w-]{1,128}\])?:\s*/iu, "");
  return /^subscription quota exhausted\.?(?:\s+(?:your usage window resets at\b|\(rate_limit_error\)|the host marks this non-retryable\b).*)?$/iu.test(reason) ||
    /^you['’]ve hit your (?:session|usage|weekly) limit[.!]?(?:\s*·\s*resets\b.*)?$/iu.test(reason);
}

/** Prefer explicit cancellation/request-size codes, then classify adapter failure details into Orchestra's terminal vocabulary. */
export function normalizedFailureCode(error) {
  if (error.code === "PROVIDER_RATE_LIMITED") return exhaustedProviderWindow(error) ? "PROVIDER_QUOTA_EXHAUSTED" : error.code;
  if (["PROVIDER_QUOTA_EXHAUSTED", "PROVIDER_REFUSED", "TURN_TIMEOUT", "AUTHENTICATION_REQUIRED", "PERMISSION_DENIED"].includes(error.code)) return error.code;
  // These explicit protocol causes take precedence over words in provider prose.
  if (error.code === "SHELL_TOOL_TIMEOUT") return "SHELL_TOOL_TIMEOUT";
  if (["MODEL_IDLE_TIMEOUT", "COMPACTION_TIMEOUT", "COMPACTION_FAILED", "REPETITIVE_TOOL_LOOP"].includes(error.code)) return error.code;
  if (error.detailCode === "ContextOverflowError" || error.code === "CONTEXT_WINDOW_EXCEEDED") return "CONTEXT_WINDOW_EXCEEDED";
  if (error.code === "CANCELLED" || error.code === "ACP_RUNTIME_PROVIDER_ABORTED") return "CANCELLED";
  if (error.code === "TURN_LIMIT_EXCEEDED" || /\bTURN_LIMIT_EXCEEDED\b/u.test(error.message ?? "")) return "TURN_LIMIT_EXCEEDED";
  if (error.code === "PROVIDER_REQUEST_TOO_LARGE" || error.code === "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE" ||
      error.detailCode === "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE" ||
      /\bACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE\b/u.test(error.message ?? "")) return "PROVIDER_REQUEST_TOO_LARGE";
  // ADR-444: this closed symbol is emitted only by the bounded custom adapter's exact Beam rejection.
  // ACP adapters can wrap the provider's fixed error code in their error message.
  if (error.code === "PROVIDER_HISTORY_INVALID" || error.code === "CUSTOM_MODEL_REASONING_HISTORY_INVALID" ||
      error.detailCode === "CUSTOM_MODEL_REASONING_HISTORY_INVALID" ||
      typeof error.message === "string" && /\bCUSTOM_MODEL_REASONING_HISTORY_INVALID\b/u.test(error.message.slice(0, 4000)))
    return "PROVIDER_HISTORY_INVALID";
  const diagnostic = [error.code, error.detailCode, error.message]
    .filter((candidate) => typeof candidate === "string")
    .join(" ");
  // A reviewed provider-transport outage keeps its own retry policy (ADR-253).
  if (error.code === "ACP_RUNTIME_PROVIDER_UNAVAILABLE") return "ACP_RUNTIME_FAILURE";
  if (exhaustedProviderWindow(error)) return "PROVIDER_QUOTA_EXHAUSTED";
  const condition = providerCondition(diagnostic);
  if (condition !== undefined) return condition;
  // ADR-459: only a concrete model/client compatibility error warrants installed-runtime discovery.
  // This function receives adapter error envelopes, never assistant messages or tool output.
  if (error.code === "MODEL_UNSUPPORTED" || [error.code, error.detailCode, error.message, error.data?.message]
      .some(value => typeof value === "string" && /\b(?:model_not_found|unsupported_model|model_not_supported)\b|Claude Code [0-9.]+ does not support this model; version [0-9.]+ or newer is required|The '[A-Za-z0-9._:-]{1,128}' model is not supported when using Codex with a ChatGPT account\./iu.test(value.slice(0, 4000)))) {
    return "MODEL_UNSUPPORTED";
  }
  if (providerSignInRequired(error)) {
    return "AUTHENTICATION_REQUIRED";
  }
  if (/timeout|timed.?out/iu.test(diagnostic)) return "TURN_TIMEOUT";
  if (/cancel/iu.test(diagnostic)) return "CANCELLED";
  if (/permission|denied|not.?allowed/iu.test(diagnostic)) {
    return "PERMISSION_DENIED";
  }
  if (/model|reasoning|effort|config(?:uration)? option|preference/iu.test(diagnostic)) {
    return "CONFIGURATION_INVALID";
  }
  return "ACP_RUNTIME_FAILURE";
}

/**
 * Classify a failure thrown after a turn was admitted. The model may already
 * have consumed tokens, so an unknown cause is terminal; only a reviewed
 * provider-transport outage or transient MCP setup cause is retryable
 * (P10RETRYLOOP-01, ADR-253). Pre-turn command failures keep their own policy.
 */
export function turnFailureRetryable(error, code) {
  if (code.startsWith("MCP_")) return ["MCP_CONFIGURATION_UNAVAILABLE", "MCP_REQUEST_TIMEOUT"].includes(code);
  if (code !== "ACP_RUNTIME_FAILURE") return false;
  return error?.code === "ACP_RUNTIME_PROVIDER_UNAVAILABLE" || providerFailureDetails(error).retryable;
}

/** Build the terminal failure envelope with optional bounded display text supplied by the caller. */
function failed(code, retryable, message) {
  return { status: "failed", error: { code, retryable, ...(message === undefined ? {} : { message }) } };
}

/** Retain short symbolic stop reasons while excluding arbitrary adapter text. */
function safeStopReason(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,80}$/u.test(value)
    ? { stopReason: value }
    : {};
}

/** Require a non-null object before reading the terminal result or error shape. */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keep the provider's explanation as output; exclude arbitrary nested payloads. */
export function runtimeErrorMessage(error) {
  const candidates = [error?.cause?.data?.message, error?.cause?.message, error?.message];
  const message = candidates.find((value) => typeof value === "string" && value.trim().length > 0);
  if (message === undefined) return undefined;
  return message.slice(0, 4000)
    .replace(/(Bearer\s+)[^\s"']+/giu, "$1[redacted]")
    .replace(/((?:api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*)[^\s,;]+/giu, "$1[redacted]").slice(0, 4000);
}

/** FR-RUNTIME-003: provider errors are public execution output, not operational diagnostics. */
export function openRouterFailureMessage(error) {
  // The controller renders one execution-limit explanation with the proxy's
  // captured count/cap. A wrapped local 422 must not look like an upstream error.
  if (error && ["TURN_LIMIT_EXCEEDED", "PROVIDER_REQUEST_TOO_LARGE"].includes(normalizedFailureCode(error))) return undefined;
  if (typeof error?.message !== "string" || !error.message.trim()) return undefined;
  return error.message.replace(/Bearer\s+[^\s"']+/giu, "Bearer [redacted]")
    .replace(/sk-or-[A-Za-z0-9_-]+/gu, "[redacted]").slice(0, 3900);
}
