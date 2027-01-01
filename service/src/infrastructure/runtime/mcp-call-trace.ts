/** Private content-free MCP transport notes. Diagnostics are observational and never model activity or execution truth. */
export const MCP_TRACE_CURSOR_HEADER = "X-Orchestra-MCP-Trace-After";
const MAX_NOTE_BYTES = 1_024;
const MAX_SNAPSHOT_BYTES = 64 * 1_024;
const MAX_NOTES = 256;
const MAX_PENDING = 64;
const MAX_TIMING_MS = 86_400_000;
export const MCP_TRACE_REASONS = [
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
] as const;
const FIELDS = ["callId", "stage", "boundary", "outcome", "reasonCode", "delivery", "durationMs", "deadlineMs"];

export interface McpCallTrace {
  readonly callId: string;
  readonly stage: "started" | "completed" | "stopped";
  readonly boundary: "managerRequest" | "mcpServer" | "proxy" | "nativePermission";
  readonly outcome: "started" | "succeeded" | "failed" | "cancelled" | "timedOut";
  readonly reasonCode: (typeof MCP_TRACE_REASONS)[number];
  readonly delivery: "notDispatched" | "unknown" | "observed";
  readonly durationMs: number;
  readonly deadlineMs: number;
}

export type McpCallTraceCallback = (note: McpCallTrace) => void | Promise<void>;

/** Drop malformed/private notes as a whole. No arbitrary strings or unknown fields cross the logging seam. */
export function parseMcpCallTrace(value: unknown): McpCallTrace | undefined {
  try {
    if (!record(value) || Object.keys(value).length !== FIELDS.length || Object.keys(value).some(key => !FIELDS.includes(key)) ||
        Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_NOTE_BYTES ||
        typeof value["callId"] !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(value["callId"]) ||
        ["stage", "boundary", "outcome", "reasonCode", "delivery"].some(key => typeof value[key] !== "string") ||
        !["started", "completed", "stopped"].includes(value["stage"] as string) ||
        !["managerRequest", "mcpServer", "proxy", "nativePermission"].includes(value["boundary"] as string) ||
        !["started", "succeeded", "failed", "cancelled", "timedOut"].includes(value["outcome"] as string) ||
        !MCP_TRACE_REASONS.includes(value["reasonCode"] as (typeof MCP_TRACE_REASONS)[number]) ||
        !["notDispatched", "unknown", "observed"].includes(value["delivery"] as string) ||
        !timing(value["durationMs"]) || !timing(value["deadlineMs"])) return undefined;
    return { callId: value["callId"].toLowerCase(), stage: value["stage"] as McpCallTrace["stage"],
      boundary: value["boundary"] as McpCallTrace["boundary"], outcome: value["outcome"] as McpCallTrace["outcome"],
      reasonCode: value["reasonCode"] as McpCallTrace["reasonCode"], delivery: value["delivery"] as McpCallTrace["delivery"],
      durationMs: value["durationMs"] as number, deadlineMs: value["deadlineMs"] as number };
  } catch { return undefined; }
}

/** Bound replay deduplication and in-flight log writes independently of model streams and their backpressure. */
export class McpCallTraceReceiver {
  #cursor = 0;
  #pending = 0;
  readonly #seen = new Set<string>();
  constructor(private readonly callback?: McpCallTraceCallback) {}
  get enabled(): boolean { return this.callback !== undefined; }
  get cursor(): number { return this.#cursor; }

  /** Direct stdio notes have no journal sequence; repeated lifecycle frames are suppressed within one bounded window. */
  observe(value: unknown): void {
    if (this.callback === undefined) return;
    const note = parseMcpCallTrace(value);
    if (note === undefined) return;
    const key = `${note.callId}:${note.boundary}:${note.stage}:${note.reasonCode}`;
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    if (this.#seen.size > MAX_NOTES) this.#seen.delete(this.#seen.values().next().value!);
    if (this.#pending >= MAX_PENDING) return;
    this.#pending++;
    void Promise.resolve().then(() => this.callback!(note)).catch(() => undefined).finally(() => { this.#pending--; });
  }

  /** A separate monotonic cursor permits ring-buffer gaps without affecting the execution event sequence. */
  snapshot(value: unknown): void {
    if (this.callback === undefined) return;
    try {
      if (!record(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "cursor") || !Object.hasOwn(value, "entries") ||
          !Number.isSafeInteger(value["cursor"]) || (value["cursor"] as number) < this.#cursor || !Array.isArray(value["entries"]) ||
          value["entries"].length > MAX_NOTES || Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_SNAPSHOT_BYTES) return;
      let previous = -1;
      const accepted: { readonly sequence: number; readonly note: unknown }[] = [];
      for (const entry of value["entries"]) {
        if (!record(entry) || Object.keys(entry).length !== 2 || !Object.hasOwn(entry, "sequence") || !Object.hasOwn(entry, "note") ||
            !Number.isSafeInteger(entry["sequence"]) || (entry["sequence"] as number) < 1 ||
            (entry["sequence"] as number) <= previous || (entry["sequence"] as number) > (value["cursor"] as number)) return;
        previous = entry["sequence"] as number;
        if (previous > this.#cursor) accepted.push({ sequence: previous, note: entry["note"] });
      }
      for (const entry of accepted) this.observe(entry.note);
      this.#cursor = value["cursor"] as number;
    } catch { /* A diagnostic envelope never fails the runtime's command or event transport. */ }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function timing(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMING_MS;
}
