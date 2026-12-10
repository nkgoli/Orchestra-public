/** Adapt corpus search, receipt-bound fetch and repository-reference verification to authenticated Task bridge requests. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

import { createHash } from "node:crypto";

/** Include refreshKey in operation identity but omit it from the query sent to the corpus search route. */
export async function searchProjectCorpus(input, options = {}) {
  const { refreshKey: _refreshKey, ...query } = input;
  return request("/agent/v1/corpus/search", {
    ...query,
    idempotencyKey: operationKey("search", input, options),
  }, options);
}

/** Fetch a selected search result using the caller’s receipt coordinates and deterministic operation identity. */
export async function fetchProjectCorpus(input, options = {}) {
  return request("/agent/v1/corpus/fetch", {
    ...input,
    idempotencyKey: operationKey("fetch", input, options),
  }, options);
}

/**
 * Resolve an exact pinned local Git revision/path/range under the current project grant.
 * The service discovers the blob when omitted; a supplied blobHash remains an integrity assertion.
 * The returned immutable citation carries its verified full blob hash, independently of checkout state or GitHub.
 */
export async function verifyProjectCorpusRepositoryReference(input, options = {}) {
  return request("/agent/v1/corpus/repository-reference", {
    ...input,
    idempotencyKey: operationKey("repository-reference", input, options),
  }, options);
}

/** Dispatch the requested corpus operation and return its JSON receipt or a bounded MCP error. */
export async function projectCorpusToolResult(operation, input, options = {}) {
  try {
    const result = operation === "search"
      ? await searchProjectCorpus(input, options)
      : operation === "repository-reference"
        ? await verifyProjectCorpusRepositoryReference(input, options)
        : await fetchProjectCorpus(input, options);
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
    };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: stableReasonCode(error) }],
    };
  }
}

/** Send one authenticated corpus request with a caller signal or default deadline; this adapter does not retry. */
async function request(path, body, options) {
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
  const response = await (options.fetchImpl ?? fetch)(new URL(path, base), {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
  });
  if (!response.ok) throw new Error(await responseFailure(response));
  return await response.json();
}

/** Bind a deterministic operation ID to the bridge endpoint, attempt token and canonically ordered input. */
function operationKey(operation, input, options) {
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL ?? "";
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN ?? "";
  return `corpus-${operation}-${createHash("sha256")
    .update(`${base}\u0000${token}\u0000${canonicalJson(input)}`, "utf8")
    .digest("hex").slice(0, 40)}`;
}

/** Serialize sorted object keys and ordered arrays, rejecting unsupported values and noninteger numbers. */
function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("PROJECT_CORPUS_COMMAND_INVALID");
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || value === undefined) throw new Error("PROJECT_CORPUS_COMMAND_INVALID");
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

/** Prefer a bounded typed response code and otherwise preserve the HTTP status. */
async function responseFailure(response) {
  try {
    const payload = await response.json();
    if (typeof payload?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code)) {
      return payload.code;
    }
  } catch {
    // Stable HTTP status remains sufficient.
  }
  return `AGENT_BRIDGE_HTTP_${response.status}`;
}

/** Pass through compact typed errors while replacing arbitrary exception messages with a corpus failure code. */
function stableReasonCode(error) {
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,127}$/u.test(message) ? message : "PROJECT_CORPUS_FAILED";
}
