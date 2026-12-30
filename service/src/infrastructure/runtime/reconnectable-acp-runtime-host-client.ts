/** Lease an authenticated HTTP/SSE connection to an independently supervised ACP runtime. Reattach to retained execution and replay observations; replace a host only after native stop proof, reporting its unknown tool outcomes (ADR-388). */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { ADJUSTABLE_LIMITS, type AgentTaskBinding } from "../../domain/index.js";
import { reportRuntimeOperationReceipts, unknownOutcomeNotice, type RuntimeRecoveryWarningCallback,
  type RuntimeTerminalSubmissionLookup } from "./runtime-service-recovery-receipts.js";
import { selectedOpenCodeProvider } from "./open-code-provider-route.js";
import { AcpRuntimeHostClientError, type AcpRuntimeHostClientPort, type AcpRuntimeHostEvent,
  type AcpRuntimeHostObservation, type StdioAcpRuntimeHostClientOptions } from "./acp-runtime-host-client.js";
import { MCP_TRACE_CURSOR_HEADER, McpCallTraceReceiver, type McpCallTraceCallback } from "./mcp-call-trace.js";
import { observeTurnTiming, type TurnTimingCallback } from "./turn-timing.js";

const VERSION = "orchestra.acp-runtime-service.v1";
const MAX_RESPONSE = 1024 * 1024;
const MAX_EVENT_FRAME = 512 * 1024;
// Polling rate and protocol read bounds, not model execution deadlines or retry budgets.
const EVENT_RECONNECT_DELAY_MS = 100;
const MAX_EVENT_RECONNECT_DELAY_MS = 5_000;
const OBSERVATION_READ_TIMEOUT_MS = 10_000;
const connections = new Map<string, Promise<void>>();

export interface RuntimeDescriptor {
  readonly schemaVersion: typeof VERSION;
  readonly instanceId: string;
  readonly configurationDigest: string;
  readonly executionConfigurationDigest?: string;
  readonly runtimeReleaseDigest?: string;
  /** ADR-459: installed executable/version identity, separate from Task execution authority. */
  readonly installedRuntimeDigest?: string;
  readonly binding: AgentTaskBinding;
  readonly baseUrl: string;
  readonly token: string;
  readonly stopped?: boolean;
  /** Last finished execution of this binding, retained across a verified stop to prevent accidental replay. */
  readonly retiredRequestDigest?: string;
  readonly pid?: number;
  /** Exact former owned workspace, retained until its provider record has loaded in the new folder. */
  readonly previousCwd?: string;
}

export interface ReconnectableAcpRuntimeHostClientOptions extends StdioAcpRuntimeHostClientOptions {
  /** Hint to re-read this host's live requests. No permission data or authority crosses the hint. */
  readonly onPermissionPending?: () => void;
  readonly onTurnTiming?: TurnTimingCallback;
  readonly binding: AgentTaskBinding;
  readonly serviceDirectory: string;
  readonly terminalSubmissions?: RuntimeTerminalSubmissionLookup;
  /** Digest of the verified packaged runtime manifest, independent of Task execution settings. */
  readonly runtimeReleaseDigest?: string;
  readonly fetchImpl?: typeof fetch;
  readonly quiesceBeforeRestart?: (attemptId: string) => Promise<void>;
  /** Content-free warnings about a replaced host's tool calls whose result was never observed. */
  readonly onRecoveryWarning?: RuntimeRecoveryWarningCallback;
  readonly isProcessAlive?: (pid: number) => boolean;
  /** Native-owned relocation candidate; accepted only when substituting this cwd reproduces the retained digest. */
  readonly previousCwd?: string | undefined;
}

/** A main-service connection lease; the runtime process belongs to its own supervisor. */
export class ReconnectableAcpRuntimeHostClient implements AcpRuntimeHostClientPort {
  readonly reconnectable = true;
  readonly #fetch: typeof fetch;
  readonly #descriptor: RuntimeDescriptor;
  readonly #lease: string;
  readonly #descriptorPath: string;
  readonly #replayThrough: number;
  readonly #abort = new AbortController();
  readonly #observationAbort = new AbortController();
  readonly #heartbeat: NodeJS.Timeout;
  readonly #diagnostics: McpCallTraceReceiver;
  #closed = false;
  #eventClaimed = false;
  #eventsStarted = false;
  #startEvents: (() => void) | undefined;
  #failure: AcpRuntimeHostClientError | undefined;
  #nativeStopVerified = false;
  #closeFenced = false;
  #heartbeatPending = false;
  #closePromise: Promise<void> | undefined;
  /** Turns that carried the unknown-outcome notice; a replay of one must carry it unchanged. */
  readonly #noticeTurns = new Set<string>();
  #noticeDelivered = false;

  /** Retain the controller lease and replay watermark, and renew the lease without owning the runtime process lifetime. */
  private constructor(descriptor: RuntimeDescriptor, descriptorPath: string, lease: string, fetchImpl: typeof fetch, replayThrough: number,
    private readonly startupRequestTimeoutMs: number,
    private readonly nativeStopTimeoutMs: number,
    private readonly unknownOutcomes: number,
    private readonly isProcessAlive: (pid: number) => boolean = processAlive,
    onDiagnostic?: McpCallTraceCallback, private readonly onTurnTiming?: TurnTimingCallback,
    private readonly onPermissionPending?: () => void) {
    this.#descriptor = descriptor;
    this.#lease = lease;
    this.#descriptorPath = descriptorPath;
    this.#replayThrough = replayThrough;
    this.#fetch = fetchImpl;
    this.#diagnostics = new McpCallTraceReceiver(onDiagnostic);
    this.#heartbeat = setInterval(() => this.#renewLease(), 5_000);
    this.#heartbeat.unref();
  }

  /** Attach to the exact retained runtime, allowing at most one proven-dead-host replacement. */
  static async connect(options: ReconnectableAcpRuntimeHostClientOptions): Promise<ReconnectableAcpRuntimeHostClient> {
    // The sidecar holds the data-root process lease. Serialize its independent
    // clients by physical parent as well: a rotation must never archive another
    // client's new host. In-memory custody disappears safely on service exit.
    await mkdir(dirname(options.serviceDirectory), { recursive: true });
    const key = join(await realpath(dirname(options.serviceDirectory)), "runtime-service");
    const prior = connections.get(key) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    connections.set(key, pending);
    await prior;
    try { return await this.#connect(options, true); }
    finally {
      release();
      if (connections.get(key) === pending) connections.delete(key);
    }
  }

  /** Match execution/configuration identity, serialize first launch and rotate bridge credentials under a fresh controller lease. */
  static async #connect(options: ReconnectableAcpRuntimeHostClientOptions, recoverDeadHost: boolean, relocatedCwd?: string,
    unknownOutcomes = 0, requiredStop?: RuntimeDescriptor): Promise<ReconnectableAcpRuntimeHostClient> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const providerKind = selectedOpenCodeProvider(options.environment, options.agent);
    const environment = {
      ...options.environment,
      ORCHESTRA_MCP_CALL_TRACING: options.onDiagnostic === undefined ? "0" : "1",
      ORCHESTRA_ACP_AGENT: options.agent,
      ORCHESTRA_ACP_STATE_DIR: options.stateDir,
      ORCHESTRA_ACP_DEFAULT_CWD: options.cwd,
      ORCHESTRA_ACP_WORKSPACE_ACCESS: options.workspaceAccess,
      ORCHESTRA_ACP_TURN_TIMEOUT_MS: String(options.turnTimeoutMs ?? 180_000),
      INITIAL_AGENT_MODE: options.workspaceAccess === "readWrite" ? "agent" : "read-only",
      NO_BROWSER: "1",
    };
    const configuredStart = (() => {
      try { return JSON.parse(options.environment["ORCHESTRA_RUNTIME_LIMITS"] ?? "{}")["runtimeStartMs"] as unknown; }
      catch { return undefined; }
    })();
    const startupRequestTimeoutMs = typeof configuredStart === "number" && Number.isSafeInteger(configuredStart) &&
      configuredStart >= 15_000 && configuredStart <= 900_000 ? configuredStart + 5_000 : 95_000;
    const configuredStop = (() => {
      try { return JSON.parse(options.environment["ORCHESTRA_RUNTIME_LIMITS"] ?? "{}")["runtimeStopMs"] as unknown; }
      catch { return undefined; }
    })();
    const stopLimit = ADJUSTABLE_LIMITS.runtimeStopSeconds;
    const nativeStopTimeoutMs = typeof configuredStop === "number" && Number.isSafeInteger(configuredStop) &&
      configuredStop >= stopLimit.minimum * 1_000 && configuredStop <= stopLimit.maximum * 1_000
      ? configuredStop : stopLimit.default * 1_000;
    const executionConfiguration = {
      binding: options.binding, agent: options.agent, cwd: options.cwd,
      workspaceAccess: options.workspaceAccess,
      // Authority credentials rotate on service restart. Execution settings do not.
      model: options.environment["ORCHESTRA_ACP_MODEL"],
      effort: options.environment["ORCHESTRA_ACP_REASONING_EFFORT"],
      speed: options.environment["ORCHESTRA_ACP_SPEED"],
      role: options.environment["ORCHESTRA_AGENT_BRIDGE_ROLE"],
    };
    const executionConfigurationDigest = digest(executionConfiguration);
    const installedIdentity = installedCliIdentity(options.agent, options.environment);
    const installedRuntimeDigest = installedIdentity === undefined ? undefined : digest(installedIdentity);
    const configurationDigest = runtimeConfigurationDigest(executionConfigurationDigest, options.runtimeReleaseDigest, installedRuntimeDigest);
    await mkdir(options.serviceDirectory, { recursive: true });
    if ((await lstat(options.serviceDirectory)).isSymbolicLink() ||
        await realpath(options.serviceDirectory) !== join(await realpath(dirname(options.serviceDirectory)), "runtime-service")) {
      throw failure("ACP_RUNTIME_SERVICE_DIRECTORY_INVALID");
    }
    const descriptorPath = join(options.serviceDirectory, "connection.json");
    let descriptor = await readDescriptor(descriptorPath);
    // Recheck at the point of use. A successor may have replaced the marker after the final poll.
    if (requiredStop && (!descriptor || digest(descriptor) !== digest(requiredStop))) {
      throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
    }
    const retainedDescriptor = descriptor;
    // The retained hint only requires loading existing history in the current cwd.
    // It never authorizes a changed execution digest or an old workspace attach.
    let previousCwd = descriptor?.previousCwd ?? relocatedCwd;
    if (descriptor !== undefined && options.previousCwd !== undefined && isAbsolute(options.previousCwd) && options.previousCwd !== options.cwd) {
      const oldDigest = digest({ ...executionConfiguration, cwd: options.previousCwd });
      const oldConfigurationDigest = runtimeConfigurationDigest(oldDigest, options.runtimeReleaseDigest, installedRuntimeDigest);
      const relocatedIdentity = descriptorIdentity(descriptor, options.binding, oldDigest,
        options.runtimeReleaseDigest, oldConfigurationDigest, installedRuntimeDigest);
      if (relocatedIdentity.executionMatches && (relocatedIdentity.runtimeUpgrade || relocatedIdentity.configurationMatches)) {
        // Never attach changed workspace settings to a live host. A crash must
        // independently prove refused transport and a gone recorded process.
        if (!recoverDeadHost) throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
        if (descriptor.stopped !== true) {
          let refused = false;
          try {
            await fetchImpl(new URL("/runtime/v1/status", descriptor.baseUrl), {
              headers: { Authorization: `Bearer ${descriptor.token}` },
              signal: AbortSignal.timeout(10_000), redirect: "error",
            });
          } catch (error) {
            const cause = error instanceof Error ? error.cause : undefined;
            refused = isRecord(cause) && cause["code"] === "ECONNREFUSED";
          }
          if (!refused || !Number.isSafeInteger(descriptor.pid) || descriptor.pid! < 1 ||
              (options.isProcessAlive ?? processAlive)(descriptor.pid!)) throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
        }
        unknownOutcomes += await quiesceAndReport(options);
        const current = await readDescriptor(descriptorPath);
        if (current === undefined || digest(current) !== digest(descriptor)) throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
        await rename(options.serviceDirectory, `${options.serviceDirectory}-archive-${randomUUID()}`);
        await mkdir(options.serviceDirectory);
        previousCwd = options.previousCwd;
        descriptor = undefined;
      }
    }
    if (descriptor?.stopped === true) {
      const identity = descriptorIdentity(descriptor, options.binding, executionConfigurationDigest,
        options.runtimeReleaseDigest, configurationDigest, installedRuntimeDigest);
      if (!identity.executionMatches || (!identity.runtimeUpgrade && !identity.configurationMatches)) {
        throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
      }
      unknownOutcomes += await quiesceAndReport(options);
      const current = await readDescriptor(descriptorPath);
      if (current === undefined || digest(current) !== digest(descriptor)) throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
      await rename(options.serviceDirectory, `${options.serviceDirectory}-archive-${randomUUID()}`);
      await mkdir(options.serviceDirectory);
      descriptor = undefined;
    }
    if (descriptor === undefined) {
      const lockPath = join(options.serviceDirectory, "launch.json");
      let lock;
      try { lock = await open(lockPath, "wx", 0o600); }
      catch { throw failure("ACP_RUNTIME_SERVICE_START_UNCONFIRMED"); }
      const instanceId = randomUUID();
      const bootstrapPath = join(options.serviceDirectory, `bootstrap-${instanceId}.json`);
      try {
        await lock.writeFile(JSON.stringify({ instanceId, binding: options.binding }));
        await lock.sync();
        const bootstrap = await open(bootstrapPath, "wx", 0o600);
        try {
          await bootstrap.writeFile(JSON.stringify({
            instanceId, token: randomUUID(), launcherPid: process.pid, descriptorPath, configurationDigest, binding: options.binding,
            ...(retainedDescriptor?.stopped && retainedDescriptor.retiredRequestDigest !== undefined
              ? { retiredRequestDigest: retainedDescriptor.retiredRequestDigest } : {}),
            executionConfigurationDigest,
            ...(options.runtimeReleaseDigest === undefined ? {} : { runtimeReleaseDigest: options.runtimeReleaseDigest }),
            ...(installedRuntimeDigest === undefined ? {} : { installedRuntimeDigest }),
            executable: options.executable, runtimeEntry: options.runtimeEntry, cwd: options.cwd,
            environment: { ...environment, ...(previousCwd === undefined ? {} : { ORCHESTRA_ACP_PREVIOUS_CWD: previousCwd }) },
            ...(previousCwd === undefined ? {} : { previousCwd }),
            supervision: options.supervision,
          }));
          await bootstrap.sync();
        } finally { await bootstrap.close(); }

        const child = (options.spawnProcess ?? spawn)(options.executable,
          [join(dirname(options.runtimeEntry), "service.js"), bootstrapPath], {
            cwd: dirname(options.runtimeEntry), env: options.environment,
            stdio: "ignore", detached: true, windowsHide: true,
          });
        let startFailed = false;
        child.once("error", () => { startFailed = true; });
        child.unref();
        for (let poll = 0; poll < 100 && descriptor === undefined; poll += 1) {
          if (startFailed) throw failure("ACP_RUNTIME_SERVICE_START_FAILED");
          descriptor = await readDescriptor(descriptorPath);
          if (descriptor === undefined) await new Promise(resolve => setTimeout(resolve, 50));
        }
      } finally { await lock.close(); }
      if (descriptor === undefined) throw failure("ACP_RUNTIME_SERVICE_START_UNCONFIRMED");
    }
    const identity = descriptorIdentity(descriptor, options.binding, executionConfigurationDigest,
      options.runtimeReleaseDigest, configurationDigest, installedRuntimeDigest);
    if (!identity.executionMatches || (!identity.runtimeUpgrade && !identity.configurationMatches)) {
      throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
    }
    const bridgeUrl = options.environment["ORCHESTRA_AGENT_BRIDGE_URL"];
    const bridgeToken = options.environment["ORCHESTRA_AGENT_BRIDGE_TOKEN"];
    let response: Response;
    let result: Record<string, unknown>;
    try {
      response = await fetchImpl(new URL("/runtime/v1/attach", descriptor.baseUrl), {
        method: "POST", headers: { Authorization: `Bearer ${descriptor.token}`, "Content-Type": "application/json",
          ...(options.onDiagnostic === undefined ? {} : { [MCP_TRACE_CURSOR_HEADER]: "0" }) },
        body: JSON.stringify({ controllerId: randomUUID(), controllerPid: process.pid, binding: options.binding,
          configurationDigest: identity.runtimeUpgrade ? descriptor.configurationDigest : configurationDigest,
          ...(providerKind === undefined ? {} : { provider: { kind: providerKind,
            baseUrl: options.environment[`ORCHESTRA_${providerKind.toUpperCase()}_BASE_URL`], token: options.environment[`ORCHESTRA_${providerKind.toUpperCase()}_ROUTE_TOKEN`] } }),
          ...(bridgeUrl === undefined || bridgeToken === undefined ? {} : { bridge: { baseUrl: bridgeUrl, token: bridgeToken } }) }),
        signal: AbortSignal.timeout(10_000), redirect: "error",
      });
      result = await responseBody(response, undefined, true);
    } catch (error) {
      if (error instanceof AcpRuntimeHostClientError) throw error;
      const cause = error instanceof Error ? error.cause : undefined;
      const code = isRecord(cause) ? cause["code"] : undefined;
      // A retiring host closes sockets before publishing its native stop marker. A dropped
      // attach (including a partial response) is never permission to retransmit a command.
      if (recoverDeadHost && descriptor === retainedDescriptor &&
          (code === "ECONNRESET" || code === "UND_ERR_SOCKET" || error instanceof EventStreamTransportError)) {
        const proof = await retirementProof(descriptorPath, descriptor, nativeStopTimeoutMs, fetchImpl);
        if (proof) return this.#connect(options, false, previousCwd, unknownOutcomes, proof);
      }
      // A crash cannot write the ordinary stopped marker. Only replace a retained
      // host when its port refuses connections AND its process is provably gone.
      // Timeouts, live/reused PIDs and uncertain effects retain their real fences.
      const pid = descriptor.pid;
      if (!recoverDeadHost || descriptor !== retainedDescriptor ||
          code !== "ECONNREFUSED" ||
          !Number.isSafeInteger(pid) || pid! < 1 ||
          (options.isProcessAlive ?? processAlive)(pid!)) {
        throw failure("ACP_RUNTIME_RECONNECT_UNAVAILABLE");
      }
      const current = await readDescriptor(descriptorPath);
      // The listener can disappear before this check reads a verified retirement.
      // Preserve its replay fence through the normal stopped-host handoff.
      if (current?.instanceId === descriptor.instanceId && current?.stopped === true) {
        return this.#connect(options, false, previousCwd, unknownOutcomes, current);
      }
      unknownOutcomes += await quiesceAndReport(options);
      const currentIdentity = current === undefined ? undefined : descriptorIdentity(current, options.binding,
        executionConfigurationDigest, options.runtimeReleaseDigest, configurationDigest, installedRuntimeDigest);
      if (current?.instanceId !== descriptor.instanceId || currentIdentity === undefined ||
          !currentIdentity.executionMatches || (!currentIdentity.runtimeUpgrade && !currentIdentity.configurationMatches)) {
        throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
      }
      const afterStop = await readDescriptor(descriptorPath);
      if (!afterStop || digest(afterStop) !== digest(current)) throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
      await rename(options.serviceDirectory, `${options.serviceDirectory}-archive-${randomUUID()}`);
      return this.#connect(options, false, previousCwd, unknownOutcomes);
    }
    if (!response.ok) {
      if (recoverDeadHost && responseReason(result) === "ACP_RUNTIME_HOST_CLOSED") {
        const proof = await retirementProof(descriptorPath, descriptor, nativeStopTimeoutMs);
        if (proof) return this.#connect(options, false, previousCwd, unknownOutcomes, proof);
      }
      throw failure(responseReason(result));
    }
    if (typeof result["lease"] !== "string") throw failure("ACP_RUNTIME_CONTROLLER_INVALID");
    const status = result["status"];
    const client = new ReconnectableAcpRuntimeHostClient(descriptor, descriptorPath, result["lease"], fetchImpl,
      isRecord(status) && Number.isSafeInteger(status["sequence"]) ? status["sequence"] as number : 0, startupRequestTimeoutMs, nativeStopTimeoutMs,
      unknownOutcomes, options.isProcessAlive, options.onDiagnostic, options.onTurnTiming, options.onPermissionPending);
    client.#diagnostics.snapshot(result["diagnostics"]);
    // A finished turn has no active execution; refresh its packaged tools or installed CLI before another turn starts.
    if (identity.runtimeUpgrade && isRecord(status) && ["ready", "finished", "failed"].includes(String(status["state"]))) {
      await client.close();
      unknownOutcomes += await quiesceAndReport(options);
      const current = await readDescriptor(descriptorPath);
      if (current?.instanceId !== descriptor.instanceId || current.stopped !== true) {
        throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
      }
      await rename(options.serviceDirectory, `${options.serviceDirectory}-archive-${randomUUID()}`);
      return this.#connect(options, false, previousCwd, unknownOutcomes);
    }
    if (isRecord(status) && status["state"] === "failed") {
      // This just-attached client already owns a heartbeat. Release its exact lease and
      // obtain native stop proof before returning failure; otherwise recovery leaks custody.
      await client.close();
      throw failure(typeof status["reasonCode"] === "string" ? status["reasonCode"] : "ACP_RUNTIME_HOST_FAILED");
    }
    return client;
  }

  /** Send one leased command; start event consumption only after a turn-start or turn-attach receipt arrives. */
  async request<T>(method: string, params: Readonly<Record<string, unknown>>): Promise<T> {
    // A retained session can outlive its native host. Exact persisted stop proof
    // settles session cleanup without contacting the dead endpoint or replaying work.
    if (method === "session.close" && await this.#verifyNativeStop()) return {} as T;
    if (this.#closed) throw failure("ACP_RUNTIME_CONNECTION_CLOSED");
    if (this.#failure) throw this.#failure;
    const notice = this.#unknownOutcomeNotice(method, params);
    const body = await this.#request(method, notice === undefined ? params : { ...params, text: `${notice}\n\n${String(params["text"])}` });
    if (notice !== undefined) this.#noticeDelivered = true;
    if (method === "turn.start" || method === "turn.attach") {
      this.#eventsStarted = true;
      this.#startEvents?.();
    }
    return body["result"] as T;
  }

  /** ADR-388: after a host replacement, the next started turn opens with the unknown-outcome notice; a replay of that turn carries it unchanged. */
  #unknownOutcomeNotice(method: string, params: Readonly<Record<string, unknown>>): string | undefined {
    if (method !== "turn.start" || this.unknownOutcomes === 0 || typeof params["text"] !== "string") return undefined;
    const turn = JSON.stringify([params["sessionKey"], params["requestId"]]);
    if (!this.#noticeTurns.has(turn)) {
      if (this.#noticeDelivered || this.#noticeTurns.size >= 16) return undefined;
      this.#noticeTurns.add(turn);
    }
    return unknownOutcomeNotice(this.unknownOutcomes);
  }

  /** A missed heartbeat is not execution evidence. The next leased operation revalidates custody; terminal fences stay latched. */
  async #renewLease(): Promise<void> {
    if (this.#closed || this.#failure !== undefined || this.#heartbeatPending) return;
    this.#heartbeatPending = true;
    try {
      await this.#post("/runtime/v1/heartbeat", {}, 5_000);
    } catch (error) {
      const failed = runtimeError(error);
      if (failed.reasonCode !== "ACP_RUNTIME_RECONNECT_UNAVAILABLE") this.#failure ??= failed;
    } finally {
      this.#heartbeatPending = false;
    }
  }

  /** Only the read-only execution lookup may be repeated, under the same lease and exact request identity. Never replay a command. */
  async #request(method: string, params: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const lookup = method === "execution.restore";
    const attempts = lookup ? 2 : 1;
    for (let attempt = 0; ; attempt += 1) {
      if (this.#closed) throw failure("ACP_RUNTIME_CONNECTION_CLOSED");
      if (this.#failure) throw this.#failure;
      try {
        const startup = ["health", "capabilities", "models.list", "session.start"].includes(method);
        // A retained host may have started with an older preference. Carry the
        // current wait budget outside session params and their deduplication digest.
        return await this.#post("/runtime/v1/request", { method, params,
          ...(startup ? { startupTimeoutMs: this.startupRequestTimeoutMs - 5_000 } : {}) }, method.startsWith("permissions.") ? 5_000 : lookup ? 10_000
          : startup ? this.startupRequestTimeoutMs : 95_000);
      } catch (error) {
        const failed = runtimeError(error);
        if (attempt + 1 >= attempts || failed.reasonCode !== "ACP_RUNTIME_RECONNECT_UNAVAILABLE") throw failed;
      }
    }
  }

  /** Keep observing the exact execution after socket loss; only validated events advance its cursor. */
  async *events(): AsyncIterable<AcpRuntimeHostEvent> {
    if (this.#eventClaimed) throw failure("ACP_RUNTIME_EVENT_READER_ALREADY_ACTIVE");
    this.#eventClaimed = true;
    if (!this.#eventsStarted && !this.#closed) await new Promise<void>(resolve => { this.#startEvents = resolve; });
    let cursor = 0;
    let reconnectDelayMs = EVENT_RECONNECT_DELAY_MS;
    let terminal: { readonly sequence: number; readonly reasonCode: string } | undefined;
    try {
      while (!this.#closed) {
        if (this.#failure) throw this.#failure;
        // A proven failed host gets one final bounded journal drain. A healthy or
        // unavailable host has no transport retry counter that can end its work.
        const signal = terminal === undefined ? this.#observationAbort.signal
          : AbortSignal.any([this.#observationAbort.signal, AbortSignal.timeout(OBSERVATION_READ_TIMEOUT_MS)]);
        try {
          let response: Response;
          try {
            response = await this.#fetch(new URL(`/runtime/v1/events?after=${cursor}`, this.#descriptor.baseUrl), {
              headers: this.#headers(), signal, redirect: "manual",
            });
          } catch (error) { throw eventTransportError(error); }
          // HTTP refusal and protocol validation remain terminal even when their
          // error bodies are interrupted. Only successful SSE byte reads retry.
          if (response.status >= 300 && response.status < 400) throw failure("ACP_RUNTIME_REDIRECT_REJECTED");
          if (!response.ok) throw failure(responseReason(await responseBody(response, signal)));
          if (!response.body) throw failure("ACP_RUNTIME_RESPONSE_INVALID");
          const decoder = new TextDecoder();
          let pending = "";
          for await (const bytes of eventStreamBytes(response.body, signal)) {
            pending += decoder.decode(bytes, { stream: true });
            for (;;) {
              const end = pending.indexOf("\n\n");
              if (end < 0) break;
              const frame = pending.slice(0, end);
              pending = pending.slice(end + 2);
              if (Buffer.byteLength(frame) > MAX_EVENT_FRAME) throw failure("ACP_RUNTIME_EVENT_FRAME_TOO_LARGE");
              // Like a heartbeat, a wake-up has no sequence and must never affect execution replay.
              if (frame === ": permission-pending") {
                try { this.onPermissionPending?.(); } catch { /* Background discovery is the fallback. */ }
                continue;
              }
              const data = frame.split("\n").find(line => line.startsWith("data: "))?.slice(6);
              if (data === undefined) continue;
              const value = JSON.parse(data) as Record<string, unknown>;
              if (frame.includes("event: failure")) throw failure(typeof value["code"] === "string" ? value["code"] : "ACP_RUNTIME_HOST_FAILED");
              const sequence = value["sequence"];
              if (!Number.isSafeInteger(sequence) || sequence !== cursor + 1 || !isRecord(value["payload"])) {
                throw failure("ACP_RUNTIME_EVENT_SEQUENCE_INVALID");
              }
              cursor = sequence as number;
              reconnectDelayMs = EVENT_RECONNECT_DELAY_MS;
              // Reattaching replays history. Only newly observed turns count toward current performance.
              if (this.onTurnTiming && cursor > this.#replayThrough && value["turnTiming"] !== undefined) {
                observeTurnTiming(value["turnTiming"], value["payload"], cursor, this.onTurnTiming);
              }
              yield { kind: "event", payload: { ...value["payload"], runtimeSequence: sequence,
                observedAt: value["observedAt"], ...(cursor <= this.#replayThrough ? { replayed: true } : {}) } as unknown as AcpRuntimeHostObservation };
              if (terminal !== undefined && cursor >= terminal.sequence) throw failure(terminal.reasonCode);
            }
            if (Buffer.byteLength(pending) > MAX_EVENT_FRAME) throw failure("ACP_RUNTIME_EVENT_FRAME_TOO_LARGE");
          }
        } catch (error) {
          if (this.#closed) break;
          if (!(error instanceof EventStreamTransportError)) throw error;
          if (terminal !== undefined) throw failure(terminal.reasonCode);
        }
        if (terminal !== undefined) throw failure(terminal.reasonCode);
        // Empty EOF and transport availability are not model activity. Cap the
        // observation rate without renewing any execution or spending allowance.
        if (!this.#closed) await eventReconnectDelay(this.#observationAbort.signal, reconnectDelayMs);
        reconnectDelayMs = Math.min(MAX_EVENT_RECONNECT_DELAY_MS, reconnectDelayMs * 2);
        if (this.#closed) break;
        try {
          terminal = await this.#eventStatus(cursor);
          if (terminal !== undefined && terminal.sequence === cursor) throw failure(terminal.reasonCode);
        } catch (error) {
          if (this.#closed) break;
          if (!(error instanceof EventStreamTransportError)) throw error;
          // Unavailable status proves neither host failure nor progress. Keep
          // the exact lease and cursor; the next SSE read still checks custody.
        }
      }
    } catch (error) {
      if (!this.#closed) {
        const failed = runtimeError(error);
        this.#failure = failed;
        yield { kind: "failure", code: failed.code,
          reasonCode: failed.reasonCode, retryable: failed.retryable };
      }
    }
    yield { kind: "disconnected" };
  }

  /** Authenticate host truth without renewing its controller lease or treating status as execution progress. */
  async #eventStatus(cursor: number): Promise<{ readonly sequence: number; readonly reasonCode: string } | undefined> {
    const signal = AbortSignal.any([this.#observationAbort.signal, AbortSignal.timeout(OBSERVATION_READ_TIMEOUT_MS)]);
    let response: Response;
    try {
      response = await this.#fetch(new URL("/runtime/v1/status", this.#descriptor.baseUrl), {
        headers: this.#headers(), signal, redirect: "manual",
      });
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const pid = this.#descriptor.pid;
      if (isRecord(cause) && cause["code"] === "ECONNREFUSED" && Number.isSafeInteger(pid) && pid! > 0 &&
          !this.isProcessAlive(pid!)) {
        const retained = await readDescriptor(this.#descriptorPath);
        if (retained?.instanceId === this.#descriptor.instanceId && digest(retained.binding) === digest(this.#descriptor.binding)) {
          return { sequence: cursor, reasonCode: "ACP_RUNTIME_HOST_EXITED" };
        }
      }
      throw eventTransportError(error);
    }
    // A refusal remains terminal even if its response body is interrupted.
    if (response.status >= 300 && response.status < 400) throw failure("ACP_RUNTIME_REDIRECT_REJECTED");
    if (!response.ok) throw failure(responseReason(await responseBody(response, signal)));
    let status: Record<string, unknown>;
    try { status = await responseBody(response, signal, true); }
    catch (error) { throw eventTransportError(error); }
    if (status["schemaVersion"] !== VERSION || !isRecord(status["binding"]) || digest(status["binding"]) !== digest(this.#descriptor.binding)) {
      throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
    }
    this.#diagnostics.snapshot(status["diagnostics"]);
    if (!["failed", "waitingForController", "working", "finished", "ready"].includes(String(status["state"]))) {
      throw failure("ACP_RUNTIME_RESPONSE_INVALID");
    }
    const sequence = status["sequence"];
    if (!Number.isSafeInteger(sequence) || (sequence as number) < cursor) throw failure("ACP_RUNTIME_EVENT_SEQUENCE_INVALID");
    return status["state"] === "failed" ? { sequence: sequence as number,
      reasonCode: typeof status["reasonCode"] === "string" ? status["reasonCode"] : "ACP_RUNTIME_HOST_FAILED" } : undefined;
  }

  /** Share a single shutdown promise so concurrent callers cannot duplicate lifecycle commands. */
  close(): Promise<void> {
    this.#closePromise ??= this.#close();
    return this.#closePromise;
  }

  /** Preserve authenticated terminal host truth even when closing interrupts its SSE delivery. */
  get terminalFailure(): Extract<AcpRuntimeHostEvent, { readonly kind: "failure" }> | undefined {
    const failed = this.#failure;
    return failed === undefined ? undefined : { kind: "failure", retryable: failed.retryable,
      code: failed.code, reasonCode: failed.reasonCode };
  }

  /** Stop remains available after a latched failure, but lease release alone cannot prove native termination. */
  async stopFailedRuntime(): Promise<boolean> {
    if (this.#failure === undefined) {
      // The host can fail before its terminal SSE frame is consumed. A failed
      // cancellation alone is insufficient: check the authenticated host truth.
      if (this.#closed) return false;
      const response = await this.#fetch(new URL("/runtime/v1/status", this.#descriptor.baseUrl), {
        headers: this.#headers(), redirect: "error",
        signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(10_000)]),
      });
      const status = await responseBody(response);
      if (!response.ok) throw failure(responseReason(status));
      if (status["schemaVersion"] !== VERSION || digest(status["binding"]) !== digest(this.#descriptor.binding)) {
        throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
      }
      this.#diagnostics.snapshot(status["diagnostics"]);
      if (status["state"] !== "failed") return false;
      this.#failure = failure(typeof status["reasonCode"] === "string" ? status["reasonCode"] : "ACP_RUNTIME_HOST_FAILED");
    }
    try {
      await this.close();
    } catch (error) {
      // A later explicit Stop may observe proof written after the first bounded
      // cleanup wait. Recheck that exact descriptor without replaying shutdown.
      if (!await this.#verifyNativeStop()) throw error;
    }
    if (!this.#nativeStopVerified) {
      throw failure(this.#closeFenced ? "ACP_RUNTIME_CONTROLLER_FENCED" : "ACP_PROCESS_STOP_UNCONFIRMED");
    }
    return true;
  }

  /** Request shutdown under this lease and require its stopped marker; a fenced predecessor cannot terminate its successor. */
  async #close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#heartbeat);
    this.#observationAbort.abort();
    this.#startEvents?.();
    // A transport error does not revoke ownership. The runtime validates this
    // exact controller lease; a replaced controller still cannot stop its successor.
    let closing = false;
    try {
      if (await this.#verifyNativeStop()) return;
      await this.#post("/runtime/v1/request", { method: "shutdown", params: {} }, 10_000);
      closing = true;
    } catch (error) {
      // The host may have persisted its exact stop before its shutdown reply was lost.
      if (await this.#verifyNativeStop()) return;
      const failure = runtimeError(error);
      if (failure.reasonCode !== "ACP_RUNTIME_CONTROLLER_FENCED") throw failure;
      this.#closeFenced = true;
    } finally {
      this.#abort.abort();
      this.#startEvents?.();
    }
    if (closing) {
      // Native child shutdown and job quiescence may take 10 + 15 seconds.
      // Wait for exact proof within the human's limit, never merely a sent signal.
      for (let poll = 0; poll < Math.ceil(this.nativeStopTimeoutMs / 50); poll += 1) {
        if (await this.#verifyNativeStop()) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (await this.#verifyNativeStop()) return;
      throw failure("ACP_PROCESS_STOP_UNCONFIRMED");
    }
  }

  /** A stopped marker proves only the same host, immutable execution binding and owned process. */
  async #verifyNativeStop(): Promise<boolean> {
    const descriptor = await readDescriptor(this.#descriptorPath);
    if (descriptor === undefined) return false;
    if (descriptor.instanceId !== this.#descriptor.instanceId ||
        descriptor.configurationDigest !== this.#descriptor.configurationDigest ||
        digest(descriptor.binding) !== digest(this.#descriptor.binding) ||
        (this.#descriptor.pid !== undefined && descriptor.pid !== this.#descriptor.pid)) {
      throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
    }
    if (descriptor.stopped !== true) return false;
    this.#nativeStopVerified = true;
    return true;
  }

  /** Present both runtime authentication and the current controller fence on every leased request. */
  #headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.#descriptor.token}`, "X-Orchestra-Runtime-Lease": this.#lease, "Content-Type": "application/json",
      ...(this.#diagnostics.enabled ? { [MCP_TRACE_CURSOR_HEADER]: String(this.#diagnostics.cursor) } : {}) };
  }

  /** Bound command and response bytes, reject redirects and propagate the caller/timeout cancellation without replay. */
  async #post(path: string, body: unknown, timeoutMs = 95_000): Promise<Record<string, unknown>> {
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) > MAX_RESPONSE) throw failure("ACP_RUNTIME_REQUEST_FRAME_TOO_LARGE");
    const response = await this.#fetch(new URL(path, this.#descriptor.baseUrl), {
      method: "POST", headers: this.#headers(), body: encoded,
      signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(timeoutMs)]), redirect: "error",
    });
    const value = await responseBody(response);
    if (!response.ok) throw new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, responseReason(value), undefined,
      isRecord(value["error"]) ? value["error"]["preparationReasonCode"] : undefined);
    this.#diagnostics.snapshot(value["diagnostics"]);
    return value;
  }
}

/** Mark only fetch/read failures, so decoding, size, sequence and host errors cannot enter transport recovery. */
class EventStreamTransportError extends Error {
  constructor(readonly failure: AcpRuntimeHostClientError) { super("ACP_RUNTIME_EVENT_STREAM_INTERRUPTED"); }
}

/** Preserve an already typed refusal instead of treating it as a dropped socket. */
function eventTransportError(error: unknown): AcpRuntimeHostClientError | EventStreamTransportError {
  return error instanceof AcpRuntimeHostClientError ? error : new EventStreamTransportError(runtimeError(error));
}

/** Distinguish a stream read interruption from a consumer's protocol failure and release the read-only reader in either case. */
async function* eventStreamBytes(body: NonNullable<Response["body"]>, signal?: AbortSignal): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      let chunk;
      try { chunk = await eventStreamRead(reader, signal); }
      catch (error) { throw eventTransportError(error); }
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally {
    // The transport's underlying cancel hook can itself remain unavailable.
    // Cleanup must not extend an authenticated terminal deadline or explicit close.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Abort a pending byte read even when a custom fetch stream has not forwarded the request signal. */
function eventStreamRead(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal === undefined) return reader.read();
  return new Promise((resolve, reject) => {
    const aborted = (): void => { cleanup(); reject(signal.reason); };
    const cleanup = (): void => { signal.removeEventListener("abort", aborted); };
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) { aborted(); return; }
    void reader.read().then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

/** Closing the lease cancels the reconnect delay, without waiting or opening another event read. */
function eventReconnectDelay(signal: AbortSignal, delayMs: number): Promise<void> {
  return new Promise(resolve => {
    const finish = (): void => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

/** A socket drop alone allows only a brief marker check. A matching host reporting
 * retirement can take the native stop budget. Only its exact stopped descriptor counts. */
async function retirementProof(path: string, expected: RuntimeDescriptor, timeoutMs: number,
  probe?: typeof fetch): Promise<RuntimeDescriptor | undefined> {
  const stoppedDigest = digest({ ...expected, stopped: true });
  let polls = Math.ceil(timeoutMs / EVENT_RECONNECT_DELAY_MS);
  for (let poll = 0; ; poll++) {
    const current = await readDescriptor(path);
    if (!current || digest({ ...current, stopped: true }) !== stoppedDigest) {
      throw failure("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
    }
    if (current.stopped === true) return current;
    if (poll === 0 && probe) {
      let retiring = false;
      try {
        const response = await probe(new URL("/runtime/v1/status", expected.baseUrl), {
          headers: { Authorization: `Bearer ${expected.token}` }, redirect: "error", signal: AbortSignal.timeout(500),
        });
        const status = await responseBody(response);
        retiring = response.ok && status["schemaVersion"] === VERSION && status["retiring"] === true &&
          digest(status["binding"]) === digest(expected.binding);
      } catch { /* The listener may have closed just before the stopped marker was written. */ }
      if (!retiring) polls = Math.min(polls, 2);
    }
    if (poll >= polls) return undefined;
    await new Promise(resolve => setTimeout(resolve, EVENT_RECONNECT_DELAY_MS));
  }
}

/** Read only a bounded regular descriptor with a loopback endpoint and valid token/digest; only absence permits first launch. */
export async function readDescriptor(path: string): Promise<RuntimeDescriptor | undefined> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw failure("ACP_RUNTIME_DESCRIPTOR_INVALID");
    const value = JSON.parse(await readFile(path, "utf8")) as RuntimeDescriptor;
    const url = new URL(value.baseUrl);
    if (value.schemaVersion !== VERSION || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
        url.username || url.password || url.pathname !== "/" || url.hash || url.search ||
        !/^[a-f0-9-]{36}$/u.test(value.token) || !/^[a-f0-9]{64}$/u.test(value.configurationDigest) ||
        value.executionConfigurationDigest !== undefined && !/^[a-f0-9]{64}$/u.test(value.executionConfigurationDigest) ||
        value.runtimeReleaseDigest !== undefined && !/^[a-f0-9]{64}$/u.test(value.runtimeReleaseDigest) ||
        value.installedRuntimeDigest !== undefined && !/^[a-f0-9]{64}$/u.test(value.installedRuntimeDigest) ||
        value.retiredRequestDigest !== undefined && (typeof value.retiredRequestDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.retiredRequestDigest)) ||
        value.previousCwd !== undefined && (typeof value.previousCwd !== "string" || value.previousCwd.length > 2048 || !isAbsolute(value.previousCwd))) {
      throw failure("ACP_RUNTIME_DESCRIPTOR_INVALID");
    }
    return value;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

/** Bound streamed reply bytes before decoding the required JSON record. */
async function responseBody(response: Response, signal?: AbortSignal, recoverTransport = false): Promise<Record<string, unknown>> {
  if (!response.body) throw failure("ACP_RUNTIME_RESPONSE_INVALID");
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const bytes of eventStreamBytes(response.body, signal)) {
      size += bytes.length;
      if (size > MAX_RESPONSE) throw failure("ACP_RUNTIME_RESPONSE_TOO_LARGE");
      chunks.push(Buffer.from(bytes));
    }
  } catch (error) {
    // An interrupted refusal/command response cannot authorize observation
    // recovery. Only the explicitly read-only successful status body may retry.
    throw !recoverTransport && error instanceof EventStreamTransportError ? error.failure : error;
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw failure("ACP_RUNTIME_RESPONSE_INVALID"); }
  if (!isRecord(value)) throw failure("ACP_RUNTIME_RESPONSE_INVALID");
  return value;
}

/** Extract the service reason when available; otherwise use a stable rejection code. */
function responseReason(value: Record<string, unknown>): string {
  const error = value["error"];
  return isRecord(error) && typeof error["code"] === "string" ? error["code"] : "ACP_RUNTIME_SERVICE_REJECTED";
}

/** Represent reconnect failures as non-retryable at this layer so outer code must reconcile retained execution. */
function failure(code: string): AcpRuntimeHostClientError { return new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, code); }

/** ADR-388: require native stop proof, then count the retained host's sent tool calls without an observed result; they never refuse the replacement. */
async function quiesceAndReport(options: ReconnectableAcpRuntimeHostClientOptions): Promise<number> {
  if (options.quiesceBeforeRestart === undefined) throw failure("ACP_PROCESS_OWNERSHIP_UNAVAILABLE");
  await options.quiesceBeforeRestart(options.binding.attemptId);
  return reportRuntimeOperationReceipts(options.serviceDirectory, options.onRecoveryWarning, options.terminalSubmissions);
}

/** Preserve typed host failures and collapse unknown errors to a content-free reconnect failure. */
function runtimeError(error: unknown): AcpRuntimeHostClientError {
  return error instanceof AcpRuntimeHostClientError ? error : failure("ACP_RUNTIME_RECONNECT_UNAVAILABLE");
}

/** Unknown process status is never evidence that a runtime can be replaced. */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Compare Task execution settings separately from packaged and installed runtimes so safe upgrades do not masquerade as changed work. */
function descriptorIdentity(descriptor: RuntimeDescriptor, binding: AgentTaskBinding,
  executionConfigurationDigest: string, runtimeReleaseDigest: string | undefined, configurationDigest: string,
  installedRuntimeDigest: string | undefined): {
    readonly configurationMatches: boolean;
    readonly executionMatches: boolean;
    readonly runtimeUpgrade: boolean;
  } {
  const bindingMatches = digest(descriptor.binding) === digest(binding);
  const retainedExecutionDigest = descriptor.executionConfigurationDigest ??
    (descriptor.runtimeReleaseDigest === undefined && descriptor.installedRuntimeDigest === undefined ? descriptor.configurationDigest : undefined);
  return {
    configurationMatches: descriptor.configurationDigest === configurationDigest,
    executionMatches: bindingMatches && retainedExecutionDigest === executionConfigurationDigest,
    runtimeUpgrade: (runtimeReleaseDigest !== undefined && descriptor.runtimeReleaseDigest !== runtimeReleaseDigest) ||
      (installedRuntimeDigest !== undefined && descriptor.installedRuntimeDigest !== installedRuntimeDigest),
  };
}

/** Preserve legacy configuration identities until a packaged or exact installed runtime is known. */
function runtimeConfigurationDigest(executionConfigurationDigest: string, runtimeReleaseDigest: string | undefined,
  installedRuntimeDigest: string | undefined): string {
  return runtimeReleaseDigest === undefined && installedRuntimeDigest === undefined ? executionConfigurationDigest
    : digest({ executionConfigurationDigest, ...(runtimeReleaseDigest === undefined ? {} : { runtimeReleaseDigest }),
        ...(installedRuntimeDigest === undefined ? {} : { installedRuntimeDigest }) });
}

/** Accept only service-admitted installed CLI metadata; it changes host reuse, never execution authority. */
function installedCliIdentity(agent: string, environment: Readonly<Record<string, string | undefined>>): object | undefined {
  const encoded = environment["ORCHESTRA_INSTALLED_CLI_IDENTITY"];
  if (encoded === undefined) {
    // Retain the earlier private Codex identity for direct clients while managed hosts use the common envelope.
    const executable = environment["ORCHESTRA_CODEX_EXECUTABLE"];
    return agent === "codex" && executable !== undefined
      ? { executable, version: environment["ORCHESTRA_CODEX_EXECUTABLE_VERSION"] } : undefined;
  }
  if (Buffer.byteLength(encoded, "utf8") > 16 * 1024) throw failure("ACP_INSTALLED_RUNTIME_IDENTITY_INVALID");
  let value: unknown;
  try { value = JSON.parse(encoded); } catch { throw failure("ACP_INSTALLED_RUNTIME_IDENTITY_INVALID"); }
  if (!isRecord(value) ||
      !["codex", "claude", "copilot", "muse"].includes(agent) || value["agent"] !== agent ||
      typeof value["executable"] !== "string" || !isAbsolute(value["executable"]) ||
      value["executable"].length > 8_192 || value["executable"].includes("\0") ||
      value["version"] !== undefined && (typeof value["version"] !== "string" ||
        value["version"].trim().length === 0 || value["version"].length > 1_024 || value["version"].includes("\0")) ||
      !Array.isArray(value["arguments"]) || value["arguments"].length > 32 ||
      !value["arguments"].every((argument: unknown) => typeof argument === "string" &&
        argument.length > 0 && argument.length <= 4_096 && !argument.includes("\0")) ||
      value["fingerprint"] !== undefined && (typeof value["fingerprint"] !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value["fingerprint"])) ||
      value["configHome"] !== undefined && (agent !== "muse" || typeof value["configHome"] !== "string" ||
        !isAbsolute(value["configHome"]) || value["configHome"].length > 8_192 || value["configHome"].includes("\0")) ||
      Object.keys(value).some(key => !["agent", "executable", "version", "arguments", "fingerprint", "configHome"].includes(key))) {
    throw failure("ACP_INSTALLED_RUNTIME_IDENTITY_INVALID");
  }
  return { agent, executable: value["executable"], ...(value["version"] === undefined ? {} : { version: value["version"] }),
    arguments: value["arguments"], ...(value["fingerprint"] === undefined ? {} : { fingerprint: value["fingerprint"] }),
    ...(value["configHome"] === undefined ? {} : { configHome: value["configHome"] }) };
}

/** Reject null, arrays and primitives before reading descriptor or protocol fields. */
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }

/** Hash the serialized execution/configuration input for exact binding comparisons. */
function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
