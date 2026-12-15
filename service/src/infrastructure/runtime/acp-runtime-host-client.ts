/** Private JSONL transport to a supervised ACP host. Correlate commands and turn observations without exposing adapter wire types to the domain; transport failure does not itself authorize replay. */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { McpCallTraceReceiver, type McpCallTraceCallback } from "./mcp-call-trace.js";

const ACP_RUNTIME_HOST_PROTOCOL_VERSION = "orchestra.acp-runtime-host.v1";
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const CLOSE_GRACE_MS = 2_000;

export const ACP_RUNTIME_HOST_AGENTS = [
  "codex", "claude", "copilot", "muse",
  "ollama", "openrouter", "custom", "nvidia",
] as const;
export type AcpRuntimeHostAgent = typeof ACP_RUNTIME_HOST_AGENTS[number];

export interface AcpRuntimeHostObservation {
  readonly replayed?: boolean;
  readonly runtimeSequence?: number;
  readonly observedAt?: string;
  readonly kind: "turn.event" | "turn.result" | "turn.failure";
  readonly sessionKey: string;
  readonly requestId: string;
  readonly event?: unknown;
  readonly result?: unknown;
  /** User-visible provider detail; never operational diagnostic content. */
  readonly message?: string;
  readonly code?: string;
  readonly retryable?: boolean;
}

export type AcpRuntimeHostEvent =
  | { readonly kind: "event"; readonly payload: AcpRuntimeHostObservation }
  | { readonly kind: "disconnected" }
  | {
      readonly kind: "failure";
      readonly code: AcpRuntimeHostClientErrorCode;
      readonly retryable: boolean;
      readonly reasonCode?: string;
      readonly counters?: Readonly<Record<string, number>>;
    };

export interface AcpRuntimeHostClientPort {
  readonly reconnectable?: boolean;
  /** Content-free terminal host cause, including a failure whose SSE frame has not arrived. */
  readonly terminalFailure?: Extract<AcpRuntimeHostEvent, { readonly kind: "failure" }> | undefined;
  /** Send one host command without implicitly authorizing replay after a lost response. */
  request<T>(method: string, params: Readonly<Record<string, unknown>>): Promise<T>;
  /** Expose the single-consumer stream of turn observations and terminal transport status. */
  events(): AsyncIterable<AcpRuntimeHostEvent>;
  /** Retire a latched failed host only after positive native stop proof; false means it has not failed. */
  stopFailedRuntime?(): Promise<boolean>;
  close(): Promise<void>;
}

export type AcpRuntimeHostClientErrorCode =
  | "AUTHENTICATION_REQUIRED"
  | "PROTOCOL_FAILURE"
  | "TRANSPORT_FAILURE";

/** Carry bounded failure coordinates and counters without retaining child stderr or provider prose. */
export class AcpRuntimeHostClientError extends Error {
  readonly code: AcpRuntimeHostClientErrorCode;
  readonly reasonCode: string;
  readonly retryable: boolean;
  readonly counters: Readonly<Record<string, number>> | undefined;
  readonly preparationReasonCode: string | undefined;

  /** Normalize the reason-code vocabulary and copy diagnostic counters at the transport boundary. */
  constructor(
    code: AcpRuntimeHostClientErrorCode,
    retryable: boolean,
    reasonCode: string = code,
    counters?: Readonly<Record<string, number>>,
    preparationReasonCode?: unknown,
  ) {
    super("ACP runtime host operation failed");
    this.name = "AcpRuntimeHostClientError";
    // A retained host may wrap the provider's terminal code in a transport failure.
    // Local HTTP 401/UNAUTHORIZED alone means no such thing about the provider.
    this.code = reasonCode === "AUTHENTICATION_REQUIRED" ? "AUTHENTICATION_REQUIRED" : code;
    this.reasonCode = /^[A-Z][A-Z0-9_]{0,96}$/u.test(reasonCode)
      ? reasonCode
      : code;
    this.retryable = this.code !== "AUTHENTICATION_REQUIRED" && retryable;
    this.counters = counters === undefined ? undefined : { ...counters };
    this.preparationReasonCode = hostPreparationReasonCode(preparationReasonCode);
  }
}

export interface StdioAcpRuntimeHostClientOptions {
  readonly executable: string;
  readonly runtimeEntry: string;
  readonly agent: AcpRuntimeHostAgent;
  readonly stateDir: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly workspaceAccess: "readOnly" | "readWrite";
  readonly turnTimeoutMs?: number;
  readonly spawnProcess?: typeof spawn;
  /** Content-free diagnostics bypass model events, execution state and liveness. */
  readonly onDiagnostic?: McpCallTraceCallback;
  /** Native process-tree ownership; the child still speaks the same stdio protocol. */
  readonly supervision?: {
    readonly executable: string;
    readonly receiptPath: string;
    readonly ownerProcessId: number;
  };
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

/**
 * Supervised JSONL client for Orchestra's standalone ACP runtime host.
 * Provider frames remain inside the child and only the closed host protocol
 * crosses this boundary (FR-EXT-004, FR-RUNTIME-003/005/008).
 */
export class StdioAcpRuntimeHostClient implements AcpRuntimeHostClientPort {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #events = new AcpRuntimeHostEventQueue();
  readonly #decoder = new StringDecoder("utf8");
  readonly #diagnostics: McpCallTraceReceiver;
  #stdout = "";
  #stderrBytes = 0;
  #closed = false;
  #closing: Promise<void> | undefined;
  #failure: AcpRuntimeHostClientError | undefined;

  /** Start the selected host under optional native supervision and attach its output, error and exit handlers. */
  constructor(options: StdioAcpRuntimeHostClientOptions) {
    this.#diagnostics = new McpCallTraceReceiver(options.onDiagnostic);
    const spawnProcess = options.spawnProcess ?? spawn;
    const supervision = options.supervision;
    this.#child = spawnProcess(supervision?.executable ?? options.executable,
      supervision === undefined ? [options.runtimeEntry] : [
        "--supervise-acp-runtime", options.executable, options.runtimeEntry,
        supervision.receiptPath, String(supervision.ownerProcessId),
      ], {
      cwd: options.cwd,
      env: {
        ...options.environment,
        ORCHESTRA_MCP_CALL_TRACING: this.#diagnostics.enabled ? "1" : "0",
        ORCHESTRA_ACP_AGENT: options.agent,
        ORCHESTRA_ACP_STATE_DIR: options.stateDir,
        ORCHESTRA_ACP_DEFAULT_CWD: options.cwd,
        ORCHESTRA_ACP_WORKSPACE_ACCESS: options.workspaceAccess,
        ORCHESTRA_ACP_TURN_TIMEOUT_MS: String(
          options.turnTimeoutMs ?? 180_000,
        ),
        INITIAL_AGENT_MODE:
          options.workspaceAccess === "readWrite" ? "agent" : "read-only",
        NO_BROWSER: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child.stdout.on("data", (chunk: Buffer) => this.#read(chunk));
    for (const stream of [this.#child.stdin, this.#child.stdout, this.#child.stderr]) {
      stream.on("error", () => this.#fail("TRANSPORT_FAILURE", true, "ACP_RUNTIME_PIPE_FAILED"));
    }
    this.#child.stderr.on("data", (chunk: Buffer) => {
      this.#stderrBytes = Math.min(
        MAX_STDERR_BYTES,
        this.#stderrBytes + chunk.length,
      );
    });
    this.#child.once("error", () => {
      this.#fail("TRANSPORT_FAILURE", true);
    });
    this.#child.once("close", () => {
      if (!this.#closed) {
        this.#fail("TRANSPORT_FAILURE", true);
      }
      this.#events.push({ kind: "disconnected" });
      this.#events.end();
    });
  }

  /** Write one bounded JSONL frame and await its matching receipt; a failed pipe does not trigger a resend. */
  request<T>(
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<T> {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#closed || childHasExited(this.#child)) {
      return Promise.reject(
        new AcpRuntimeHostClientError("TRANSPORT_FAILURE", true),
      );
    }
    const id = randomUUID();
    const frame = `${JSON.stringify({
      protocolVersion: ACP_RUNTIME_HOST_PROTOCOL_VERSION,
      kind: "request",
      id,
      method,
      params,
    })}\n`;
    if (Buffer.byteLength(frame, "utf8") > MAX_FRAME_BYTES) {
      return Promise.reject(
        new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false, "ACP_RUNTIME_REQUEST_FRAME_TOO_LARGE", {
          requestFrameBytes: Buffer.byteLength(frame, "utf8"), requestFrameByteLimit: MAX_FRAME_BYTES,
        }),
      );
    }
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      try {
        this.#child.stdin.write(frame, "utf8", (error) => {
          if (error) this.#fail("TRANSPORT_FAILURE", true, "ACP_RUNTIME_PIPE_FAILED");
        });
      } catch {
        this.#fail("TRANSPORT_FAILURE", true, "ACP_RUNTIME_PIPE_FAILED");
      }
    });
  }

  /** Read the supervised child's single-consumer observation queue. */
  events(): AsyncIterable<AcpRuntimeHostEvent> {
    return this.#events.read();
  }

  /** Preserve the latched host cause independently of the event consumer's cursor. */
  get terminalFailure(): Extract<AcpRuntimeHostEvent, { readonly kind: "failure" }> | undefined {
    const failed = this.#failure;
    return failed === undefined ? undefined : { kind: "failure", retryable: failed.retryable,
      code: failed.code, reasonCode: failed.reasonCode };
  }

  /** A failed transport cannot cancel normally; owned child exit remains the stop authority. */
  async stopFailedRuntime(): Promise<boolean> {
    if (this.#failure === undefined) return false;
    await this.close();
    if (!childHasExited(this.#child)) {
      throw new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "ACP_PROCESS_STOP_UNCONFIRMED");
    }
    return true;
  }

  /** Request shutdown, reject outstanding commands and escalate termination within bounded grace periods. */
  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    if (this.#closed) {
      return childHasExited(this.#child) ? Promise.resolve() : Promise.reject(
        new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "ACP_PROCESS_STOP_UNCONFIRMED"),
      );
    }
    // Reserve cleanup before shutdown or pipe callbacks can re-enter. Every caller awaits native exit.
    const closing = Promise.resolve().then(() => this.#closeOwnedChild()).finally(() => {
      if (this.#closing === closing) this.#closing = undefined;
    });
    this.#closing = closing;
    return closing;
  }

  /** Drain the exact child's shutdown once; a closed pipe or accepted signal cannot settle it. */
  async #closeOwnedChild(): Promise<void> {
    let settleTimer: NodeJS.Timeout | undefined;
    const shutdown = this.request("shutdown", {});
    await Promise.race([
      shutdown,
      new Promise<void>((resolve) => {
        settleTimer = setTimeout(resolve, Math.min(500, CLOSE_GRACE_MS));
      }),
    ]).catch(() => undefined);
    if (settleTimer !== undefined) clearTimeout(settleTimer);
    this.#closed = true;
    const closeError = new AcpRuntimeHostClientError(
      "TRANSPORT_FAILURE",
      true,
    );
    for (const pending of this.#pending.values()) pending.reject(closeError);
    this.#pending.clear();
    try {
      this.#child.stdin.end();
    } catch {
      // A failed pipe is already fenced; process exit is confirmed below.
    }
    if (!childHasExited(this.#child)) {
      await waitForChildClose(this.#child, CLOSE_GRACE_MS);
    }
    if (!childHasExited(this.#child)) {
      try {
        this.#child.kill("SIGKILL");
      } catch {
        // The confirmation below remains authoritative.
      }
      await waitForChildClose(this.#child, CLOSE_GRACE_MS);
    }
    if (!childHasExited(this.#child)) {
      throw new AcpRuntimeHostClientError(
        "TRANSPORT_FAILURE",
        true,
        "ACP_RUNTIME_HOST_CLOSE_TIMEOUT",
      );
    }
  }

  /** Decode split UTF-8 chunks and enforce the byte limit on both complete and unfinished JSONL frames. */
  #read(chunk: Buffer): void {
    if (this.#failure || this.#closed) return;
    this.#stdout += this.#decoder.write(chunk);
    for (;;) {
      const newline = this.#stdout.indexOf("\n");
      if (newline < 0) {
        const frameBytes = Buffer.byteLength(this.#stdout, "utf8");
        if (frameBytes > MAX_FRAME_BYTES) this.#oversizedFrame(frameBytes);
        return;
      }
      const line = this.#stdout.slice(0, newline).replace(/\r$/u, "");
      this.#stdout = this.#stdout.slice(newline + 1);
      const frameBytes = Buffer.byteLength(line, "utf8");
      if (frameBytes > MAX_FRAME_BYTES) {
        this.#oversizedFrame(frameBytes);
        return;
      }
      this.#receive(line);
      if (this.#failure) return;
    }
  }

  /** Report only frame size and limit before fencing the protocol connection. */
  #oversizedFrame(frameBytes: number): void {
    this.#fail("PROTOCOL_FAILURE", false, "ACP_RUNTIME_EVENT_FRAME_TOO_LARGE", {
      eventFrameBytes: frameBytes,
      eventFrameByteLimit: MAX_FRAME_BYTES,
    });
  }

  /** Validate the closed host envelope before resolving a command receipt or publishing a turn observation. */
  #receive(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.#fail("PROTOCOL_FAILURE", false, "ACP_RUNTIME_FRAME_JSON_INVALID");
      return;
    }
    if (
      !isRecord(value) ||
      value.protocolVersion !== ACP_RUNTIME_HOST_PROTOCOL_VERSION ||
      typeof value.kind !== "string"
    ) {
      this.#fail("PROTOCOL_FAILURE", false, "ACP_RUNTIME_FRAME_ENVELOPE_INVALID");
      return;
    }
    if (value.kind === "runtime.diagnostic") {
      if (Object.keys(value).length === 3 && Object.hasOwn(value, "note")) this.#diagnostics.observe(value.note);
      return;
    }
    if (value.kind === "response") {
      if (!isText(value.id)) {
        this.#fail("PROTOCOL_FAILURE", false, "ACP_RUNTIME_RESPONSE_ID_INVALID");
        return;
      }
      const pending = this.#pending.get(value.id);
      if (!pending) return;
      this.#pending.delete(value.id);
      if (value.ok === true) {
        pending.resolve(value.result);
      } else {
        const error = isRecord(value.error) ? value.error : {};
        pending.reject(
          new AcpRuntimeHostClientError(
            hostErrorCode(error.code),
            error.retryable === true,
            (error.code === "ACP_RUNTIME_FAILURE"
              ? hostPreparationReasonCode(error.preparationReasonCode) : undefined) ?? hostReasonCode(error.code),
            undefined, error.preparationReasonCode,
          ),
        );
      }
      return;
    }
    if (
      (value.kind === "turn.event" ||
        value.kind === "turn.result" ||
        value.kind === "turn.failure") &&
      isText(value.sessionKey) &&
      isText(value.requestId)
    ) {
      this.#events.push({
        kind: "event",
        payload: structuredClone(value) as unknown as AcpRuntimeHostObservation,
      });
      return;
    }
    this.#fail("PROTOCOL_FAILURE", false, "ACP_RUNTIME_FRAME_SHAPE_INVALID");
  }

  /** Latch the first failure, reject all pending commands and stop the child; later errors cannot replace the original cause. */
  #fail(
    code: "PROTOCOL_FAILURE" | "TRANSPORT_FAILURE",
    retryable: boolean,
    reasonCode: string = code,
    counters?: Readonly<Record<string, number>>,
  ): void {
    if (this.#failure || this.#closed) return;
    const error = new AcpRuntimeHostClientError(code, retryable, reasonCode, counters);
    this.#failure = error;
    this.#stdout = "";
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    this.#events.push({ kind: "failure", code, retryable, reasonCode,
      ...(counters === undefined ? {} : { counters }) });
    if (!childHasExited(this.#child)) {
      try { this.#child.kill(); } catch { /* close() confirms and escalates exit. */ }
    }
  }
}

/** Buffer observations for exactly one reader; preserve queued events when the producer ends. */
class AcpRuntimeHostEventQueue {
  readonly #pending: AcpRuntimeHostEvent[] = [];
  readonly #waiters: (() => void)[] = [];
  #ended = false;
  #claimed = false;

  /** Clone each observation before enqueueing so producer mutation cannot alter delivered state. */
  push(event: AcpRuntimeHostEvent): void {
    if (this.#ended) return;
    this.#pending.push(structuredClone(event));
    this.#wake();
  }

  /** Wake the reader to drain pending observations and then finish. */
  end(): void {
    this.#ended = true;
    this.#wake();
  }

  /** Reject a second consumer and wait without polling until events arrive or the queue ends. */
  async *read(): AsyncIterable<AcpRuntimeHostEvent> {
    if (this.#claimed) {
      throw new AcpRuntimeHostClientError("PROTOCOL_FAILURE", false);
    }
    this.#claimed = true;
    for (;;) {
      const event = this.#pending.shift();
      if (event) yield structuredClone(event);
      else if (this.#ended) return;
      else await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  /** Release pending reader waits after either an enqueue or end signal. */
  #wake(): void {
    for (const resolve of this.#waiters.splice(0)) resolve();
  }
}

/** Wait for exit or a deadline, removing listeners in either case; the caller must check whether the child actually stopped. */
async function waitForChildClose(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<void> {
  if (childHasExited(child)) return;
  await new Promise<void>((resolve) => {
    let settled = false;

    /** Settle the exit wait once when its timer and close event race. */
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once("close", finish);
  });
}

/** Treat a recorded exit code or signal as completion rather than inferring it from a sent kill request. */
function childHasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Classify host failures as authentication, protocol refusal or transport failure for the neutral client contract. */
function hostErrorCode(value: unknown): AcpRuntimeHostClientErrorCode {
  if (value === "AUTHENTICATION_REQUIRED") return "AUTHENTICATION_REQUIRED";
  return typeof value === "string" &&
    (value.includes("INVALID") ||
      value.includes("UNSUPPORTED") ||
      value.includes("BINDING_CHANGED") ||
      value.includes("NOT_FOUND"))
    ? "PROTOCOL_FAILURE"
    : "TRANSPORT_FAILURE";
}

/** Retain symbolic host reasons only; untrusted text falls back to a transport category. */
function hostReasonCode(value: unknown): string {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,96}$/u.test(value)
    ? value
    : hostErrorCode(value);
}

/** Admit the explicit session-preparation reason vocabulary without forwarding arbitrary upstream metadata. */
function hostPreparationReasonCode(value: unknown): string | undefined {
  // Closed additive vocabulary only: no upstream messages, identifiers, or keys.
  return typeof value === "string" &&
    /^ACP_SESSION_(?:ENSURE|PREFERENCES)_(?:FAILED|RESUME_REQUIRED|MODEL_IDENTITY_MISMATCH|EFFORT_CONTROL_UNAVAILABLE|SPEED_CONTROL_UNAVAILABLE|MISSING_ROLLOUT(?:_(?:INELIGIBLE|ACTIVE_TURN|RECORD_NOT_UNSUBMITTED|RECORD_CHANGED|RESET_MARKED))?)$/u.test(value)
    ? value : undefined;
}

/** Require a nonempty textual identity before correlating a frame. */
function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Reject arrays and null before inspecting an untrusted protocol object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
