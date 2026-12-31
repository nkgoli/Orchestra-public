// Exercises ACP turn-result parsing for completion, blocking, cancellation and malformed terminal evidence.
import assert from "node:assert/strict";
import test from "node:test";

import {
  normalizeTurnResult,
  normalizedFailureCode,
  openRouterFailureMessage,
  runtimeErrorMessage,
  turnFailureRetryable,
} from "../../integrations/acp/runtime-host/turn-result.js";

test("ADR-459/FR-RUNTIME-008: only concrete model/client compatibility errors target installed runtime checks", () => {
  for (const error of [{ code: "model_not_found" }, { detailCode: "unsupported_model" },
    { message: 'Internal error: {"error":{"code":"model_not_found"}}' },
    { message: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account." },
    { message: "API Error: 400 Claude Code 2.1.220 does not support this model; version 2.1.280 or newer is required." }]) {
    const result = normalizeTurnResult({ status: "failed", error: { ...error, retryable: true } });
    assert.equal(result.error.code, "MODEL_UNSUPPORTED");
    assert.equal(result.error.retryable, false, "discovery cannot replay an admitted model turn");
  }
  for (const error of [{ message: "model does not support tools" }, { message: "invalid reasoning effort" },
    { code: "PROVIDER_RATE_LIMITED" }, { code: "PROVIDER_QUOTA_EXHAUSTED" }, { code: "CONTEXT_WINDOW_EXCEEDED" },
    { message: "provider returned HTTP500" }, { message: "The model stopped responding" }]) {
    assert.notEqual(normalizedFailureCode(error), "MODEL_UNSUPPORTED");
  }
  for (const code of ["AUTHENTICATION_REQUIRED", "PERMISSION_DENIED", "CANCELLED", "SHELL_TOOL_TIMEOUT", "MODEL_IDLE_TIMEOUT",
    "CONTEXT_WINDOW_EXCEEDED", "PROVIDER_RATE_LIMITED", "PROVIDER_QUOTA_EXHAUSTED"]) {
    assert.equal(normalizedFailureCode({ code, message: 'Previous model_not_found error' }), code,
      "an authoritative unrelated failure cannot request a runtime update");
  }
});

test("P10REFLECTIONHISTORY-01/FR-RUNTIME-008: exact history failures remain terminal and distinct from configuration without overriding protocol causes", () => {
  const marker = "CUSTOM_MODEL_REASONING_HISTORY_INVALID";
  for (const error of [
    { code: marker }, { detailCode: marker }, { code: "PROVIDER_HISTORY_INVALID" },
    { message: `Internal error: Bad Request: {"error":{"code":"${marker}","message":"fixed rejection"}}` },
  ]) {
    assert.equal(normalizedFailureCode(error), "PROVIDER_HISTORY_INVALID");
    const result = normalizeTurnResult({ status: "failed", error: { ...error, retryable: true } });
    assert.equal(result.error.code, "PROVIDER_HISTORY_INVALID");
    assert.equal(result.error.retryable, false);
    assert.equal(turnFailureRetryable(error, result.error.code), false, "same-session inference is never replayed");
  }
  for (const code of ["CANCELLED", "SHELL_TOOL_TIMEOUT", "MODEL_IDLE_TIMEOUT", "COMPACTION_TIMEOUT", "COMPACTION_FAILED",
    "CONTEXT_WINDOW_EXCEEDED", "TURN_LIMIT_EXCEEDED", "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE"]) {
    assert.equal(normalizedFailureCode({ code, message: `Prior error: ${marker}` }),
      code === "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE" ? "PROVIDER_REQUEST_TOO_LARGE" : code,
      `${code} keeps priority over a wrapped history marker`);
  }
  for (const message of ["CUSTOM_MODEL_HTTP_400: Field: messages.reasoning_content.",
    `CUSTOM_MODEL_REASONING_HISTORY_INVALID_EXTRA`, `PREFIX_CUSTOM_MODEL_REASONING_HISTORY_INVALID`,
    `${"x".repeat(4000)} ${marker}`, "Missing required parameter: messages[1].reasoning_content"]) {
    assert.notEqual(normalizedFailureCode({ message }), "PROVIDER_HISTORY_INVALID",
      "unqualified prose, unrelated codes and text outside the bound never select fresh history");
  }
});

test("FR-RUNTIME-008: a confirmed account limit needs a decision even when no usable reset time was reported", () => {
  const weekly = "Internal error: You've hit your weekly limit \u00b7 resets Jan 4, 2027, 2pm (America/Los_Angeles)";
  const muse = "turn failed (terminal 'failed', kind 'modelError'): API error 429 [request_id=abc-123]: Subscription quota exhausted.";
  for (const error of [
    { message: weekly },
    { message: "Runtime error: " + weekly },
    { code: "PROVIDER_RATE_LIMITED", cause: { data: { message: weekly } } },
    { message: "Subscription quota exhausted" },
    { message: "Billing hard limit has been reached." },
    { message: "billing_hard_limit_reached" },
    { message: muse + " (rate_limit_error). The host marks this non-retryable" },
    { code: "PROVIDER_RATE_LIMITED", message: muse + " Your usage window resets at 2026-11-04T22:58:28Z." },
    { code: "PROVIDER_RATE_LIMITED", message: "You've hit your session limit" },
    { message: "Internal error: You’ve hit your session limit · resets 8pm" },
    { cause: { data: { message: "You've hit your usage limit." } } },
  ]) {
    const result = normalizeTurnResult({ status: "failed", error: { ...error, retryable: true } });
    assert.equal(result.error.code, "PROVIDER_QUOTA_EXHAUSTED");
    assert.equal(result.error.retryable, false);
    assert.equal(turnFailureRetryable(error, result.error.code), false);
    assert.equal(result.error.message, error.message ?? error.cause.data.message);
  }
  assert.deepEqual(normalizeTurnResult({ status: "completed", message: weekly }), { status: "completed" });
  for (const message of [
    "Previous error: " + weekly, "You've hit your weekly limit for requests per minute",
    "Warning: You've hit your session limit", "Previous error: Subscription quota exhausted.",
    "You've hit your session limit for requests per minute", "Too many tokens per minute", "API error 429: Busy",
    "Context window exceeded", "OAuth token expired", " ".repeat(4000) + muse,
  ]) assert.notEqual(normalizedFailureCode({ message }), "PROVIDER_QUOTA_EXHAUSTED", message);
  for (const code of ["AUTHENTICATION_REQUIRED", "PERMISSION_DENIED", "CANCELLED", "CONTEXT_WINDOW_EXCEEDED", "TURN_LIMIT_EXCEEDED"]) {
    assert.equal(normalizedFailureCode({ code, message: muse }), code);
    assert.equal(normalizedFailureCode({ code, message: weekly }), code);
  }
});

test("P10LIMITGUIDANCE-01/FR-RUNTIME-003/008: local request limits reach one controller explanation, not OpenRouter error prose", () => {
  const wrapped = { message: 'Internal error: Unprocessable Entity: {"error":{"code":"TURN_LIMIT_EXCEEDED","retryable":false}}' };
  assert.equal(openRouterFailureMessage(wrapped), undefined);
  assert.equal(openRouterFailureMessage({ code: "TURN_LIMIT_EXCEEDED", message: "execution stopped" }), undefined);
  const result = normalizeTurnResult({ status: "failed", error: { ...wrapped, retryable: true } });
  assert.equal(result.error.code, "TURN_LIMIT_EXCEEDED");
  assert.equal(result.error.retryable, false, "guidance never opens an automatic replay path");
  assert.equal(turnFailureRetryable(wrapped, result.error.code), false);
  assert.equal(openRouterFailureMessage({ message: "OpenRouter upstream unavailable: Bearer secret sk-or-private" }),
    "OpenRouter upstream unavailable: Bearer [redacted] [redacted]");
  assert.equal(openRouterFailureMessage({ code: "PROVIDER_RATE_LIMITED", message: "upstream rate limit reached" }),
    "upstream rate limit reached", "real upstream failures keep their explanation");
  assert.equal(openRouterFailureMessage({ message: "x".repeat(5_000) }).length, 3_900);
});

test("P8-33/FR-RUNTIME-005: ACP failures preserve provider explanations separately from bounded codes", () => {
  for (const code of ["CANCELLED", "ACP_RUNTIME_PROVIDER_ABORTED", "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE"]) {
    const result = normalizeTurnResult({ status: "failed", error: { code,
      message: "Prior provider error: authentication timeout", retryable: true } });
    assert.equal(result.error.code, code.includes("TOO_LARGE") ? "PROVIDER_REQUEST_TOO_LARGE" : "CANCELLED");
    assert.equal(result.error.retryable, false);
    assert.equal(result.error.message, "Prior provider error: authentication timeout");
  }
  assert.equal(normalizedFailureCode({ code: "SHELL_TOOL_TIMEOUT" }), "SHELL_TOOL_TIMEOUT");
  assert.equal(turnFailureRetryable({ code: "SHELL_TOOL_TIMEOUT" }, "SHELL_TOOL_TIMEOUT"), false);
  assert.equal(normalizeTurnResult({ status: "failed", error: { code: "SHELL_TOOL_TIMEOUT", retryable: true } }).error.retryable, false);
  assert.equal(normalizedFailureCode({ message: 'Internal error: {"code":"ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE"}' }), "PROVIDER_REQUEST_TOO_LARGE");
  assert.equal(normalizedFailureCode({ code: "PROVIDER_REQUEST_TOO_LARGE" }), "PROVIDER_REQUEST_TOO_LARGE");
  assert.equal(openRouterFailureMessage({ message: '{"code":"ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE"}' }), undefined);
  assert.notEqual(normalizedFailureCode({ message: "HTTP 413" }), "PROVIDER_REQUEST_TOO_LARGE");
  assert.deepEqual(
    normalizeTurnResult({ status: "completed", stopReason: "end_turn" }),
    { status: "completed", stopReason: "end_turn" },
  );
  assert.deepEqual(
    normalizeTurnResult({ status: "completed", stopReason: "max_steps" }),
    {
      status: "failed",
      error: { code: "TURN_LIMIT_EXCEEDED", retryable: false },
    },
  );
  assert.deepEqual(
    normalizeTurnResult({
      status: "failed",
      error: {
        code: "RUNTIME",
        message: "OAuth session expired and could not be refreshed",
      },
    }),
    {
      status: "failed",
      error: { code: "AUTHENTICATION_REQUIRED", retryable: false, message: "OAuth session expired and could not be refreshed" },
    },
  );
  assert.deepEqual(
    normalizeTurnResult({
      status: "failed",
      error: {
        code: "RUNTIME",
        message: "model does not support tools",
        retryable: true,
      },
    }),
    {
      status: "failed",
      error: { code: "CONFIGURATION_INVALID", retryable: false, message: "model does not support tools" },
    },
  );
});

test("P8-33/FR-RUNTIME-005: malformed ACP terminal results fail closed", () => {
  assert.equal(runtimeErrorMessage({ message: "Bearer secret-token api_key=secret" }), "Bearer [redacted] api_key=[redacted]");
  assert.equal(runtimeErrorMessage({ message: "x".repeat(9000) }).length, 4000);
  assert.equal(runtimeErrorMessage({ raw: { credential: "private" } }), undefined);
  assert.deepEqual(normalizeTurnResult({ status: "surprising" }), {
    status: "failed",
    error: { code: "ACP_RUNTIME_FAILURE", retryable: false },
  });
});

test("FR-RUNTIME-003/008: explicit provider sign-in failures survive ACP wrappers and never invite replay", () => {
  for (const failure of [
    { code: "RUNTIME", detailCode: "AUTH_REQUIRED" },
    { code: "AUTHENTICATION_FAILED" },
    { code: "LOGIN_REQUIRED" },
    { code: "CREDENTIALS_EXPIRED" },
    { code: "RUNTIME", acp: { code: -32000, data: { authRequired: true } } },
    { code: "RUNTIME", cause: { code: -32000, message: "Authentication required" } },
    { code: "RUNTIME", acp: { code: -32603, data: { message: "Missing or expired credentials" } } },
    { code: "RUNTIME", message: "Not logged in · Please run /login" },
    { message: "Session expired. Please run /login to sign in again." },
    { message: "Ollama cloud requires sign-in" },
    { message: "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again." },
    { message: "Provider credentials are missing or expired." },
    { message: "API Error: 401 Unauthorized" },
    { code: "RUNTIME", cause: { data: { details: "Not authenticated" } } },
    { code: "RUNTIME", detailCode: "missing_credentials" },
    { message: "Internal error: CUSTOM_MODEL_HTTP_401" },
    { message: 'Internal error: {"error":{"code":"invalid_api_key"}}' },
    { message: "Invalid API key. Please sign in again." },
  ]) {
    const result = normalizeTurnResult({ status: "failed", error: { ...failure, retryable: true } });
    assert.equal(result.error.code, "AUTHENTICATION_REQUIRED", JSON.stringify(failure));
    assert.equal(result.error.retryable, false);
    assert.equal(turnFailureRetryable(failure, result.error.code), false);
  }
  for (const failure of [
    { code: "PERMISSION_DENIED", message: "Authentication required" },
    { code: "MCP_AUTHENTICATION_FAILED", message: "Sign in required" },
    { message: "MCP server requires authentication" },
    { message: "Authorization denied. Permission required." },
    { message: "Tool permission denied. Login required to use this tool." },
    { message: "Your account is not authorized to use this model" },
    { message: "API Error: 403 Forbidden" },
    { message: "CUSTOM_MODEL_HTTP_403" },
    { code: "PROVIDER_PROXY_UNAUTHORIZED" },
    { code: "NATIVE_CREDENTIAL_BROKER_UNAVAILABLE" },
    { code: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", message: "Authentication required" },
    { code: "ECONNRESET", message: "Sign-in required" },
    { message: "OAuth token refresh timed out" },
    { message: "Authentication service unavailable" },
    { message: "Credential request failed due to a network error" },
    { code: -32000, message: "Internal server error" },
  ]) assert.notEqual(normalizedFailureCode(failure), "AUTHENTICATION_REQUIRED", JSON.stringify(failure));
});

test("P8-35/FR-RUNTIME-002: prompt-free session failures use the same bounded classifier", () => {
  assert.equal(
    normalizedFailureCode(
      Object.assign(new Error("Authentication is required before creating a session"), {
        name: "RequestError",
      }),
    ),
    "AUTHENTICATION_REQUIRED",
  );
  assert.equal(
    normalizedFailureCode(new Error("provider-specific session failure")),
    "ACP_RUNTIME_FAILURE",
  );
  assert.equal(
    normalizedFailureCode(new Error("Requested model configuration was not available")),
    "CONFIGURATION_INVALID",
  );
});

test("P10RETRYLOOP-01/ADR-253: admitted turn failures are terminal unless a reviewed provider outage caused them", () => {
  // Unknown causes may already have spent tokens; they must not invite replay.
  assert.equal(turnFailureRetryable(new Error("adapter crashed"), "ACP_RUNTIME_FAILURE"), false);
  assert.equal(turnFailureRetryable(new Error("timed out"), "TURN_TIMEOUT"), false);
  assert.equal(turnFailureRetryable({ code: "TURN_LIMIT_EXCEEDED" }, "TURN_LIMIT_EXCEEDED"), false);
  assert.equal(turnFailureRetryable({ code: "SESSION_NOT_FOUND" }, "SESSION_NOT_FOUND"), false);
  assert.equal(turnFailureRetryable({ code: "MCP_HTTP_NOT_SUPPORTED" }, "MCP_HTTP_NOT_SUPPORTED"), false);
  // Reviewed transport outages and transient MCP setup remain retryable.
  assert.equal(turnFailureRetryable({ code: "ACP_RUNTIME_PROVIDER_UNAVAILABLE" }, "ACP_RUNTIME_FAILURE"), true);
  assert.equal(turnFailureRetryable(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } }), "ACP_RUNTIME_FAILURE"), true);
  assert.equal(turnFailureRetryable({ code: "MCP_REQUEST_TIMEOUT" }, "MCP_REQUEST_TIMEOUT"), true);
});

test("ADR-260: ACP stop reasons that did not do the work are terminal failures, not completions", () => {
  assert.deepEqual(normalizeTurnResult({ status: "completed", stopReason: "max_turn_requests" }),
    { status: "failed", error: { code: "TURN_LIMIT_EXCEEDED", retryable: false } });
  assert.deepEqual(normalizeTurnResult({ status: "completed", stopReason: "refusal" }),
    { status: "failed", error: { code: "PROVIDER_REFUSED", retryable: false } });
  // An output-limit stop stays a completion; the executor bounds its report repair.
  assert.deepEqual(normalizeTurnResult({ status: "completed", stopReason: "max_tokens" }), { status: "completed", stopReason: "max_tokens" });
  assert.deepEqual(normalizeTurnResult({ status: "completed", stopReason: "end_turn" }), { status: "completed", stopReason: "end_turn" });
});

test("ADR-260: provider conditions are named before the generic model/configuration test", () => {
  const cases = [
    ["This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.", "CONTEXT_WINDOW_EXCEEDED"],
    ["prompt is too long: 215000 tokens > 200000 maximum", "CONTEXT_WINDOW_EXCEEDED"],
    ["Input token count exceeds the maximum number of tokens allowed", "CONTEXT_WINDOW_EXCEEDED"],
    ["That model is currently overloaded with other requests.", "PROVIDER_RATE_LIMITED"],
    ["Overloaded", "PROVIDER_RATE_LIMITED"],
    ["429 Too Many Requests: rate limit exceeded for model claude", "PROVIDER_RATE_LIMITED"],
    ["Internal error: CUSTOM_MODEL_HTTP_429", "PROVIDER_RATE_LIMITED"],
    ["CUSTOM_MODEL_HTTP_429: Input token count exceeds the maximum", "PROVIDER_RATE_LIMITED"],
    // Rate-limit wording about tokens is throttling, not a context overflow.
    ["Number of request tokens has exceeded your per-minute rate limit; too many tokens", "PROVIDER_RATE_LIMITED"],
    ["You exceeded your current quota, please check your plan and billing details.", "PROVIDER_QUOTA_EXHAUSTED"],
    ["Your credit balance is too low to access the API", "PROVIDER_QUOTA_EXHAUSTED"],
    ["CUSTOM_MODEL_HTTP_429: You exceeded your current quota", "PROVIDER_QUOTA_EXHAUSTED"],
    ["HTTP 429: Too many requests. See the billing page.", "PROVIDER_RATE_LIMITED"],
    ["Maximum context length exceeded. Check the billing settings.", "CONTEXT_WINDOW_EXCEEDED"],
    ["The model gpt-9 does not exist", "CONFIGURATION_INVALID"],
    ["OAuth token expired", "AUTHENTICATION_REQUIRED"],
  ];
  for (const [message, code] of cases) {
    const error = { message };
    assert.equal(normalizedFailureCode(error), code, message);
    assert.equal(turnFailureRetryable(error, code), false, `${message} is terminal after admission`);
    assert.equal(normalizeTurnResult({ status: "failed", error }).error.code, code);
  }
  for (const field of ["code", "detailCode"]) {
    const error = { [field]: "CUSTOM_MODEL_HTTP_429", retryable: true };
    assert.equal(normalizedFailureCode(error), "PROVIDER_RATE_LIMITED", field);
    assert.equal(normalizeTurnResult({ status: "failed", error }).error.retryable, false,
      "classification does not replay an admitted turn");
  }
  for (const message of ["CUSTOM_MODEL_HTTP_400", "CUSTOM_MODEL_HTTP_4290",
    "CUSTOM_MODEL_HTTP_429_EXTRA", "PREFIX_CUSTOM_MODEL_HTTP_429"]) {
    assert.notEqual(normalizedFailureCode({ message }), "PROVIDER_RATE_LIMITED",
      "only the exact custom adapter's 429 symbol indicates throttling");
  }
  assert.equal(normalizedFailureCode({ code: "CANCELLED", message: "CUSTOM_MODEL_HTTP_429" }), "CANCELLED");
  // A reviewed provider-transport outage keeps its own policy (ADR-253).
  for (const message of ["provider overloaded", "CUSTOM_MODEL_HTTP_429"]) {
    const outage = { code: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", message };
    assert.equal(normalizedFailureCode(outage), "ACP_RUNTIME_FAILURE");
    assert.equal(turnFailureRetryable(outage, "ACP_RUNTIME_FAILURE"), true);
  }
});
