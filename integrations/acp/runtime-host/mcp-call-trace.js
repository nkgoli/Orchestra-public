/** Closed, content-free MCP stop observations. Diagnostic loss never changes execution or receipt custody. */
export const MCP_CALL_TRACE_HEADER = "X-Orchestra-Tool-Call-Id";
export const MCP_TRACE_CURSOR_HEADER = "X-Orchestra-MCP-Trace-After";
export const MCP_TRACE_REASONS = Object.freeze([
  "MANAGER_TOOL_STARTED", "MANAGER_TOOL_COMMAND_SUCCEEDED", "MANAGER_TOOL_COMMAND_REJECTED",
  "MANAGER_TOOL_OUTCOME_UNKNOWN", "MANAGER_TOOL_DEADLINE_EXCEEDED", "MANAGER_TOOL_PROTOCOL_CANCELLED",
  "MANAGER_TOOL_BRIDGE_UNAVAILABLE", "MANAGER_TOOL_CONNECTION_LOST", "MANAGER_TOOL_TRANSPORT_ERROR",
  "MCP_CALL_STARTED", "MCP_CALL_COMPLETED", "MCP_RESPONSE_DELIVERED", "MCP_CALL_FAILED", "MCP_PROTOCOL_CANCELLED",
  "MCP_CLIENT_DISCONNECTED", "MCP_TURN_STOPPED", "MCP_TURN_ENDED", "MCP_RUNTIME_SHUTDOWN", "MCP_CONTROLLER_UNAVAILABLE",
  "MCP_RECEIPT_DRAIN_TIMEOUT", "MCP_TRANSPORT_ERROR",
  "ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE", "ACP_RUNTIME_WORKSPACE_READ_ONLY", "ACP_PERMISSION_WORKSPACE_CHECK_FAILED",
  "ACP_PERMISSION_FILESYSTEM_DENIED",
  "ACP_PERMISSION_HUMAN_ALLOWED", "ACP_PERMISSION_AUTO_ALLOWED", "ACP_PERMISSION_HUMAN_DENIED", "ACP_PERMISSION_EXPIRED",
  "ACP_PERMISSION_WAITING_FOR_APPROVAL", "ACP_PERMISSION_PROMPT_LISTED", "ACP_PERMISSION_TURN_DEADLINE",
  "ACP_PERMISSION_COMMAND_UNAVAILABLE", "ACP_PERMISSION_PREVIEW_UNAVAILABLE", "ACP_PERMISSION_QUEUE_FULL",
  "ACP_PERMISSION_MUSE_SUBJECT", "ACP_PERMISSION_MUSE_IDENTITY", "ACP_PERMISSION_MUSE_TITLE", "ACP_PERMISSION_MUSE_CONTEXT",
  "ACP_PERMISSION_MUSE_OPTIONS", "ACP_PERMISSION_MUSE_SESSION", "ACP_PERMISSION_MUSE_CATALOG", "ACP_PERMISSION_MUSE_SCOPE",
  "ACP_PERMISSION_ROLE_POLICY", "ACP_PERMISSION_HEADLESS_POLICY", "ACP_PERMISSION_REQUEST_CANCELLED", "ACP_PERMISSION_SOURCE_UNKNOWN",
  "GIT_INSPECTION_OUTSIDE_WORKSPACE", "GIT_INSPECTION_FILESYSTEM_DENIED", "GIT_INSPECTION_ALTERNATE_OBJECT_STORE",
]);
const FIELDS = ["callId", "stage", "boundary", "outcome", "reasonCode", "delivery", "durationMs", "deadlineMs"];
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const TIMING_CEILING_MS = 86_400_000;

/** IDs are fresh opaque UUIDs, never JSON-RPC IDs, tool names, authored keys or hashes of private content. */
export const mcpTraceCallId = value => typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;

/** Reject extra/private fields and unknown vocabulary before any record can enter the retained journal. */
export function parseMcpCallTrace(value) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== FIELDS.length || Object.keys(value).some(key => !FIELDS.includes(key)) ||
        Buffer.byteLength(JSON.stringify(value), "utf8") > 1024) return;
    const callId = mcpTraceCallId(value.callId);
    if (!callId || !["started", "completed", "stopped"].includes(value.stage) ||
        !["managerRequest", "mcpServer", "proxy", "nativePermission"].includes(value.boundary) ||
        !["started", "succeeded", "failed", "cancelled", "timedOut"].includes(value.outcome) ||
        !MCP_TRACE_REASONS.includes(value.reasonCode) ||
        !["notDispatched", "unknown", "observed"].includes(value.delivery) ||
        ![value.durationMs, value.deadlineMs].every(number => Number.isSafeInteger(number) && number >= 0 && number <= TIMING_CEILING_MS)) return;
    return Object.fromEntries(FIELDS.map(key => [key, key === "callId" ? callId : value[key]]));
  } catch { return; }
}

/** Emission is best effort, including callbacks that synchronously throw or return rejected promises. */
export function emitMcpCallTrace(onTrace, value) {
  const note = parseMcpCallTrace(value);
  if (note === undefined || typeof onTrace !== "function") return;
  try { Promise.resolve(onTrace(note)).catch(() => undefined); } catch { /* Diagnostics cannot fail work. */ }
}

/** Separate replay ring: no model activity timestamp, turn state, operation receipt or fatal overflow. */
export class McpCallTraceJournal {
  #entries = [];
  #bytes = 0;
  #cursor = 0;
  #seen = new Set();

  append(value) {
    const note = parseMcpCallTrace(value);
    if (note === undefined) return;
    const key = `${note.callId}:${note.boundary}:${note.stage}:${note.reasonCode}`;
    if (this.#seen.has(key)) return;
    const entry = { sequence: ++this.#cursor, note };
    const bytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
    this.#entries.push({ entry, bytes, key }); this.#bytes += bytes; this.#seen.add(key);
    // Reserve envelope/array punctuation so every complete snapshot stays within the 64 KiB IPC ceiling.
    while (this.#entries.length > 256 || this.#bytes > 63 * 1024) {
      const oldest = this.#entries.shift(); this.#bytes -= oldest.bytes; this.#seen.delete(oldest.key);
    }
  }

  snapshot(after = 0) {
    const cursor = Number.isSafeInteger(after) && after >= 0 ? after : this.#cursor;
    return { cursor: this.#cursor, entries: this.#entries.filter(({ entry }) => entry.sequence > cursor).map(({ entry }) => structuredClone(entry)) };
  }
}
