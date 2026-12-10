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
    const query = new URLSearchParams();
    if (input.cursor) query.set("cursor", input.cursor);
    if (input.component) query.set("component", input.component);
    const path = action === "connections" ? "/agent/v1/mcp/live/connections"
      : `/agent/v1/mcp/live/${id}/${action === "tools" ? "tools" : "call"}${action === "tools" && query.size ? `?${query}` : ""}`;
    sent = true;
    const response = await (options.fetchImpl ?? fetch)(new URL(path, base), {
      method: read ? "GET" : "POST", redirect: "error", cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Orchestra-MCP-Runtime-Session": options.runtimeSession },
      ...(!read ? { body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method: "tools/call", revision: input.revision,
        ...(input.component === undefined ? {} : { component: input.component }),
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
      const builtinStartupFailed = action === "call" && input.component !== undefined &&
        input.connectionId?.startsWith("bundled:") && response.headers.get("x-orchestra-mcp-delivery") === "notDispatched";
      return failure(typeof code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(code) ? code : "MCP_REQUEST_FAILED", read, response.status < 500 || builtinStartupFailed);
    }
    return read ? { content: [{ type: "text", text: JSON.stringify(result) }] } : result;
  } catch (error) { return failure(error?.message === "MCP_RESPONSE_LIMIT" ? "MCP_RESPONSE_LIMIT" : "MCP_CONNECTION_UNAVAILABLE", read, !sent); }
}

/** A cached built-in memory tool can outlive its provider selection. Only read the local catalog to direct the caller. */
export async function memoryComponentResult(result, options, canCall) {
  if (!result.isError || result.content[0]?.text !== "MCP_MEMORY_PROVIDER_SELECTED") return result;
  const listing = await liveMcpToolResult("connections", {}, options);
  const catalog = listing.isError ? {} : JSON.parse(listing.content[0].text);
  const connection = catalog?.connections?.find(entry => entry.components?.includes("memory"));
  const unavailable = catalog?.unavailableComponents?.some(entry => entry.component === "memory");
  let next = "Read mcp_connections to find the current memory provider.";
  if (unavailable) next = "The selected memory provider is unavailable. Re-enable it or choose another provider in Settings → MCP.";
  else if (connection) next = canCall
    ? "Use mcp_tools with this component and connectionId, then mcp_call with the selected tool's schema and revision."
    : "This session can inspect the provider with mcp_tools. Forward requests needing external execution to the project coordinator.";
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "MCP_MEMORY_PROVIDER_SELECTED",
    delivery: "notDispatched", component: "memory", ...(connection ? { connectionId: connection.id, revision: connection.revision } : {}), next }) }] };
}

function failure(code, read, rejected) {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ code,
    delivery: read || rejected ? "notDispatched" : "unknown",
    next: code === "MCP_COMPONENT_PROVIDER_CHANGED" ? "Read mcp_connections for the current component provider before listing or using its tools."
      : code === "MCP_CONNECTION_CHANGED" ? "Read mcp_tools again and use its current revision."
      : read ? "Retry this read when needed. Other MCP servers and project work remain available."
      : rejected ? "Correct this request using mcp_connections or mcp_tools before another call."
      : "The external call's outcome is unknown. Check its effects before deciding whether to call it again." }) }] };
}
