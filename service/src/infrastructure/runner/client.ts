/** Persistent JSON-lines transport to the native runner. Requests carry exact attempt/fence coordinates, responses retain effect certainty, and process loss does not trigger command replay. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import type {
  AllocateRunnerWorktreeRequest,
  AttemptCommandRequest,
  CancelRunnerAttemptRequest,
  CleanupRunnerAttemptRequest,
  RunInWorktreeRequest,
  RunnerCapture,
  RunnerCleanup,
  RunnerCommandOutcome,
  RunnerPort,
  RunnerWorktreeRecord,
  OperationalDiagnosticsPort,
} from "../../ports/index.js";

const PROTOCOL_VERSION = "orchestra.runnerd.v1";
const MAX_RESPONSE_LINE_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;

export interface RunnerSandboxIdentity {
  readonly account: string;
  readonly domain: string;
  readonly password: string;
  readonly firewallRule: string;
}

export interface RunnerdClientOptions {
  readonly binaryPath: string;
  readonly arguments?: readonly string[];
  readonly sandboxIdentity?: RunnerSandboxIdentity;
  readonly requestIds: { nextId(): string };
  readonly diagnostics?: OperationalDiagnosticsPort;
}

export interface StartRunnerPreviewRequest {
  readonly attemptId: string;
  readonly fence: number;
  readonly packageRoot: string;
  readonly privateNodeExecutable: string;
  readonly privateNodeSha256: string;
  readonly entryPoint: string;
  readonly port: number;
  readonly environmentProfile: "nodeWebV1";
  readonly wallClockMs?: number;
}

interface PendingRequest {
  readonly command: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

interface RunnerProtocolErrorShape {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly outcomeKnown: boolean;
}

/** Carry the runner’s reason, retryability and effect-certainty separately; a transport failure may leave a mutation outcome unknown. */
export class RunnerdProtocolError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly outcomeKnown: boolean;

  /** Preserve the protocol’s explicit failure classification for the caller’s recovery policy. */
  constructor(error: RunnerProtocolErrorShape) {
    super(error.message);
    this.name = "RunnerdProtocolError";
    this.code = error.code;
    this.retryable = error.retryable;
    this.outcomeKnown = error.outcomeKnown;
  }
}

/**
 * Persistent JSON-lines client for runnerd. It never invokes a shell and exposes no
 * runner filesystem shortcut to the control plane.
 */
export class RunnerdClient implements RunnerPort {
  readonly #options: RunnerdClientOptions;
  readonly #pending = new Map<string, PendingRequest>();
  #child: ChildProcessWithoutNullStreams | undefined;
  #stdout = "";
  #stderr = "";
  #terminalError: Error | undefined;
  #closePromise: Promise<void> | undefined;

  /** Validate the configured executable path and retain injected request IDs, sandbox identity and diagnostics. */
  constructor(options: RunnerdClientOptions) {
    if (!options.binaryPath.trim()) {
      throw new TypeError("runnerd binaryPath must be non-empty");
    }
    this.#options = options;
  }

  /** Require the expected protocol version and return the runner’s observed sandbox configuration flags. */
  async ping(): Promise<{
    readonly protocolVersion: string;
    readonly nativeSandboxConfigured: boolean;
  }> {
    const result = record(await this.#send({ command: "ping" }));
    const protocolVersion = stringField(result, "protocolVersion");
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw new RunnerdProtocolError({
        code: "RUNNER_PROTOCOL_MISMATCH",
        message: `runnerd protocol ${protocolVersion} is incompatible with ${PROTOCOL_VERSION}`,
        retryable: false,
        outcomeKnown: true,
      });
    }
    return {
      protocolVersion,
      nativeSandboxConfigured: booleanField(
        result,
        "nativeSandboxConfigured",
      ),
    };
  }

  /** Request the addressed worktree and validate the returned repository/attempt coordinates. */
  async allocate(
    request: AllocateRunnerWorktreeRequest,
  ): Promise<RunnerWorktreeRecord> {
    const result = record(
      await this.#send({ command: "allocate", ...request }),
    );
    return parseWorktreeRecord(result.record);
  }

  /** Forward the fenced command with an explicit argument array and decode its typed process outcome. */
  async run(request: RunInWorktreeRequest): Promise<RunnerCommandOutcome> {
    const result = record(
      await this.#send({
        command: "run",
        ...request,
        arguments: request.arguments ?? [],
      }),
    );
    return parseCommandOutcome(result.outcome);
  }

  /** Ask the runner to launch the declared private-Node preview under the supplied attempt fence. */
  async startPreview(
    request: StartRunnerPreviewRequest,
  ): Promise<RunnerCommandOutcome> {
    const result = record(
      await this.#send({ command: "previewStart", ...request }),
    );
    return parseCommandOutcome(result.outcome);
  }

  /** Require explicit cancellation acknowledgement for the addressed attempt/fence. */
  async cancel(request: CancelRunnerAttemptRequest): Promise<void> {
    const result = record(
      await this.#send({ command: "cancel", ...request }),
    );
    if (result.cancelled !== true) {
      throw invalidResponse("runnerd did not confirm cancellation");
    }
  }

  /** Accept only the runner’s idle, starting or running attempt states. */
  async status(request: {
    readonly attemptId: string;
    readonly fence: number;
  }): Promise<"idle" | "starting" | "running"> {
    const result = record(
      await this.#send({ command: "status", ...request }),
    );
    const status = stringField(result, "status");
    if (status !== "idle" && status !== "starting" && status !== "running") {
      throw invalidResponse(`unknown runner attempt status ${status}`);
    }
    return status;
  }

  /** Decode the addressed worktree’s Git head/status and canonical base64 diff. */
  async capture(request: AttemptCommandRequest): Promise<RunnerCapture> {
    const result = record(
      await this.#send({ command: "capture", ...request }),
    );
    const captured = record(result.capture);
    return {
      head: stringField(captured, "head"),
      statusPorcelainV2: stringField(captured, "statusPorcelainV2"),
      diff: decodeBase64(stringField(captured, "diffBase64")),
    };
  }

  /** Distinguish removed worktrees from dirty retained work instead of claiming all cleanup deletes files. */
  async cleanup(request: CleanupRunnerAttemptRequest): Promise<RunnerCleanup> {
    const result = record(
      await this.#send({ command: "cleanup", ...request }),
    );
    const cleanup = record(result.cleanup);
    const status = stringField(cleanup, "status");
    if (status === "removed") {
      return { status };
    }
    if (status === "retainedDirty") {
      return {
        status,
        statusPorcelainV2: stringField(cleanup, "statusPorcelainV2"),
      };
    }
    throw invalidResponse(`unknown cleanup status ${status}`);
  }

  /** End runner input and wait for process closure; this client instance is not automatically restarted. */
  async close(): Promise<void> {
    if (!this.#child) {
      return;
    }
    this.#child.stdin.end();
    await this.#closePromise;
  }

  /** Correlate one JSON-line request with a unique pending promise; write failures retain command-specific outcome certainty. */
  async #send(command: Readonly<Record<string, unknown>>): Promise<unknown> {
    const child = this.#ensureChild();
    if (this.#terminalError) {
      throw this.#terminalError;
    }
    const requestId = this.#options.requestIds.nextId();
    if (!requestId.trim() || this.#pending.has(requestId)) {
      throw new TypeError("runner request IDs must be unique and non-empty");
    }
    const payload = `${JSON.stringify({ requestId, ...command })}\n`;
    this.#record({
      severity: "info",
      code: "RUNNER_REQUEST_DISPATCHED",
      stage: String(command.command ?? "unknown"),
      requestId,
    });
    return await new Promise((resolve, reject) => {
      this.#pending.set(requestId, {
        command: String(command.command ?? "unknown"),
        resolve,
        reject,
      });
      child.stdin.write(payload, "utf8", (error) => {
        if (!error) {
          return;
        }
        const pending = this.#pending.get(requestId);
        if (pending) {
          this.#pending.delete(requestId);
          this.#record({
            severity: "error",
            code: "RUNNER_REQUEST_WRITE_FAILED",
            reasonCode: "RUNNER_DISCONNECTED",
            stage: pending.command,
            requestId,
            retryable: true,
          });
          pending.reject(
            transportError(
              `runnerd request could not be written: ${error.message}`,
              pending.command,
            ),
          );
        }
      });
    });
  }

  /** Lazily spawn one runner without a shell, install framing/exit handlers and retain the terminal process state. */
  #ensureChild(): ChildProcessWithoutNullStreams {
    if (this.#child) {
      return this.#child;
    }
    const child = spawn(
      this.#options.binaryPath,
      [...(this.#options.arguments ?? [])],
      {
        env: runnerEnvironment(this.#options.sandboxIdentity),
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    this.#child = child;
    this.#record({
      severity: "info",
      code: "RUNNER_PROCESS_STARTED",
      ...(child.pid === undefined ? {} : { processId: child.pid }),
    });
    this.#closePromise = new Promise((resolve) => {
      child.once("close", () => resolve());
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#acceptStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      if (Buffer.byteLength(this.#stderr, "utf8") < MAX_STDERR_BYTES) {
        this.#stderr += chunk;
      }
    });
    child.once("error", (error) => {
      this.#record({
        severity: "error",
        code: "RUNNER_PROCESS_START_FAILED",
        reasonCode: "RUNNER_UNAVAILABLE",
        retryable: true,
      });
      this.#failAll(
        new RunnerdProtocolError({
          code: "RUNNER_UNAVAILABLE",
          message: `runnerd could not start: ${error.message}`,
          retryable: true,
          outcomeKnown: false,
        }),
      );
    });
    child.once("close", (code, signal) => {
      const exitedUnexpectedly = code !== 0 || signal !== null;
      this.#record({
        severity: code === 0 && signal === null ? "info" : "error",
        code:
          code === 0 && signal === null
            ? "RUNNER_PROCESS_STOPPED"
            : "RUNNER_PROCESS_EXITED",
        ...(exitedUnexpectedly
          ? { reasonCode: "RUNNER_DISCONNECTED" }
          : {}),
        ...(child.pid === undefined ? {} : { processId: child.pid }),
        retryable: exitedUnexpectedly,
      });
      const detail = this.#stderr.trim();
      this.#failAll(
        new RunnerdProtocolError({
          code: "RUNNER_DISCONNECTED",
          message:
            detail ||
            `runnerd exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          retryable: true,
          outcomeKnown: false,
        }),
      );
    });
    return child;
  }

  /** Frame newline-delimited responses and terminate the protocol on oversized complete or partial lines. */
  #acceptStdout(chunk: string): void {
    this.#stdout += chunk;
    for (;;) {
      const delimiter = this.#stdout.indexOf("\n");
      if (delimiter < 0) {
        if (
          Buffer.byteLength(this.#stdout, "utf8") > MAX_RESPONSE_LINE_BYTES
        ) {
          this.#child?.kill();
          this.#failAll(invalidResponse("runnerd response exceeds size limit"));
        }
        return;
      }
      const line = this.#stdout.slice(0, delimiter);
      this.#stdout = this.#stdout.slice(delimiter + 1);
      if (Buffer.byteLength(line, "utf8") > MAX_RESPONSE_LINE_BYTES) {
        this.#child?.kill();
        this.#failAll(invalidResponse("runnerd response exceeds size limit"));
        return;
      }
      if (line.trim()) {
        this.#acceptLine(line);
      }
    }
  }

  /** Match a response to its pending request and decode success/failure; unknown IDs or malformed protocol terminate the child. */
  #acceptLine(line: string): void {
    try {
      const response = record(JSON.parse(line));
      const requestId = stringField(response, "requestId");
      const pending = this.#pending.get(requestId);
      if (!pending) {
        throw invalidResponse("runnerd returned an unknown requestId");
      }
      this.#pending.delete(requestId);
      if (response.ok === true) {
        this.#record({
          severity: "info",
          code: "RUNNER_REQUEST_COMPLETED",
          stage: pending.command,
          requestId,
        });
        pending.resolve(response.result);
        return;
      }
      const error = record(response.error);
      const reasonCode = stringField(error, "code");
      this.#record({
        severity: "error",
        code: "RUNNER_REQUEST_FAILED",
        reasonCode,
        stage: pending.command,
        requestId,
        retryable: booleanField(error, "retryable"),
      });
      pending.reject(
        new RunnerdProtocolError({
          code: reasonCode,
          message: stringField(error, "message"),
          retryable: booleanField(error, "retryable"),
          outcomeKnown: booleanField(error, "outcomeKnown"),
        }),
      );
    } catch (error) {
      this.#child?.kill();
      this.#failAll(
        error instanceof RunnerdProtocolError
          ? error
          : invalidResponse("runnerd returned invalid JSON"),
      );
    }
  }

  /** Latch the first terminal error and reject remaining requests, treating only read-only commands as known-outcome on disconnect. */
  #failAll(error: Error): void {
    this.#terminalError ??= error;
    for (const pending of this.#pending.values()) {
      pending.reject(
        error instanceof RunnerdProtocolError
          ? new RunnerdProtocolError({
              code: error.code,
              message: error.message,
              retryable: error.retryable,
              outcomeKnown:
                error.code === "RUNNER_DISCONNECTED"
                  ? commandIsReadOnly(pending.command)
                  : error.outcomeKnown,
            })
          : error,
      );
    }
    this.#pending.clear();
  }

  /** Send bounded runner metadata without allowing diagnostic write failures to break command delivery. */
  #record(
    event: Omit<
      Parameters<OperationalDiagnosticsPort["record"]>[0],
      "subsystem"
    >,
  ): void {
    void this.#options.diagnostics
      ?.record({ ...event, subsystem: "runner" })
      .catch(() => undefined);
  }
}

/** Pass only required host environment fields and explicitly configured sandbox identity to the child. */
function runnerEnvironment(
  sandbox: RunnerSandboxIdentity | undefined,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of [
    "PATH",
    "Path",
    "SystemRoot",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
  ]) {
    if (process.env[name] !== undefined) {
      environment[name] = process.env[name];
    }
  }
  if (sandbox) {
    environment.ORCHESTRA_RUNNER_SANDBOX_ACCOUNT = sandbox.account;
    environment.ORCHESTRA_RUNNER_SANDBOX_DOMAIN = sandbox.domain;
    environment.ORCHESTRA_RUNNER_SANDBOX_PASSWORD = sandbox.password;
    environment.ORCHESTRA_RUNNER_SANDBOX_FIREWALL_RULE =
      sandbox.firewallRule;
  }
  return environment;
}

/** Classify a broken request pipe without assuming a mutating runner command failed to execute. */
function transportError(message: string, command: string): RunnerdProtocolError {
  return new RunnerdProtocolError({
    code: "RUNNER_DISCONNECTED",
    message,
    retryable: true,
    outcomeKnown: commandIsReadOnly(command),
  });
}

/** Recognize the observation commands that cannot leave an uncertain mutation after disconnect. */
function commandIsReadOnly(command: string): boolean {
  return command === "ping" || command === "capture" || command === "status";
}

/** Make protocol violations nonretryable with unknown outcome rather than replaying potentially executed work. */
function invalidResponse(message: string): RunnerdProtocolError {
  return new RunnerdProtocolError({
    code: "RUNNER_PROTOCOL_INVALID",
    message,
    retryable: false,
    outcomeKnown: false,
  });
}

/** Require object response envelopes and nested result fields. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidResponse("runnerd response field must be an object");
  }
  return value as Record<string, unknown>;
}

/** Require text fields from runner responses without coercion. */
function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  if (typeof field !== "string") {
    throw invalidResponse(`runnerd response ${key} must be a string`);
  }
  return field;
}

/** Require explicit boolean protocol flags, including retryability and outcome certainty. */
function booleanField(value: Record<string, unknown>, key: string): boolean {
  const field = value[key];
  if (typeof field !== "boolean") {
    throw invalidResponse(`runnerd response ${key} must be a boolean`);
  }
  return field;
}

/** Decode the runner’s repository, branch and attempt binding as typed string coordinates. */
function parseWorktreeRecord(value: unknown): RunnerWorktreeRecord {
  const item = record(value);
  return {
    repository: stringField(item, "repository"),
    executionRoot: stringField(item, "executionRoot"),
    path: stringField(item, "path"),
    attemptId: stringField(item, "attemptId"),
    branch: stringField(item, "branch"),
    baseSha: stringField(item, "baseSha"),
    initialHead: stringField(item, "initialHead"),
  };
}

/** Validate declared isolation vocabulary, termination and warning fields before decoding captured output. */
function parseCommandOutcome(value: unknown): RunnerCommandOutcome {
  const item = record(value);
  const isolation = record(item.isolation);
  const profile = stringField(isolation, "profile");
  const mechanism = stringField(isolation, "mechanism");
  if (!isIsolationProfile(profile) || !isIsolationMechanism(mechanism)) {
    throw invalidResponse("runnerd returned an unknown isolation attestation");
  }
  const evidence = isolation.evidence;
  const warnings = item.warnings;
  if (
    !Array.isArray(evidence) ||
    !evidence.every((entry) => typeof entry === "string") ||
    !Array.isArray(warnings)
  ) {
    throw invalidResponse("runnerd returned malformed isolation evidence");
  }
  const termination = stringField(item, "termination");
  if (
    termination !== "exited" &&
    termination !== "timedOut" &&
    termination !== "cancelled"
  ) {
    throw invalidResponse("runnerd returned an unknown termination reason");
  }
  const statusCode = item.statusCode;
  if (statusCode !== null && typeof statusCode !== "number") {
    throw invalidResponse("runnerd statusCode must be a number or null");
  }
  return {
    isolation: { profile, mechanism, evidence },
    warnings: warnings.map((warning) => {
      const item = record(warning);
      const trustEvidenceRef = item.trustEvidenceRef;
      if (
        trustEvidenceRef !== undefined &&
        typeof trustEvidenceRef !== "string"
      ) {
        throw invalidResponse("runnerd warning trustEvidenceRef must be a string");
      }
      return {
        code: stringField(item, "code"),
        ...(trustEvidenceRef === undefined ? {} : { trustEvidenceRef }),
      };
    }),
    termination,
    statusCode,
    stdout: decodeBase64(stringField(item, "stdoutBase64")),
    stderr: decodeBase64(stringField(item, "stderrBase64")),
  };
}

/** Require canonical base64 so malformed output is not silently accepted by Node’s permissive decoder. */
function decodeBase64(value: string): Uint8Array {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw invalidResponse("runnerd returned non-canonical base64");
  }
  return bytes;
}

/** Restrict reported isolation profiles to the RunnerPort contract. */
function isIsolationProfile(
  value: string,
): value is RunnerCommandOutcome["isolation"]["profile"] {
  return [
    "readOnlyInspect",
    "trustedLocalProcess",
    "containerStrong",
    "microvmHardened",
  ].includes(value);
}

/** Restrict reported native isolation mechanisms to supported attestation labels. */
function isIsolationMechanism(
  value: string,
): value is RunnerCommandOutcome["isolation"]["mechanism"] {
  return [
    "windowsJobObject",
    "windowsNativeRestrictedUser",
    "windowsHyperVContainer",
  ].includes(value);
}
