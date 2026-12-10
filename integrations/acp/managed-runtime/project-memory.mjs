/** Write exact authored memory records and fetch saved reports through the current attempt’s authenticated bridge. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

import { createHash } from "node:crypto";

/** Read a saved report only when explicitly requested, with current project authorization. */
export async function projectReportReadToolResult(input, options = {}) {
  try {
    const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
    const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
    if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
    const response = await (options.fetchImpl ?? fetch)(new URL("/agent/v1/reports/read", base), {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ recordId: input.recordId }), signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
    });
    if (!response.ok) throw new Error(await responseFailure(response));
    return { content: [{ type: "text", text: JSON.stringify(await response.json()) }] };
  } catch (error) { return { isError: true, content: [{ type: "text", text: stableReasonCode(error) }] }; }
}

/** Write one exact agent-authored record through the attempt-bound loopback bridge. */
export async function writeProjectMemory(input, options = {}) {
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
  const command = {
    key: input.key,
    content: input.content,
    ...(input.expectedHeadVersion === undefined
      ? {}
      : { expectedHeadVersion: input.expectedHeadVersion }),
  };
  const idempotencyKey = `memory-write-${createHash("sha256")
    .update(`${base}\u0000${token}\u0000${canonicalJson(command)}`, "utf8")
    .digest("hex").slice(0, 40)}`;
  const response = await (options.fetchImpl ?? fetch)(
    new URL("/agent/v1/memory", base),
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...command, idempotencyKey }),
      signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
    },
  );
  if (!response.ok) throw new Error(await responseFailure(response));
  return await response.json();
}

/** Return the memory write receipt as MCP text or a bounded failure code. */
export async function projectMemoryWriteToolResult(input, options = {}) {
  try {
    const result = await writeProjectMemory(input, options);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: stableReasonCode(error) }],
    };
  }
}

/** Sort object members and omit undefined fields for memory-command identity; arrays and booleans are not supported by this serializer. */
function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value !== "object" || value === undefined || Array.isArray(value)) {
    throw new Error("PROJECT_MEMORY_COMMAND_INVALID");
  }
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

/** Use a bounded service rejection code when available, otherwise report the HTTP status. */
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

/** Preserve compact typed errors and hide arbitrary exception content behind the memory failure code. */
function stableReasonCode(error) {
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,127}$/u.test(message)
    ? message
    : "PROJECT_MEMORY_WRITE_FAILED";
}
