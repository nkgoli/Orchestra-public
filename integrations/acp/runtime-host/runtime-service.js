/** Own the reconnectable runtime process, controller-authenticated HTTP commands and SSE replay. Keep model-request retry policy separate from MCP effect receipts and native process-stop proof. */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { dirname, join } from "node:path";
import { RuntimeServiceState, RUNTIME_SERVICE_VERSION, runtimeServiceDigest, runtimeServiceError } from "./runtime-service-state.js";
import { fetchProviderResponse, providerFailureResponse, providerRetryOwner } from "./provider-request-retry.js";
import { compactProviderMedia } from "./provider-media-context.js";
import { createProviderUsageCollector } from "./provider-usage.js";
import {
  ProviderConsumptionGuard, parseProviderRequestLimit, parseProviderRequestLimitScope, parseProviderRequestsPerMinute, waitForRequestRoom,
} from "./provider-consumption-guard.js";
import { acceptedTerminalReceipt, terminalRequestIdentity, managerRequestIdentity, mcpToolRequestIdentity } from "./terminal-receipt.js";
import { ShellCommandDeadlines, SHELL_TOOL_TIMEOUT, SHELL_CANCELLATION_GRACE_MS } from "./shell-command-deadline.js";
import { OPEN_CODE_PROVIDERS, selectedOpenCodeProvider } from "./open-code-providers.js";
import { runtimeLimits } from "./runtime-limits.js";
import { AGENT_READ_COMMANDS } from "./agent-session-tools.js";
import { sessionPreparationReason } from "./session-preparation-diagnostics.js";
import { ActivityDeadline, ModelStreamActivity } from "./activity-deadline.js";
import { AcpModelIdle, portableModelIdleApplies } from "./acp-model-idle.js";
import { createNativeAwakeClock } from "./native-awake-clock.js";
import { McpCallTraceJournal, mcpTraceCallId, MCP_CALL_TRACE_HEADER, MCP_TRACE_CURSOR_HEADER } from "./mcp-call-trace.js";
import { mcpReceiptDeadlineMs } from "./mcp-deadline.js";

const HOST_VERSION = "orchestra.acp-runtime-host.v1";
const MAX_FRAME = 256 * 1024;
const MAX_COMMAND = 1024 * 1024;
// Only model requests for a saved media project get room for encoded previews.
// Keep the control channel, tool replies and normal model traffic independently bounded.
const MAX_PROVIDER_REQUEST = 16 * 1024 * 1024;
const MAX_MEDIA_PROVIDER_REQUEST = 64 * 1024 * 1024;
const MAX_PROXY_RESPONSE = 16 * 1024 * 1024;
const MAX_PENDING = 128;
/** Provider requests one host forwards at a time. */
const MAX_PROVIDER_REQUESTS = 8;
/** ADR-340: provider requests one host keeps waiting for the per-minute pace. */
const MAX_PACED_PROVIDER_REQUESTS = 32;
const MCP_RUNTIME_SESSION_HEADER = "X-Orchestra-MCP-Runtime-Session";

/** Only these service-owned endpoints are reads; external tool hints never waive effect custody. */
const OWNED_READ_ROUTES = new Set([
  ...AGENT_READ_COMMANDS.map(command => `POST /agent/v1/manager/${command}`),
  "GET /agent/v1/task/context", "GET /agent/v1/task/related",
  // P10OWNEDREADRECOVERY-01: SDK retrievals run no project commands. Corpus reads retain
  // idempotent retrieval evidence; repository-reference creates a selected record and stays fenced.
  ...["corpus/search", "corpus/fetch", "reports/read", "artifacts/list", "artifacts/read",
    "diagrams/list", "diagrams/read", "designs/list", "designs/read", "designs/skill", "engineering/skill", "diagnostics/read_trace",
    "diagnostics/investigate_failure",
    // ADR-366: a design screen's image (drawn once and kept as a cache) and a design view link change no project state.
    "designs/image", "designs/target"].map(path => `POST /agent/v1/${path}`),
]);

/** Exact owned reads, MCP lifecycle and protocol reads cannot commit model tool effects. */
export function isMcpReadOrLifecycleRequest(path, method, body) {
  if (OWNED_READ_ROUTES.has(`${method} ${path}`)) return true;
  // Starting helpers consumes provider capacity. Collecting an existing batch is an observation only.
  if (path === "/agent/v1/task/helpers" && method === "POST" && body !== undefined) {
    try {
      const request = JSON.parse(body.toString("utf8"));
      if (request?.action === "profiles" && Object.keys(request).length === 1) return true;
      return request?.action === "collect" && typeof request.key === "string" && request.key.length > 0 &&
        Object.keys(request).every(key => key === "action" || key === "key");
    } catch { return false; }
  }
  if (!path.startsWith("/agent/v1/mcp/")) return false;
  // Streamable HTTP opens a GET event stream and closes sessions with DELETE.
  // Neither request invokes a model-selected tool, and the GET may never end.
  if (method === "GET" || method === "DELETE") return true;
  if (method !== "POST" || body === undefined) return false;
  try {
    const message = JSON.parse(body.toString("utf8"));
    if (message === null || Array.isArray(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return false;
    // A client notification, such as the cancel sent when a turn stops, has no ID and no result, and runs no tool;
    // one cut off mid-flight must not leave a receipt that blocks recovery (P10ACPREVIEW-01).
    if (message.method.startsWith("notifications/") && message.id === undefined) return true;
    return ["initialize", "notifications/initialized", "ping", "tools/list", "resources/list", "resources/templates/list",
      "resources/read", "prompts/list", "prompts/get", "completion/complete"].includes(message.method);
  } catch {
    return false;
  }
}

/** One cursor per reader; the bounded journal owns events while the socket drains. */
export class RuntimeEventStream {
  #blocked = false;
  /** Validate the initial replay cursor before HTTP success and resume writes only after downstream drain. */
  constructor(stream, state, after) {
    state.nextEvent(after); // Validate before the caller sends HTTP success headers.
    this.stream = stream;
    this.state = state;
    this.cursor = after;

    /** Release backpressure and continue from the last observation accepted by the socket. */
    const drained = () => { this.#blocked = false; this.flush(); };
    stream.on("drain", drained);
    stream.once("close", () => stream.removeListener("drain", drained));
  }

  /** Advance once per accepted SSE write, pausing on backpressure without copying the remaining journal. */
  flush() {
    while (!this.#blocked && !this.stream.destroyed && !this.stream.writableEnded) {
      const event = this.state.nextEvent(this.cursor);
      if (event === undefined) return;
      // false means accepted but buffered. Advance once, then wait for drain.
      this.#blocked = !this.stream.write(`id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`);
      this.cursor = event.sequence;
    }
  }

  /** A journaled terminal outcome must drain in order, even after its adapter exits. */
  fail(code, terminalJournaled = false) {
    if (terminalJournaled) { this.flush(); return; }
    this.stream.write("event: failure\ndata: " + JSON.stringify({ code }) + "\n\n");
    this.stream.end();
  }

  /** A lossy wake-up only. Never put the request, its ID or a decision into the replay journal. */
  permissionPending() {
    if (!this.#blocked && !this.stream.destroyed && !this.stream.writableEnded) {
      this.#blocked = !this.stream.write(": permission-pending\n\n");
    }
  }

  /** Keep an idle SSE connection alive only when its output buffer can accept another frame. */
  heartbeat() {
    if (!this.#blocked && !this.stream.destroyed && !this.stream.writableEnded) {
      this.#blocked = !this.stream.write(": heartbeat\n\n");
    }
  }
}

/** Independent transport owner. Only the admitted main-service controller supplies work. */
export async function startRuntimeService(config, { bridgeWaitMs, deadlineClock = {}, providerClock = {}, modelClock,
  awakeClockFactory = createNativeAwakeClock } = {}) {
  const state = new RuntimeServiceState({ binding: config.binding, launcherPid: config.launcherPid, retiredRequestDigest: config.retiredRequestDigest,
    now: Date.now, newId: randomUUID,
    timingNow: () => performance.now() });
  const diagnosticJournal = new McpCallTraceJournal();
  const proxyTraces = new Map();
  /** Only opted-in authenticated callers receive the private, independent diagnostic cursor. */
  const withDiagnostics = (request, payload) => {
    const raw = request.headers[MCP_TRACE_CURSOR_HEADER.toLowerCase()];
    if (typeof raw !== "string" || !/^\d{1,16}$/u.test(raw) || !Number.isSafeInteger(Number(raw))) return payload;
    const enriched = { ...payload, diagnostics: diagnosticJournal.snapshot(Number(raw)) };
    // Diagnostics cannot turn a valid control result into a client response-size failure.
    return Buffer.byteLength(JSON.stringify(enriched), "utf8") <= 1024 * 1024 ? enriched : payload;
  };
  const streams = new Map();
  const pending = new Map();
  const turns = new Map();
  const sessions = new Map();
  const discovery = new Map();
  const bridgeWaiters = new Set();
  let bridge;
  let providerRoute;
  let providerServer;
  let providerPending = 0;
  // ADR-340: requests waiting for the per-minute pace hold no provider slot; they are bounded on their own.
  let providerPaced = 0;
  const providerSlotWaiters = new Set();
  const providerConsumption = new ProviderConsumptionGuard(providerClock);
  const providerFences = new Set();
  const providerAborters = new Map();
  let child;
  let closing = false;
  let retiring = false;
  let idleRetirement = false;
  let shellQuarantined = false;
  let quarantineCode = SHELL_TOOL_TIMEOUT;
  let shellCleanupTimer;
  const limits = runtimeLimits(config.environment);
  // Reconnection is part of the caller's tool wait, not a separate five-second failure gate.
  const controllerWaitMs = bridgeWaitMs ?? limits.toolCallMs;
  const compactions = new Map();
  const cancellingTurns = new Set();
  const scheduleDeadline = deadlineClock.schedule ?? setTimeout;
  const clearDeadline = deadlineClock.unschedule ?? clearTimeout;
  // Only model inactivity uses the native awake counter. Shell, tool, compaction
  // and effect/custody deadlines keep their existing clocks and exact semantics.
  const nativeAwakeClock = modelClock === undefined && config.supervision !== undefined
    ? awakeClockFactory({ executable: config.supervision.executable }) : undefined;
  let modelClockWarningRecorded = false;
  const modelDeadlineClock = modelClock ?? (nativeAwakeClock === undefined ? {} : {
    readNow: () => nativeAwakeClock.readNow(),
    clockUnavailable: () => {
      const key = state.activeTurnKey();
      if (modelClockWarningRecorded || key === undefined) return;
      modelClockWarningRecorded = true;
      const split = key.indexOf("\0");
      // One content-free trace notice; clock trouble never becomes model progress
      // or a fabricated provider failure, and cannot fill the replay journal.
      state.observe({ kind: "turn.event", sessionKey: key.slice(0, split), requestId: key.slice(split + 1),
        event: { type: "status", tag: "model_clock_unavailable" } });
      for (const stream of streams.values()) stream.flush();
    },
  });
  const shellDeadlines = new ShellCommandDeadlines({ ...deadlineClock, expired: shellDeadlineExpired });
  // ADR-373: every agent outside OpenCode's provider proxy gets the silence watchdog and the open-tool-call ceiling.
  const portableModelIdle = portableModelIdleApplies(config.environment.ORCHESTRA_ACP_AGENT)
    ? new AcpModelIdle({ ...deadlineClock, modelClock: modelDeadlineClock, startupMs: limits.runtimeStartMs, timeoutMs: limits.modelIdleMs,
      expired: identity => quarantineTurn(identity, "MODEL_IDLE_TIMEOUT"),
      toolOpenMs: limits.toolOpenMs, toolExpired: call => quarantineTurn(call, SHELL_TOOL_TIMEOUT) }) : undefined;
  let input = "";
  let proxyPending = 0;
  const proxyAborters = new Set();
  const pendingProxyDispatches = new Map();
  const decoder = new StringDecoder("utf8");
  const proxyToken = randomUUID();
  const providerToken = `provider-adapter-${randomUUID()}`;
  const providerKind = selectedOpenCodeProvider(config.environment, config.environment.ORCHESTRA_ACP_AGENT);
  const server = createServer((request, response) => {
    void route(request, response).catch(error => {
      if (!response.headersSent) json(response, 409, { error: { code: reason(error), retryable: false,
        ...(sessionPreparationReason(error?.preparationReasonCode) === undefined ? {} : { preparationReasonCode: error.preparationReasonCode }) } });
      else response.destroy();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 32;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const environment = { ...config.environment };
  if (providerKind) {
    providerServer = createServer((request, response) => {
      void proxyProvider(request, response).catch(error => {
        if (response.destroyed) return;
        if (!response.headersSent) {
          const failure = providerFailureResponse(error);
          json(response, failure.status, { error: { ...failure.error,
            ...(failure.error.code === "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE" ? { limitBytes: error.limitBytes ?? MAX_PROVIDER_REQUEST } : {}) } });
        }
        else response.destroy();
      });
    });
    providerServer.maxHeadersCount = 32;
    providerServer.requestTimeout = 30_000;
    providerServer.headersTimeout = 10_000;
    await new Promise((resolve, reject) => { providerServer.once("error", reject); providerServer.listen(0, "127.0.0.1", resolve); });
    environment[`ORCHESTRA_${providerKind.toUpperCase()}_BASE_URL`] = `http://127.0.0.1:${providerServer.address().port}/v1`;
    environment.ORCHESTRA_RUNTIME_PROVIDER_ROUTE_TOKEN = providerToken;
    environment[`ORCHESTRA_${providerKind.toUpperCase()}_ROUTE_TOKEN`] = providerToken;
  }
  if (environment.ORCHESTRA_AGENT_BRIDGE_URL) {
    environment.ORCHESTRA_AGENT_BRIDGE_URL = baseUrl;
    environment.ORCHESTRA_AGENT_BRIDGE_TOKEN = proxyToken;
  }
  const supervision = config.supervision;
  environment.ORCHESTRA_ACP_INDEPENDENT_SERVICE = "1";
  child = spawn(supervision?.executable ?? config.executable,
    supervision ? ["--supervise-acp-runtime", config.executable, config.runtimeEntry,
      supervision.receiptPath, String(process.pid)] : [config.runtimeEntry], {
      cwd: config.cwd, env: environment, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    stream.on("error", () => fail("ACP_RUNTIME_PIPE_FAILED"));
  }
  child.stderr.on("data", () => { /* Provider output never enters operational logs. */ });
  child.once("error", () => fail("ACP_RUNTIME_HOST_START_FAILED"));
  child.once("close", () => { if (!closing) fail("ACP_RUNTIME_HOST_EXITED"); });
  child.stdout.on("data", chunk => {
    if (closing) return;
    input += decoder.write(chunk);
    for (;;) {
      const newline = input.indexOf("\n");
      if (newline < 0) {
        if (Buffer.byteLength(input) > MAX_FRAME) fail("ACP_RUNTIME_EVENT_FRAME_TOO_LARGE");
        break;
      }
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_FRAME) { fail("ACP_RUNTIME_EVENT_FRAME_TOO_LARGE"); break; }
      try {
        const value = JSON.parse(line);
        if (value.protocolVersion !== HOST_VERSION) throw runtimeServiceError("ACP_RUNTIME_FRAME_ENVELOPE_INVALID");
        if (value.kind === "runtime.diagnostic") {
          // These notes cannot revive a turn, renew model inactivity or fill the model replay journal.
          diagnosticJournal.append(value.note);
        } else if (value.kind === "response") {
          const request = pending.get(value.id);
          if (!request) continue;
          pending.delete(value.id);
          clearTimeout(request.timer);
          if (value.ok === true) request.resolve(value.result);
          else request.reject(Object.assign(runtimeServiceError(reason(value.error)), { hostRejected: true, preparationReasonCode: sessionPreparationReason(value.error?.preparationReasonCode) }));
        } else if (["turn.event", "turn.result", "turn.failure", "turn.activity"].includes(value.kind) &&
            typeof value.sessionKey === "string" && typeof value.requestId === "string") {
          // Timeout quarantines the entire adapter; late success cannot revive it.
          if (shellQuarantined) continue;
          const key = `${value.sessionKey}\0${value.requestId}`;
          const cancelling = cancellingTurns.has(key);
          if (value.kind === "turn.event" && value.event?.type === "status" && value.event.tag === "turn_started") {
            state.startTurn(value);
          }
          // A terminal result may arrive after an MCP settlement has already
          // ended this turn. Its private watchers still need to be released.
          if (["turn.result", "turn.failure"].includes(value.kind)) {
            fenceProvider(key);
            portableModelIdle?.cancel(value);
            compactions.get(key)?.deadline.dispose(); compactions.delete(key);
            cancellingTurns.delete(key);
          }
          if (state.isActiveTurn(value) && !cancelling) portableModelIdle?.observe({ ...value,
            ...(value.kind === "turn.activity" ? { kind: "turn.event", event: value.activity } : {}) });
          if (value.kind === "turn.activity") {
            state.observePrivateActivity(value);
            if (state.isActiveTurn(value) && !cancelling) {
              if (providerKind) shellDeadlines.observePermission(value);
              if (value.activity?.type === "tool_call" && value.activity.status === "pending" &&
                  typeof value.activity.toolCallId === "string" && value.activity.toolCallId.startsWith("permission:")) {
                for (const stream of streams.values()) stream.permissionPending();
              }
            }
            continue;
          }
          if (providerKind && state.isActiveTurn(value)) shellDeadlines.observe(value);
          if ((providerKind || portableModelIdle) && state.isActiveTurn(value) && !cancelling) {
            if (value.kind === "turn.event" && value.event?.tag === "compaction_started" && !compactions.has(key)) {
              compactions.set(key, { deadline: new ActivityDeadline({ ...deadlineClock,
                timeoutMs: limits.compactionMs, code: "COMPACTION_TIMEOUT",
                expired: () => quarantineTurn(value, "COMPACTION_TIMEOUT") }) });
            }
            if (value.kind !== "turn.event" || ["compaction_completed", "compaction_cancelled", "compaction_failed"].includes(value.event?.tag)) {
              const compacting = compactions.get(key);
              compacting?.deadline.dispose();
              compactions.delete(key);
              // Pinned OpenCode's /compact returns end_turn even when its
              // summarizer failed. An observed failed provider request prevents
              // a false successful continuation.
              if (value.event?.tag === "compaction_failed" || value.event?.tag === "compaction_completed" && compacting?.failed) {
                quarantineTurn(value, compacting?.tooLarge ? "PROVIDER_REQUEST_TOO_LARGE" : "COMPACTION_FAILED");
                continue;
              }
            }
          }
          if (value.kind === "turn.event" && value.event?.type === "status" &&
              value.event.tag === "repetitive_tool_loop") {
            fenceProvider(`${value.sessionKey}\0${value.requestId}`);
          }
          state.observe(value);
          for (const stream of streams.values()) stream.flush();
        } else throw runtimeServiceError("ACP_RUNTIME_FRAME_SHAPE_INVALID");
      } catch (error) { fail(reason(error)); break; }
    }
  });
  const descriptor = {
    schemaVersion: RUNTIME_SERVICE_VERSION, instanceId: config.instanceId,
    configurationDigest: config.configurationDigest, binding: config.binding,
    ...(config.executionConfigurationDigest === undefined ? {} : {
      executionConfigurationDigest: config.executionConfigurationDigest,
    }),
    ...(config.runtimeReleaseDigest === undefined ? {} : { runtimeReleaseDigest: config.runtimeReleaseDigest }),
    ...(config.installedRuntimeDigest === undefined ? {} : { installedRuntimeDigest: config.installedRuntimeDigest }),
    ...(config.previousCwd === undefined ? {} : { previousCwd: config.previousCwd }),
    ...(config.retiredRequestDigest === undefined ? {} : { retiredRequestDigest: config.retiredRequestDigest }),
    baseUrl, token: config.token, pid: process.pid,
  };
  await atomicJson(config.descriptorPath, descriptor);
  // The heartbeat already owns lease checks. An exited controller may leave a detached
  // runtime behind, but a slow controller or an incomplete turn must stay recoverable.
  const idle = () => !closing && !retiring && state.canRetire() && pending.size === 0 &&
    providerPending === 0 && providerPaced === 0 && proxyPending === 0 && pendingProxyDispatches.size === 0;
  const heartbeat = setInterval(() => {
    if (idle() && state.orphaned()) {
      idleRetirement = true;
      retiring = true;
      void stop();
      return;
    }
    for (const stream of streams.values()) stream.heartbeat();
  }, 5_000);
  heartbeat.unref();
  /** Route process termination through the same owned-resource shutdown path. */
  const stopOnSignal = () => void stop();
  process.once("SIGTERM", stopOnSignal);
  process.once("SIGINT", stopOnSignal);
  return { baseUrl, state, stop };

  /** Authenticate the appropriate runtime or bridge token and fence controller operations before and after asynchronous work. */
  async function route(request, response) {
    const url = new URL(request.url ?? "/", baseUrl);
    if (url.origin !== baseUrl) throw runtimeServiceError("ACP_RUNTIME_ROUTE_INVALID");
    if (url.pathname.startsWith("/agent/v1/")) {
      if (!authorized(request, proxyToken)) { json(response, 401, { error: { code: "UNAUTHORIZED" } }); return; }
      if (retiring) throw runtimeServiceError("ACP_RUNTIME_HOST_CLOSED");
      await proxy(request, response, url);
      return;
    }
    if (!authorized(request, config.token)) { json(response, 401, { error: { code: "UNAUTHORIZED" } }); return; }
    if (retiring && url.pathname !== "/runtime/v1/status") throw runtimeServiceError("ACP_RUNTIME_HOST_CLOSED");
    if (request.method === "GET" && url.pathname === "/runtime/v1/status") {
      json(response, 200, withDiagnostics(request, retiring ? { ...state.status(), retiring: true } : state.status()));
      return;
    }
    if (request.method === "POST" && url.pathname === "/runtime/v1/retire-idle") {
      const body = await readJson(request);
      if (runtimeServiceDigest(body.binding) !== runtimeServiceDigest(config.binding) ||
          body.configurationDigest !== config.configurationDigest) {
        throw runtimeServiceError("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
      }
      if (!idle()) {
        throw runtimeServiceError("ACP_RUNTIME_RETIRE_NOT_IDLE");
      }
      // Fence a concurrent attach before scheduling the owned shutdown. The stopped
      // descriptor remains the positive process-exit proof for the new controller.
      idleRetirement = true;
      retiring = true;
      json(response, 202, { retiring: true });
      setImmediate(() => void stop());
      return;
    }
    if (request.method === "POST" && url.pathname === "/runtime/v1/attach") {
      if (closing || retiring) throw runtimeServiceError("ACP_RUNTIME_HOST_CLOSED");
      const body = await readJson(request);
      if (runtimeServiceDigest(body.binding) !== runtimeServiceDigest(config.binding) ||
          body.configurationDigest !== config.configurationDigest) throw runtimeServiceError("ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
      const nextBridge = body.bridge === undefined ? undefined : validateBridge(body.bridge);
      const nextProvider = providerKind === undefined ? undefined : validateProviderRoute(body.provider, providerKind);
      // Retirement can win while a slow attach body is being read.
      if (closing || retiring) throw runtimeServiceError("ACP_RUNTIME_HOST_CLOSED");
      const controller = state.attach(body.controllerId, body.controllerPid);
      bridge = nextBridge;
      providerRoute = nextProvider;
      for (const stream of streams.keys()) stream.destroy();
      for (const waiter of bridgeWaiters) waiter();
      json(response, 200, withDiagnostics(request, { lease: controller.lease, epoch: controller.epoch, status: state.status() }));
      return;
    }
    const lease = request.headers["x-orchestra-runtime-lease"];
    state.requireController(lease);
    if (request.method === "POST" && url.pathname === "/runtime/v1/heartbeat") {
      state.renew(lease);
      for (const waiter of bridgeWaiters) waiter();
      json(response, 200, withDiagnostics(request, { renewed: true }));
    } else if (request.method === "POST" && url.pathname === "/runtime/v1/request") {
      const body = await readJson(request);
      if (closing || retiring) throw runtimeServiceError("ACP_RUNTIME_HOST_CLOSED");
      state.requireController(lease); // The body can arrive after another controller attaches.
      const startup = ["health", "capabilities", "models.list", "session.start"].includes(body.method);
      if (startup && body.startupTimeoutMs !== undefined && (!Number.isSafeInteger(body.startupTimeoutMs) ||
          body.startupTimeoutMs < 15_000 || body.startupTimeoutMs > 900_000)) throw runtimeServiceError("ACP_RUNTIME_STARTUP_LIMIT_INVALID");
      const result = await dispatch(body.method, body.params ?? {}, lease, startup ? body.startupTimeoutMs : undefined);
      state.requireController(lease);
      json(response, 200, withDiagnostics(request, { result }));
    } else if (request.method === "GET" && url.pathname === "/runtime/v1/events") {
      if (streams.size >= 8) throw runtimeServiceError("ACP_RUNTIME_EVENT_READER_LIMIT");
      const stream = new RuntimeEventStream(response, state, Number(url.searchParams.get("after") ?? "0"));
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      streams.set(response, stream);
      response.once("close", () => streams.delete(response));
      stream.flush();
    } else throw runtimeServiceError("ACP_RUNTIME_ROUTE_INVALID");
  }

  /** Stop in-flight inference for one turn while allowing a later authorized continuation. */
  function fenceProvider(key, traceReason = "MCP_TURN_ENDED") {
    providerFences.add(key);
    for (const trace of proxyTraces.values()) if (trace.owner === key) trace.stop(traceReason);
    // Stop cancels only this turn's undispatched calls; sent effects still drain their one response.
    for (const [abort, owner] of pendingProxyDispatches) if (owner === key) abort.abort();
    for (const aborter of providerAborters.get(key) ?? []) aborter.abort();
  }

  /** Fence first, report the uncertain command once, then bound cancellation outside the hung adapter. */
  function shellDeadlineExpired(call) {
    quarantineTurn(call, SHELL_TOOL_TIMEOUT);
  }

  /** Journal one terminal cause, fence new effects, and retire the exact owned adapter. */
  function quarantineTurn(call, code) {
    if (closing || shellQuarantined || !state.isActiveTurn(call)) return;
    shellQuarantined = true;
    quarantineCode = code;
    shellDeadlines.dispose();
    portableModelIdle?.dispose();
    for (const entry of compactions.values()) entry.deadline.dispose();
    compactions.clear();
    fenceProvider(call.sessionKey + "\0" + call.requestId);
    state.fail(code);
    const identity = { sessionKey: call.sessionKey, requestId: call.requestId };
    if (call.toolCallId !== undefined) state.observe({ kind: "turn.event", ...identity, event: { type: "tool_call", toolCallId: call.toolCallId,
      title: call.toolTitle ?? "tool.bash", kind: call.toolKind ?? "execute", status: "failed", failure: { reasonCode: code } } });
    state.observe({ kind: "turn.failure", ...identity, code, retryable: false,
      message: code === SHELL_TOOL_TIMEOUT
        ? "The shell command or tool call did not finish within its time limit. Recovery must confirm the old runtime stopped and check existing effects before continuing the same Task."
        : code === "MODEL_IDLE_TIMEOUT" ? "The model stopped responding. The turn ended without replaying completed work."
          : code === "COMPACTION_TIMEOUT" ? "Context compaction exceeded its deadline. The turn ended without replaying completed work."
            : code === "PROVIDER_REQUEST_TOO_LARGE" ? "The conversation was too large to compact. Saved work is preserved."
              : "Context compaction failed. The turn ended without replaying completed work." });
    for (const stream of streams.values()) stream.flush();
    // A cancellation acknowledgement is not native process-stop proof. Retire this adapter either way;
    // the existing supervised-process receipt must confirm it stopped before recovery starts a writer.
    let retired = false;
    const retireAdapter = () => {
      if (retired) return;
      retired = true;
      clearDeadline(shellCleanupTimer);
      try { child?.kill("SIGKILL"); } catch { /* Native job receipt remains the stop authority. */ }
    };
    shellCleanupTimer = scheduleDeadline(retireAdapter, SHELL_CANCELLATION_GRACE_MS);
    void hostRequest("turn.cancel", { sessionKey: call.sessionKey, mcpStopReason: "MCP_TURN_ENDED" }).then(retireAdapter, retireAdapter);
  }

  /** Refuse new effects from a timed-out adapter, including after asynchronous waits. */
  function requireUsableAdapter() {
    if (shellQuarantined) throw runtimeServiceError(quarantineCode);
  }

  /** Apply execution/turn deduplication and the closed host command vocabulary under the current controller lease. */
  async function dispatch(method, params, lease, startupTimeoutMs) {
    if (closing) throw runtimeServiceError("ACP_RUNTIME_HOST_CLOSED");
    if (!["execution.restore", "turn.attach", "turn.cancel", "session.close", "shutdown", "health"].includes(method)) requireUsableAdapter();
    if (method === "execution.bind") {
      state.bindExecution(params.request);
      await atomicJson(join(dirname(config.descriptorPath), "execution.json"), state.restoreExecution(config.binding));
      return { bound: true };
    }
    if (method === "execution.input") {
      state.bindInput(params.input);
      await atomicJson(join(dirname(config.descriptorPath), "execution.json"), state.restoreExecution(config.binding));
      return { bound: true };
    }
    if (method === "execution.restore") return state.restoreExecution(params.binding, params.expectedRequestId) ?? null;
    if (method === "turn.attach") return state.attachTurn(params);
    if (method === "permissions.list" || method === "permissions.decide") {
      state.requireController(lease);
      if (state.activeTurnKey() === undefined || cancellingTurns.size > 0) {
        if (method === "permissions.decide") return { status: "expired" };
        return params.turnId === undefined ? [] : null;
      }
      return hostRequest(method, params);
    }
    if (method === "health" || method === "capabilities") {
      if (!discovery.has(method)) discovery.set(method, hostRequest(method, params, startupTimeoutMs).catch(error => {
        discovery.delete(method);
        throw error;
      }));
      return discovery.get(method);
    }
    if (method === "turn.start" || method === "turn.steer") {
      const requestLimit = parseProviderRequestLimit(params.providerRequestLimit);
      const requestsPerMinute = parseProviderRequestsPerMinute(params.providerRequestsPerMinute);
      const requestLimitScope = parseProviderRequestLimitScope(params.providerRequestLimitScope);
      const key = `${params.sessionKey}\0${params.requestId}`;
      const nativeOnly = method === "turn.steer";
      const operationKey = `${method}\0${key}`;
      if (!state.admitTurn(params, { nativeOnly })) {
        if (turns.has(operationKey)) return turns.get(operationKey);
        const receipt = state.attachTurn(params);
        return nativeOnly ? { requestId: params.requestId, status: receipt.delivery === "steered" ? "injected" : "promptRequired",
          ...(receipt.activeRequestId === undefined ? {} : { activeRequestId: receipt.activeRequestId }) } : receipt;
      }
      if (!nativeOnly) providerConsumption.configure(state.providerConsumptionKey(params), requestLimit, requestsPerMinute, requestLimitScope);
      const delivery = hostRequest(method, params).then(async result => {
        if (nativeOnly) state.acceptSteering(params, result); else state.acceptTurn(params, result);
        if (nativeOnly || result.delivery === "steered") {
          let retained;
          try { retained = state.restoreExecution(config.binding); }
          catch (lookupError) { if (lookupError.code !== "ACP_RUNTIME_EXECUTION_NOT_FOUND") throw lookupError; }
          if (retained !== undefined) await atomicJson(join(dirname(config.descriptorPath), "execution.json"), retained);
        }
        return result;
      })
        .catch(async error => {
          if (error.hostRejected === true && reason(error) !== "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN") {
            state.rejectTurn(params, reason(error));
            let retained;
            try { retained = state.restoreExecution(config.binding); }
            catch (lookupError) { if (lookupError.code !== "ACP_RUNTIME_EXECUTION_NOT_FOUND") throw lookupError; }
            if (retained !== undefined) await atomicJson(join(dirname(config.descriptorPath), "execution.json"), retained);
          }
          throw error;
        });
      turns.set(operationKey, delivery);
      return delivery;
    }
    if (method === "session.start") {
      const prior = sessions.get(params.sessionKey);
      const fingerprint = runtimeServiceDigest(params);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw runtimeServiceError("ACP_RUNTIME_SESSION_CHANGED");
        // Keep the original session receipt. Its startup timing belongs only to
        // the caller that prepared the session, never a reconnect or replay.
        const receipt = await prior.result;
        if (!receipt?.preparationTiming) return receipt;
        const cached = { ...receipt };
        delete cached.preparationTiming;
        return cached;
      }
      const result = hostRequest(method, params, startupTimeoutMs);
      sessions.set(params.sessionKey, { fingerprint, result });
      try { const receipt = await result; discovery.delete("capabilities"); return receipt; }
      catch (error) { sessions.delete(params.sessionKey); throw error; }
    }
    if (method === "shutdown") {
      state.requireController(lease);
      // Fence a new attachment before deferring shutdown to flush the receipt.
      retiring = true;
      for (const trace of proxyTraces.values()) trace.stop("MCP_RUNTIME_SHUTDOWN");

      setImmediate(() => void stop());
      return { closing: true };
    }
    if (!["health", "capabilities", "models.list", "turn.cancel", "session.close"].includes(method)) {
      throw runtimeServiceError("ACP_RUNTIME_METHOD_UNSUPPORTED");
    }
    if (method === "turn.cancel") {
      state.beginCancellation(params.sessionKey);
      const key = state.activeTurnKey(params.sessionKey);
      if (key?.startsWith(`${params.sessionKey}\0`)) {
        fenceProvider(key, params.mcpStopReason === "MCP_TURN_ENDED" ? "MCP_TURN_ENDED" : "MCP_TURN_STOPPED");
        cancellingTurns.add(key);
        const split = key.indexOf("\0");
        portableModelIdle?.cancel({ sessionKey: key.slice(0, split), requestId: key.slice(split + 1) });
        compactions.get(key)?.deadline.dispose(); compactions.delete(key);
      }
    }
    const result = await hostRequest(method, params, startupTimeoutMs);
    if (method === "turn.cancel") state.settleCancellation(params.sessionKey);
    if (method === "session.close") { sessions.delete(params.sessionKey); discovery.delete("capabilities"); }
    return result;
  }

  /** Correlate one bounded child command; a response timeout is an uncertain outcome, never permission to resend. */
  function hostRequest(method, params, startupTimeoutMs) {
    if (pending.size >= MAX_PENDING) return Promise.reject(runtimeServiceError("ACP_RUNTIME_REQUEST_LIMIT"));
    const id = randomUUID();
    const frame = `${JSON.stringify({ protocolVersion: HOST_VERSION, kind: "request", id, method, params })}\n`;
    if (Buffer.byteLength(frame) > MAX_FRAME) return Promise.reject(runtimeServiceError("ACP_RUNTIME_REQUEST_FRAME_TOO_LARGE"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(runtimeServiceError("ACP_RUNTIME_REQUEST_OUTCOME_UNCERTAIN"));
      }, method.startsWith("permissions.") ? 4_000
        : ["health", "capabilities", "models.list", "session.start"].includes(method) ? startupTimeoutMs ?? limits.runtimeStartMs : 90_000);
      pending.set(id, { resolve, reject, timer });
      try { child.stdin.write(frame, error => { if (error) fail("ACP_RUNTIME_PIPE_FAILED"); }); }
      catch { fail("ACP_RUNTIME_PIPE_FAILED"); }
    });
  }

  /** Keep only sizes and counts in the turn trace. A chunked rejection reports the first observed excess. */
  function observeProviderSize(key, limitBytes, observedBytes, sentBytes = 0, removedImages = 0) {
    if (key === undefined) return;
    const [sessionKey, requestId] = key.split("\0");
    if (!state.isActiveTurn({ sessionKey, requestId })) return;
    state.observe({ kind: "turn.event", sessionKey, requestId, event: {
      type: "status", tag: "provider_request_size", limitBytes, sentBytes, removedImages,
      ...(Number.isSafeInteger(observedBytes) ? { observedBytes } : {}),
    } });
    for (const stream of streams.values()) stream.flush();
  }

  /** Forward admitted inference/catalog requests through the selected retry owner, then stream with cancellation and byte limits. */
  async function proxyProvider(request, response) {
    if (!authorized(request, providerToken)) { json(response, 401, { error: { code: "UNAUTHORIZED" } }); return; }
    if (retiring) throw runtimeServiceError("ACP_RUNTIME_HOST_CLOSED");
    if (!(request.method === "POST" && request.url === "/v1/chat/completions" || request.method === "GET" && request.url === "/v1/models") ||
        providerPending >= MAX_PROVIDER_REQUESTS || providerPaced >= MAX_PACED_PROVIDER_REQUESTS) {
      json(response, 409, { error: { code: "ACP_RUNTIME_PROVIDER_REQUEST_NOT_ADMITTED" } }); return;
    }
    providerPending += 1;
    let holdsSlot = true;
    const abort = new AbortController();
    // Pin both the size allowance and budget to the same owner before reading a potentially large upload.
    const turnKey = request.method === "POST" ? state.activeTurnKey() : undefined;
    const consumptionKey = request.method === "POST" ? state.providerConsumptionKey() : undefined;
    const mediaProject = state.isMediaTurn(turnKey);
    const limitBytes = mediaProject ? MAX_MEDIA_PROVIDER_REQUEST : MAX_PROVIDER_REQUEST;
    let providerBudgetExhausted = false;
    let idle;
    let reader;
    let endProviderWait;
    let admitProviderRequest = async () => {};
    response.once("close", () => abort.abort());
    try {
      if (Number(request.headers["content-length"]) > limitBytes) {
        request.resume();
        throw runtimeServiceError("ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE");
      }
      let body;
      if (request.method === "POST") {
        const original = await readBytes(request, limitBytes, "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE");
        if (state.activeTurnKey() !== turnKey || state.providerConsumptionKey() !== consumptionKey) {
          throw runtimeServiceError("TURN_ALREADY_COMPLETED");
        }
        const compacted = compactProviderMedia(original, limitBytes);
        body = compacted.body;
        if (body.length > limitBytes) throw runtimeServiceError("ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE");
        if (compacted.removedImages > 0) observeProviderSize(turnKey, limitBytes, original.length, body.length, compacted.removedImages);
      }
      requireUsableAdapter();
      if (request.method === "POST") {
        // Cancelling the turn also ends a request still waiting for the pace.
        if (turnKey !== undefined) {
          let aborters = providerAborters.get(turnKey);
          if (aborters === undefined) { aborters = new Set(); providerAborters.set(turnKey, aborters); }
          aborters.add(abort);
        }
        admitProviderRequest = async () => {
          let admission;
          for (;;) {
            const split = turnKey?.indexOf("\0");
            const active = turnKey === undefined || state.isActiveTurn({ sessionKey: turnKey.slice(0, split), requestId: turnKey.slice(split + 1) });
            if (!active || (turnKey === undefined ? providerFences.size > 0 : providerFences.has(turnKey))) {
              if (providerConsumption.isExhausted(consumptionKey)) {
                providerBudgetExhausted = true;
                throw runtimeServiceError("TURN_LIMIT_EXCEEDED");
              }
              throw runtimeServiceError("TURN_ALREADY_COMPLETED");
            }
            admission = providerConsumption.admit(consumptionKey);
            if (admission.reason !== "paced") break;
            // ADR-340: a request beyond the per-minute pace waits for room instead of ending the execution. While it waits it
            // gives up its provider slot, so other calls keep flowing, and it takes one again before going on.
            releaseProviderSlot();
            holdsSlot = false;
            providerPaced += 1;
            try {
              await waitForRequestRoom(admission.waitMs, abort.signal, deadlineClock);
              await takeProviderSlot(abort.signal);
              holdsSlot = true;
            } finally { providerPaced -= 1; }
          }
          if (!admission.admitted) {
            providerBudgetExhausted = true;
            if (admission.newlyExhausted) {
              const key = turnKey;
              if (key !== undefined) {
                state.markProviderBudgetExhausted(key);
                const separator = key.indexOf("\0");
                // Stop the queue as well as inference. Some native adapters turn a
                // provider refusal into completed; that result cannot release a tail.
                void dispatch("turn.cancel", { sessionKey: key.slice(0, separator), mcpStopReason: "MCP_TURN_ENDED" })
                  .catch(error => fail(reason(error)));
                state.observe({ kind: "turn.event", sessionKey: key.slice(0, separator), requestId: key.slice(separator + 1),
                  event: { type: "status", tag: "provider_budget_exhausted", breakdown: {
                    providerRequests: admission.requests, inputTokens: admission.inputTokens,
                    ...(providerConsumption.requestLimit(consumptionKey) === null ? {} : { maximumProviderRequests: providerConsumption.requestLimit(consumptionKey) }),
                  } } });
                for (const stream of streams.values()) stream.flush();
              }
            }
            throw runtimeServiceError("TURN_LIMIT_EXCEEDED");
          }
        };
        await admitProviderRequest();
      }
      // Controller reattachment has its own bounded wait. Start the model
      // watchdog only when the admitted provider request can actually run.
      await waitForController(abort.signal, () => providerRoute !== undefined);
      // Compaction already has an absolute deadline which fences this exact
      // turn and aborts its provider requests. A shorter model-idle clock must
      // not misclassify valid summarizer work as an unresponsive Agent.
      if (request.method === "POST" && turnKey !== undefined && !compactions.has(turnKey)) {
        const split = turnKey.indexOf("\0");
        const identity = { sessionKey: turnKey.slice(0, split), requestId: turnKey.slice(split + 1) };
        idle = new ActivityDeadline({ ...deadlineClock, ...modelDeadlineClock, signal: abort.signal,
          timeoutMs: limits.modelIdleMs, code: "MODEL_IDLE_TIMEOUT",
          expired: () => { quarantineTurn(identity, "MODEL_IDLE_TIMEOUT"); abort.abort(); } });
      }
      const fetching = fetchProviderResponse(async () => {
        await waitForController(abort.signal, () => providerRoute !== undefined);
        requireUsableAdapter();
        if (!providerRoute) throw runtimeServiceError("ACP_RUNTIME_PROVIDER_UNAVAILABLE");
        // Exclude local pacing, controller waits, retries and catalog reads.
        if (turnKey !== undefined) endProviderWait = state.waitForProvider(turnKey);
        return { ...providerRoute, kind: providerKind };
      }, { method: request.method, path: request.url, body, mediaProject }, abort.signal,
        providerRetryOwner(config.environment.ORCHESTRA_ACP_AGENT, request.method), {
          customRequestRetries: limits.customRequestRetries,
          beforeRetry: async () => {
            endProviderWait?.();
            idle?.pause();
            try { await admitProviderRequest(); } finally { idle?.progress(); }
          },
          waitForRetry: async (milliseconds, _value, { signal }) => {
            endProviderWait?.();
            idle?.pause();
            try { await waitForRequestRoom(milliseconds, signal, deadlineClock); } finally { idle?.progress(); }
          },
        });
      const upstream = await (idle ? idle.wait(fetching) : fetching);
      idle?.progress();
      const compacting = compactions.get(turnKey);
      if (compacting) compacting.failed = !upstream.ok;
      response.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type")?.includes("text/event-stream") ? "text/event-stream" : "application/json", "Cache-Control": "no-store",
        ...providerRetryResponseHeaders(upstream.headers) });
      let bytes = 0;
      // REQ-1/FR-COST-003: observe provider usage at the integration boundary without retaining prompt or response content.
      const usageCollector = createProviderUsageCollector();
      const activity = new ModelStreamActivity();
      const streaming = upstream.headers.get("content-type")?.includes("text/event-stream");
      if (upstream.body) reader = upstream.body.getReader();
      while (reader) {
        const next = await (idle ? idle.wait(reader.read()) : reader.read());
        endProviderWait?.();
        if (next.done) break;
        const chunk = next.value;
        bytes += chunk.length;
        if (bytes > 64 * 1024 * 1024) throw runtimeServiceError("ACP_RUNTIME_PROVIDER_RESPONSE_LIMIT");
        usageCollector.push(chunk);
        const observed = activity.observe(chunk, streaming);
        if (compacting && observed.failed) compacting.failed = true;
        if (observed.progress) idle?.progress();
        if (!response.write(chunk)) {
          idle?.pause();
          await new Promise((resolve, reject) => {
            const cleanup = () => { response.removeListener("drain", drained); abort.signal.removeEventListener("abort", aborted); };
            const drained = () => { cleanup(); resolve(); };
            const aborted = () => { cleanup(); reject(runtimeServiceError("ACP_RUNTIME_PROVIDER_ABORTED")); };
            response.once("drain", drained);
            abort.signal.addEventListener("abort", aborted, { once: true });
            if (abort.signal.aborted) aborted();
          });
          idle?.progress();
        }
        if (observed.finished) {
          // The protocol has ended. A provider retaining its socket cannot
          // keep the native prompt stuck waiting for an irrelevant EOF.
          void reader.cancel().catch(() => undefined);
          break;
        }
      }
      if (!streaming && activity.finish() && compacting) compacting.failed = true;
      response.end();
      // REQ-1/FR-COST-003: a late response belongs to the prompt that admitted it, even after a queued handoff.
      const usage = usageCollector.finish();
      if (request.method === "POST" && usage !== undefined) providerConsumption.observe(consumptionKey, usage);
      if (usage !== undefined) {
        const key = turnKey;
        if (key !== undefined) {
          const separator = key.indexOf("\0");
          state.observe({ kind: "turn.event", sessionKey: key.slice(0, separator), requestId: key.slice(separator + 1),
            event: { type: "status", tag: "usage_update", breakdown: usage } });
          for (const stream of streams.values()) stream.flush();
        }
      }
    } catch (error) {
      const compacting = compactions.get(turnKey);
      if (error.code === "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE") {
        error.limitBytes = limitBytes;
        if (compacting) compacting.tooLarge = true;
        observeProviderSize(turnKey, limitBytes, error.observedBytes ?? Number(request.headers["content-length"]));
      }
      if (compacting) compacting.failed = true;
      // The budget refusal owns this result even when its Stop races the inactivity wait.
      if (providerBudgetExhausted) throw runtimeServiceError("TURN_LIMIT_EXCEEDED");
      throw error;
    } finally {
      endProviderWait?.();
      idle?.dispose();
      if (abort.signal.aborted) void reader?.cancel().catch(() => undefined);
      if (holdsSlot) releaseProviderSlot();
      if (turnKey !== undefined) {
        const aborters = providerAborters.get(turnKey);
        aborters?.delete(abort);
        if (aborters?.size === 0) providerAborters.delete(turnKey);
      }
    }
  }

  /** Journal MCP dispatch before forwarding; keep receipts of lost results for the record (ADR-388) and never replay their effects. */
  async function proxy(request, response, url) {
    requireUsableAdapter();
    if (!["GET", "POST", "DELETE"].includes(request.method) || proxyPending >= MAX_PENDING) {
      throw runtimeServiceError("ACP_RUNTIME_MCP_REQUEST_LIMIT");
    }
    proxyPending += 1;
    let sent = false;
    let readOnly = false;
    let operationPath;
    let terminalIdentity;
    let managerIdentity;
    let toolIdentity;
    let receiptDeadline;
    let receiptExpired = false;
    let trace;
    const abort = new AbortController();
    proxyAborters.add(abort);
    // Capture the owner before reading the body; a Stop during receipt still fences its eventual dispatch.
    const originatingTurnKey = state.activeTurnKey();
    // Losing the reply connection is not proof that a dispatched effect stopped. Drain its one response;
    // explicit MCP cancellation still travels through the protocol, and shutdown aborts every pending call.
    response.once("close", () => {
      if (!response.writableFinished) trace?.stop("MCP_CLIENT_DISCONNECTED");
      if (!sent || readOnly) abort.abort();
    });
    try {
      const body = request.method === "POST" ? await readBytes(request, MAX_COMMAND) : undefined;
      const incomingCallId = mcpTraceCallId(request.headers[MCP_CALL_TRACE_HEADER.toLowerCase()]);
      let nativeToolCall = false;
      let nativeMessage;
      try { nativeMessage = body === undefined ? undefined : JSON.parse(body.toString("utf8")); nativeToolCall = nativeMessage?.method === "tools/call"; } catch { /* The existing dispatcher validates its payload. */ }
      const rpcKey = id => JSON.stringify([url.pathname, typeof id, id]);
      if (nativeMessage?.method === "notifications/cancelled") for (const other of proxyTraces.values()) {
        if (other.rpcKey === rpcKey(nativeMessage.params?.requestId)) other.stop("MCP_PROTOCOL_CANCELLED");
      }
      if (incomingCallId !== undefined || nativeToolCall || url.pathname.startsWith("/agent/v1/manager/")) {
        const callId = incomingCallId ?? randomUUID(), beganAt = Date.now();
        let stopped = false, settled = false;
        const emit = (stage, outcome, reasonCode, delivery) => {
          if (stage === "completed") settled = true;
          return diagnosticJournal.append({ callId, boundary: "proxy", stage, outcome, reasonCode, delivery,
            durationMs: Math.min(86_400_000, Math.max(0, Date.now() - beganAt)), deadlineMs: limits.toolCallMs });
        };
        trace = { callId, owner: originatingTurnKey, ...(nativeToolCall ? { rpcKey: rpcKey(nativeMessage.id) } : {}), emit, stop(reasonCode) {
          if (stopped || settled) return; stopped = true;
          emit("stopped", ["MCP_CLIENT_DISCONNECTED", "MCP_TURN_ENDED"].includes(reasonCode) ? "failed" : "cancelled", reasonCode, sent ? "unknown" : "notDispatched");
        } };
        proxyTraces.set(abort, trace);
        emit("started", "started", "MCP_CALL_STARTED", "notDispatched");
      }
      // Capture ownership before the service processes the update; a fast ACP
      // turn.result may arrive before this HTTP response is delivered.
      requireUsableAdapter();
      readOnly = isMcpReadOrLifecycleRequest(url.pathname, request.method, body);
      // Protocol cancellation and lifecycle still reach already dispatched work after Stop.
      if (!readOnly && originatingTurnKey !== undefined) {
        pendingProxyDispatches.set(abort, originatingTurnKey);
        if (providerFences.has(originatingTurnKey)) abort.abort();
      }
      await waitForBridge(abort.signal);
      requireUsableAdapter();
      // Reads and protocol lifecycle have no project effect to reconcile after
      // response loss. Capture the classification before dispatch for its failure receipt.
      if (!readOnly) {
        operationPath = join(dirname(config.descriptorPath), `operation-${randomUUID()}.json`);
        terminalIdentity = terminalRequestIdentity(url.pathname, request.method, body, config.binding);
        managerIdentity = managerRequestIdentity(url.pathname, request.method, body, config.binding);
        toolIdentity = mcpToolRequestIdentity(url.pathname, request.method, body, config.binding);
        // A later accepted exact replay can settle a lost terminal acknowledgement.
        // Private custody contains only identity hashes, never the key, report or credential.
        await atomicJson(operationPath, { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching",
          ...terminalIdentity, ...managerIdentity, ...toolIdentity });
      }
      if (abort.signal.aborted) throw runtimeServiceError("ACP_RUNTIME_MCP_REQUEST_ABORTED");
      requireUsableAdapter();
      // An attach can rotate the route while the dispatch receipt is persisted. Use only current custody.
      const target = bridge;
      if (!target || !state.controllerAvailable()) throw runtimeServiceError("ACP_RUNTIME_MCP_CONTROLLER_UNAVAILABLE");
      sent = true;
      pendingProxyDispatches.delete(abort);
      // Allow the service's configured tool deadline to return its failure receipt before ending custody.
      // This is bounded even if the adapter has already timed out; it never reissues the request.
      if (!readOnly) receiptDeadline = scheduleDeadline(() => { receiptExpired = true; abort.abort(); }, mcpReceiptDeadlineMs(limits.toolCallMs));
      const headers = runtimeMcpProxyHeaders(request.headers, target.token);
      if (trace !== undefined) headers.set(MCP_CALL_TRACE_HEADER, trace.callId);
      if (terminalIdentity !== undefined) headers.set("x-orchestra-terminal-binding",
        Buffer.from(JSON.stringify(config.binding)).toString("base64url"));
      if (managerIdentity !== undefined) headers.set("x-orchestra-manager-binding",
        Buffer.from(JSON.stringify(config.binding)).toString("base64url"));
      const upstream = await fetch(new URL(`${url.pathname}${url.search}`, target.baseUrl), {
        method: request.method, headers,
        ...(body === undefined ? {} : { body }), redirect: "error", signal: abort.signal,
      });
      const bytes = await readWebBytes(upstream.body, MAX_PROXY_RESPONSE);
      trace?.emit("completed", upstream.ok ? "succeeded" : "failed", upstream.ok ? "MCP_RESPONSE_DELIVERED" : "MCP_CALL_FAILED", "observed");
      // The response is observed: release its drain deadline before custody is rewritten or retired.
      if (receiptDeadline !== undefined) { clearDeadline(receiptDeadline); receiptDeadline = undefined; }
      const observedTerminal = acceptedTerminalReceipt(url.pathname, request.method, body, upstream.status, bytes);
      const terminal = observedTerminal?.attemptId === config.binding.attemptId ? observedTerminal : undefined;
      const turnKey = terminal === undefined ? undefined : originatingTurnKey;
      if (operationPath !== undefined) await atomicJson(operationPath, { schemaVersion: "orchestra.acp-proxy-operation.v1",
        state: terminal === undefined ? "observed" : "terminalAccepted", status: upstream.status,
        ...(terminal === undefined ? {} : { kind: terminal.kind, attemptId: terminal.attemptId }),
        ...terminalIdentity, ...managerIdentity, ...toolIdentity,
      });
      if (!response.destroyed) {
        response.writeHead(upstream.status, runtimeMcpResponseHeaders(upstream.headers));
        response.end(bytes);
      }
      if (terminal !== undefined && turnKey !== undefined) {
        fenceProvider(turnKey);
        const separator = turnKey.indexOf("\0");
        const sessionKey = turnKey.slice(0, separator);
        shellDeadlines.finishTurn({ sessionKey, requestId: turnKey.slice(separator + 1) });
        state.observe({ kind: "turn.event", sessionKey, requestId: turnKey.slice(separator + 1),
          event: { type: "status", tag: "terminal_notification_accepted", kind: terminal.kind, source: "bridge_receipt" } });
        for (const stream of streams.values()) stream.flush();
        void hostRequest("turn.cancel", { sessionKey, mcpStopReason: "MCP_TURN_ENDED" }).catch(() => undefined);
      }
      if (terminal === undefined && operationPath !== undefined) await unlink(operationPath).catch(() => undefined);
    } catch (error) {
      // ADR-388: a refused connection proves the request never reached Orchestra, so it was not dispatched.
      const refused = sent && connectionRefused(error);
      trace?.emit("completed", receiptExpired ? "timedOut" : "failed",
        receiptExpired ? "MCP_RECEIPT_DRAIN_TIMEOUT" : refused || reason(error) === "ACP_RUNTIME_MCP_CONTROLLER_UNAVAILABLE"
          ? "MCP_CONTROLLER_UNAVAILABLE" : "MCP_TRANSPORT_ERROR", sent && !refused ? "unknown" : "notDispatched");
      if (sent && !refused) {
        // A request failure says nothing about the next request's connection.
        // In particular an old, cancelled request must not clear a newer attach.
        // Effectful requests retain uncertainty. A known read has no effect fence;
        // the caller may retry it explicitly, but this proxy never replays it.
        if (!response.destroyed) json(response, 503, { error: readOnly
          ? { code: "ACP_RUNTIME_MCP_READ_FAILED", retryable: true }
          : { code: "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN", retryable: false,
            message: "This tool call was sent but its result was lost. It may or may not have taken effect, and it was not repeated. Check whether its effect happened before you repeat it." } });
      } else {
        if (operationPath) {
          await atomicJson(operationPath, { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "notDispatched" });
          await unlink(operationPath).catch(() => undefined);
        }
        if (refused || reason(error) === "ACP_RUNTIME_MCP_CONTROLLER_UNAVAILABLE") {
          if (!response.destroyed) json(response, 503, { error: {
            code: "ACP_RUNTIME_MCP_CONTROLLER_UNAVAILABLE", retryable: true, delivery: "notDispatched",
          } });
        } else throw error;
      }
    } finally {
      if (receiptDeadline !== undefined) clearDeadline(receiptDeadline);
      proxyAborters.delete(abort);
      proxyTraces.delete(abort);
      pendingProxyDispatches.delete(abort);
      proxyPending -= 1;
    }
  }

  /** Wait within the configured tool allowance before dispatch; renewal never replays a call or extends the wait. */
  async function waitForBridge(signal) {
    if (bridge !== undefined && state.controllerAvailable()) return;
    const deadline = new AbortController();
    const timer = scheduleDeadline(() => deadline.abort(), controllerWaitMs);
    const bounded = AbortSignal.any([signal, deadline.signal]);
    try { await waitForController(bounded, () => bridge !== undefined); }
    catch (error) {
      if (signal.aborted || closing) throw error;
      throw runtimeServiceError("ACP_RUNTIME_MCP_CONTROLLER_UNAVAILABLE");
    } finally { clearDeadline(timer); }
  }

  /** Give up one provider slot and let a request waiting for one take it. */
  function releaseProviderSlot() {
    providerPending -= 1;
    for (const attempt of [...providerSlotWaiters]) attempt();
  }

  /** Take a provider slot once fewer than the maximum are in use; cancelling the request or closing the host ends the wait. */
  function takeProviderSlot(signal) {
    return new Promise((resolve, reject) => {
      const attempt = () => {
        const settled = signal.aborted || closing || providerPending < MAX_PROVIDER_REQUESTS;
        if (!settled) return;
        providerSlotWaiters.delete(attempt);
        signal.removeEventListener("abort", attempt);
        if (signal.aborted || closing) { reject(runtimeServiceError("ACP_RUNTIME_PROVIDER_REQUEST_ABORTED")); return; }
        providerPending += 1;
        resolve();
      };
      providerSlotWaiters.add(attempt);
      signal.addEventListener("abort", attempt, { once: true });
      attempt();
    });
  }

  /** Wait for both current route availability and a fresh controller heartbeat, releasing listeners on abort or shutdown. */
  function waitForController(signal, available) {
    if (available() && state.controllerAvailable()) return Promise.resolve();
    return new Promise((resolve, reject) => {

      /** Recheck custody after attach/heartbeat and settle the wait if ready, cancelled or closing. */
      const done = () => {
        if (signal.aborted || closing) { cleanup(); reject(runtimeServiceError("ACP_RUNTIME_MCP_REQUEST_ABORTED")); }
        else if (available() && state.controllerAvailable()) { cleanup(); resolve(); }
      };

      const cleanup = () => { bridgeWaiters.delete(done); signal.removeEventListener("abort", done); };
      bridgeWaiters.add(done);
      signal.addEventListener("abort", done, { once: true });
      done();
    });
  }

  /** Latch the host failure, reject pending commands and end event streams before stopping the child. */
  function fail(code) {
    shellDeadlines.dispose();
    portableModelIdle?.dispose();
    nativeAwakeClock?.close();
    for (const entry of compactions.values()) entry.deadline.dispose();
    compactions.clear();
    cancellingTurns.clear();
    state.fail(code);
    input = "";
    const reportedCode = shellQuarantined ? quarantineCode : code;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(runtimeServiceError(reportedCode)); }
    pending.clear();
    // Slow readers still own a cursor before the timeout. Bypassing the journal here would
    // replace the real failure with HOST_EXITED and incorrectly allow transport recovery.
    for (const stream of streams.values()) stream.fail(reportedCode, shellQuarantined);
    try { child?.kill("SIGKILL"); } catch { /* Native job receipt is the stop authority. */ }
  }

  /** Fence new commands, stop owned processes and publish a stopped descriptor only after native supervision confirms termination. */
  async function stop() {
    if (closing) return;
    closing = true;
    for (const trace of proxyTraces.values()) trace.stop("MCP_RUNTIME_SHUTDOWN");
    for (const abort of proxyAborters) abort.abort();
    shellDeadlines.dispose();
    portableModelIdle?.dispose();
    nativeAwakeClock?.close();
    for (const entry of compactions.values()) entry.deadline.dispose();
    compactions.clear();
    cancellingTurns.clear();
    clearDeadline(shellCleanupTimer);
    process.removeListener("SIGTERM", stopOnSignal);
    process.removeListener("SIGINT", stopOnSignal);
    clearInterval(heartbeat);
    for (const waiter of bridgeWaiters) waiter();
    for (const stream of streams.keys()) stream.end();
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(runtimeServiceError("ACP_RUNTIME_HOST_CLOSED")); }
    pending.clear();
    try { child?.kill("SIGKILL"); } catch { /* Native job kills descendants on supervisor exit. */ }
    server.closeAllConnections();
    providerServer?.closeAllConnections();
    try {
      if (child && child.exitCode === null && child.signalCode === null) await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(runtimeServiceError("ACP_PROCESS_STOP_UNCONFIRMED")), 10_000);
        child.once("close", () => { clearTimeout(timer); resolve(); });
      });
      if (!supervision) throw runtimeServiceError("ACP_PROCESS_OWNERSHIP_UNAVAILABLE");
      await nativeStopped(supervision);
      // An explicit shutdown is already coordinated. Only an unattended retirement
      // needs a new replay fence. Never replace an earlier fence with an absent one.
      const retiredRequestDigest = idleRetirement ? state.retirementDigest() : descriptor.retiredRequestDigest;
      await atomicJson(config.descriptorPath, { ...descriptor, stopped: true, retiredRequestDigest });
    } catch { /* Missing positive stop proof leaves the connection fenced for recovery. */ }
    await new Promise(resolve => server.close(resolve));
    if (providerServer) await new Promise(resolve => providerServer.close(resolve));
  }
}

/** Forward only MCP protocol metadata and the host lifecycle nonce; replace the child-facing bearer with the current bridge credential. */
export function runtimeMcpProxyHeaders(source, bridgeToken) {
  const headers = new Headers({ Authorization: `Bearer ${bridgeToken}` });
  for (const name of [
    "accept",
    "content-type",
    "last-event-id",
    "mcp-protocol-version",
    "mcp-session-id",
    MCP_RUNTIME_SESSION_HEADER.toLowerCase(),
    MCP_CALL_TRACE_HEADER.toLowerCase(),
  ]) {
    const value = source[name];
    if (typeof value === "string" && (name !== MCP_CALL_TRACE_HEADER.toLowerCase() || mcpTraceCallId(value) !== undefined)) headers.set(name, value);
  }
  return headers;
}

/** Retain only provider retry control, never arbitrary upstream header content. */
export function providerRetryResponseHeaders(source) {
  const headers = {};
  const retry = source.get("x-should-retry"), after = source.get("retry-after");
  if (retry === "true" || retry === "false") headers["x-should-retry"] = retry;
  if (after !== null && after.length <= 64 && (
    /^\d{1,16}$/u.test(after) && Number.isSafeInteger(Number(after)) ||
    /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(after) && new Date(after).toUTCString() === after
  )) headers["retry-after"] = after;
  return headers;
}

/** Return the bounded Streamable HTTP response metadata needed by the child relay while suppressing arbitrary upstream headers. */
function runtimeMcpResponseHeaders(source) {
  const headers = { "Cache-Control": "no-store" };
  for (const name of ["content-type", "mcp-session-id", "retry-after"]) {
    const value = source.get(name);
    if (value !== null) headers[name] = value;
  }
  if (headers["content-type"] === undefined) headers["content-type"] = "application/json";
  return headers;
}

/** Require a bounded successful native quiescence receipt; sending a kill signal alone is insufficient recovery evidence. */
async function nativeStopped(supervision) {
  const helper = spawn(supervision.executable, ["--quiesce-acp-runtime", supervision.receiptPath], {
    cwd: dirname(supervision.executable), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const timeout = setTimeout(() => { try { helper.kill("SIGKILL"); } catch {} }, 15_000);
  const bytes = [];
  let size = 0;
  helper.stdout.on("data", chunk => { size += chunk.length; if (size <= 4096) bytes.push(chunk); });
  helper.stderr.on("data", () => {});
  try {
    await new Promise((resolve, reject) => {
      helper.once("error", reject);
      helper.stdout.once("error", reject);
      helper.stderr.once("error", reject);
      helper.once("close", code => code === 0 ? resolve() : reject(runtimeServiceError("ACP_PROCESS_STOP_UNCONFIRMED")));
    });
    if (size > 4096 || JSON.parse(Buffer.concat(bytes).toString("utf8")).state !== "stopped") {
      throw runtimeServiceError("ACP_PROCESS_STOP_UNCONFIRMED");
    }
  } finally { clearTimeout(timeout); }
}

/** Compare the full bearer value in constant time after checking equal byte lengths. */
function authorized(request, token) {
  const supplied = Buffer.from(request.headers.authorization ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

/** Accept only a credential-free loopback bridge origin with an explicit private bearer token. */
function validateBridge(value) {
  const url = new URL(value.baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash || typeof value.token !== "string" || value.token.length < 16) {
    throw runtimeServiceError("ACP_RUNTIME_MCP_BINDING_INVALID");
  }
  return { baseUrl: url.origin, token: value.token };
}

/** Require the selected provider kind and its loopback adapter route; do not substitute another configured provider. */
function validateProviderRoute(value, kind) {
  if (value?.kind !== kind) throw runtimeServiceError("ACP_RUNTIME_PROVIDER_BINDING_CHANGED");
  const url = new URL(value.baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password ||
      !/^\/v1\/?$/u.test(url.pathname) || url.search || url.hash ||
      (OPEN_CODE_PROVIDERS[kind]?.tokenRequired || value.token !== undefined) && !/^provider-adapter-[a-f0-9-]{36}$/u.test(value.token)) {
    throw runtimeServiceError("ACP_RUNTIME_PROVIDER_BINDING_INVALID");
  }
  return { baseUrl: url.origin, ...(value.token === undefined ? {} : { token: value.token }) };
}

/** A refused TCP connect sends no request bytes; a reset, timeout or abort after connecting stays uncertain. */
function connectionRefused(error) {
  const cause = error?.cause;
  if (cause?.code === "ECONNREFUSED") return true;
  return cause instanceof AggregateError && cause.errors.length > 0 && cause.errors.every(item => item?.code === "ECONNREFUSED");
}

/** Expose symbolic service codes only, replacing arbitrary exception text with a protocol-failure reason. */
function reason(error) {
  return typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,96}$/u.test(error.code)
    ? error.code : "ACP_RUNTIME_SERVICE_PROTOCOL_FAILURE";
}

/** Return a JSON control response with caching disabled. */
function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

/** Bound control-request bytes before decoding JSON. */
async function readJson(request) { return JSON.parse((await readBytes(request, MAX_COMMAND)).toString("utf8")); }

/** Enforce a byte limit while keeping HTTP input writable long enough to deliver a typed rejection. */
async function readBytes(stream, limit, limitCode = "ACP_RUNTIME_REQUEST_FRAME_TOO_LARGE") {
  const chunks = [];
  let bytes = 0;
  // Keep an HTTP socket writable long enough to deliver the typed rejection.
  const iterator = typeof stream.iterator === "function" ? stream.iterator({ destroyOnReturn: false }) : stream;
  for await (const chunk of iterator) {
    bytes += chunk.length;
    if (bytes > limit) {
      stream.resume?.();
      throw Object.assign(runtimeServiceError(limitCode), { observedBytes: bytes });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Treat an absent upstream body as empty and apply the same bounded byte reader otherwise. */
async function readWebBytes(stream, limit) {
  if (!stream) return Buffer.alloc(0);
  return readBytes(stream, limit);
}

/** Sync a private temporary record before renaming it over the descriptor or operation receipt. */
async function atomicJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
  await rename(temporary, path);
}
