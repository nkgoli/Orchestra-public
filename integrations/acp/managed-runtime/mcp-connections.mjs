/** ADR-456: stable native tools reach the latest saved MCP catalog without changing the provider conversation. */
import { runtimeLimits } from "../runtime-host/runtime-limits.js";
import { createHash } from "node:crypto";

/** One authenticated bridge exchange; external calls are never retried or replayed here. */
export async function liveMcpToolResult(action, input = {}, options = {}) {
  const read = action !== "call";
  let sent = false;
  try {
    const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
    const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
    if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
    if (typeof options.runtimeSession !== "string" || !/^[a-f0-9]{32}$/u.test(options.runtimeSession)) throw new Error("MCP_SESSION_REQUIRED");
    if (!read && !(typeof options.requestId === "string" && options.requestId.length > 0 && options.requestId.length <= 128 ||
      typeof options.requestId === "number" && Number.isFinite(options.requestId))) throw new Error("MCP_REQUEST_INVALID");
    // A replacement host may reuse the native protocol counter. Keep its effect
    // receipt distinct while retaining an exact identity within this host.
    const requestId = read ? undefined : createHash("sha256").update(JSON.stringify([options.runtimeSession, typeof options.requestId, options.requestId])).digest("hex");
    const id = encodeURIComponent(input.connectionId ?? "");
    const path = action === "connections" ? "/agent/v1/mcp/live/connections"
      : `/agent/v1/mcp/live/${id}/${action === "tools" ? "tools" : "call"}${action === "tools" && input.cursor ? `?cursor=${encodeURIComponent(input.cursor)}` : ""}`;
    sent = true;
    const response = await (options.fetchImpl ?? fetch)(new URL(path, base), {
      method: read ? "GET" : "POST", redirect: "error", cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Orchestra-MCP-Runtime-Session": options.runtimeSession },
      ...(!read ? { body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method: "tools/call", revision: input.revision,
        params: { name: input.name, arguments: input.arguments ?? {} } }) } : {}),
      signal: options.signal ?? AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs),
    });
    const reader = response.body?.getReader(); const chunks = []; let bytes = 0;
    try {
      if (reader) while (true) { const { value, done } = await reader.read(); if (done) break; bytes += value.byteLength; if (bytes > runtimeLimits(options.environment).liveMcpResponseBytes) throw new Error("MCP_RESPONSE_LIMIT"); chunks.push(value); }
    } finally { await reader?.cancel().catch(() => undefined); }
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!response.ok) {
      const code = result.code ?? result.error?.code;
      return failure(typeof code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(code) ? code : "MCP_REQUEST_FAILED", read, response.status < 500);
    }
    return read ? { content: [{ type: "text", text: JSON.stringify(result) }] } : result;
  } catch (error) { return failure(error?.message === "MCP_RESPONSE_LIMIT" ? "MCP_RESPONSE_LIMIT" : "MCP_CONNECTION_UNAVAILABLE", read, !sent); }
}

function failure(code, read, rejected) {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ code,
    delivery: read || rejected ? "notDispatched" : "unknown",
    next: code === "MCP_CONNECTION_CHANGED" ? "Read mcp_tools again and use its current revision."
      : read ? "Retry this read when needed. Other MCP servers and project work remain available."
      : rejected ? "Correct this request using mcp_connections or mcp_tools before another call."
      : "The external call's outcome is unknown. Check its effects before deciding whether to call it again." }) }] };
}
