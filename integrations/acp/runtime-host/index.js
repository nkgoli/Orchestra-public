/** ACP host entry point: bind one admitted adapter, isolated workspace, MCP catalog and native conversation store. Translate private JSONL commands into ACPX lifecycle calls without choosing Task scope or provider fallback. */
import { createInterface } from "node:readline";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { createWorkspaceBoundary } from "./workspace-boundary.js";
import { createGitInspector } from "./git-inspection.js";
import { toolTimingHint } from "./tool-activity.js";
import { createPermissionDiagnostics } from "./permission-diagnostics.js";
import { createNativeToolPermissions } from "./native-tool-permissions.js";
import { projectRuntimeActivityEvent } from "./activity-event.js";
import { parseMcpCallTrace } from "./mcp-call-trace.js";
import { RepeatedToolGuard } from "./repeated-tool-guard.js";
import { turnLimits, runtimeLimits } from "./runtime-limits.js";
import { runWithContextRecovery } from "./bounded-context-recovery.js";
import { ConversationTurnQueue } from "./conversation-turn-queue.js";
import { readAdvertisedModels } from "./advertised-models.js";
import { configureClaudeModel } from "./claude-model-catalog.js";

import {
  createAcpRuntime,
  createAgentRegistry,
  createRuntimeStore,
} from "acpx/runtime";
import {
  applyOrReplaceSessionPreferences,
  markOversizedManagerConversation,
  retainedConversationOptions,
  codexAdapterConfiguration,
} from "./session-preferences.js";
import {
  normalizeTurnResult,
  runtimeErrorMessage,
  normalizedFailureCode,
  openRouterFailureMessage,
  turnFailureRetryable,
} from "./turn-result.js";
import {
  SessionPreparationFailure,
  sessionPreparationTimer,
  withSessionPreparationDiagnostics,
} from "./session-preparation-diagnostics.js";
import {
  createAcpPermissionHandler,
  createManagedPublicCommentaryController,
} from "./public-commentary.js";
import {
  createOpenCodeConfig,
  configureIsolatedOpenCode,
} from "./open-code-config.js";
import { OPEN_CODE_PROVIDERS, readOpenCodeRoute } from "./open-code-providers.js";
import { startRuntimeMcp } from "./runtime-http-mcp.js";
import { requireHttpMcpSupport, requireMuseCommandRoute, museCommandPrompt } from "./http-mcp-capability.js";
import { PROVIDER_ATTACHMENT_ENCODED_BYTES, encodedAttachmentBytes, loadPromptAttachments } from "./prompt-attachments.js";
import { adapterCommandLine, adapterContractViolations, adoptSystemInstructions, blockedMcpServers, writeCodexLauncher } from "./acp-adapter-profiles.js";

import {
  copilotAdapterArguments,
  copilotMcpConfiguration,
} from "./copilot-adapter.js";

const PROTOCOL_VERSION = "orchestra.acp-runtime-host.v1";
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_RECENT_TURN_RECEIPTS = 256;
const openCodeRuntime = openCodeRuntimePackage();
const ADAPTERS = {
  codex: {
    packageName: "@agentclientprotocol/codex-acp",
    executable: "dist/index.js",
    launchWithNode: true,
    // ADR-256/257: profile in acp-adapter-profiles.js (usage from app-server totals).
    shim: "codex",
    arguments: () => [],
  },
  claude: {
    packageName: "@agentclientprotocol/claude-agent-acp",
    executable: "dist/index.js",
    launchWithNode: true,
    // ADR-254/256/257: profile in acp-adapter-profiles.js (ACP-catalog-only MCP, prompt-result usage).
    shim: "claude",
    arguments: () => [],
  },
  copilot: {
    launchWithNode: false,
    // ADR-384: profile in acp-adapter-profiles.js (startup-config MCP, prompt-result usage); the shim starts the installed program.
    shim: "copilot",
    externalExecutableEnvironment: "GITHUB_COPILOT_CLI_EXECUTABLE",
    externalVersionEnvironment: "GITHUB_COPILOT_CLI_VERSION",
    arguments: ({ copilotMcpConfigPath, runtimeServerNames }) =>
      copilotAdapterArguments(process.env, copilotMcpConfigPath, runtimeServerNames),
  },
  muse: {
    packageName: "@brokkai/muse-acp", executable: "bin/muse-acp.cjs", launchWithNode: true,
    shim: "muse", arguments: () => [],
  },
  ...Object.fromEntries(Object.keys(OPEN_CODE_PROVIDERS).map(provider => [provider, {
    packageName: openCodeRuntime.packageName, executable: openCodeRuntime.executable,
    launchWithNode: false, shim: "opencode", arguments: openCodeAdapterArguments,
  }])),
};

const require = createRequire(import.meta.url);
const sessions = new Map();
const turns = new Map();
const turnQueue = new ConversationTurnQueue();
const nativeTurns = new Map();
let turnOrdinal = 0;
let boundCodexConfiguration;
let shuttingDown = false;
/** ADR-410: the MCP servers OpenCode's own configuration added to this host's OpenCode. */
let openCodeOwnServers = [];

// ADR-257: every admitted adapter states its MCP scope and usage source.
if (adapterContractViolations(ADAPTERS).length > 0) throw new Error("ACP_RUNTIME_ADAPTER_CONTRACT_INVALID");
const agent = requiredEnvironment("ORCHESTRA_ACP_AGENT");
const adapter = ADAPTERS[agent];
if (!adapter) throw new Error("ACP_RUNTIME_AGENT_UNSUPPORTED");
const stateDir = path.resolve(requiredEnvironment("ORCHESTRA_ACP_STATE_DIR"));
const defaultCwd = path.resolve(requiredEnvironment("ORCHESTRA_ACP_DEFAULT_CWD"));
const adapterPackagePath = adapter.packageName === undefined
  ? undefined
  : require.resolve(`${adapter.packageName}/package.json`);
const adapterPackage = adapterPackagePath === undefined
  ? undefined
  : JSON.parse(await readFile(adapterPackagePath, "utf8"));
const acpxPackagePath = require.resolve("acpx/package.json");
const managedRuntimeRoot = path.resolve(
  path.dirname(acpxPackagePath),
  "..",
  "..",
);
await mkdir(stateDir, { recursive: true });
// ADR-400: adopt the standing instructions before any adapter or OpenCode configuration reads them; health reports their digest.
const systemInstructionsDigest = await adoptSystemInstructions({ agent, stateDir });
const workspaceAccess = process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS ?? "readOnly";
const analysisOnly = process.env.ORCHESTRA_ACP_ANALYSIS_ONLY === "1";
const taskHelper = process.env.ORCHESTRA_ACP_TASK_HELPER === "1";
const noMcp = taskHelper || analysisOnly;
if (taskHelper && (analysisOnly || process.env.ORCHESTRA_AGENT_BRIDGE_URL || process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN ||
    (workspaceAccess === "readWrite" && process.env.ORCHESTRA_ACP_COMMAND_PERMISSIONS !== "1"))) {
  throw new Error("ACP_RUNTIME_HELPER_BINDING_INVALID");
}
if (analysisOnly && (workspaceAccess !== "readOnly" || process.env.ORCHESTRA_AGENT_BRIDGE_URL ||
    process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN)) throw new Error("ACP_RUNTIME_ANALYSIS_BINDING_INVALID");
const checkWorkspace = createWorkspaceBoundary(defaultCwd, optionalWritableDirectoriesEnvironment(),
  JSON.parse(process.env.ORCHESTRA_ACP_ADDITIONAL_READABLE_DIRECTORIES ?? "[]"), workspaceAccess);
const onTrace = process.env.ORCHESTRA_MCP_CALL_TRACING === "1" ? note => {
  const admitted = parseMcpCallTrace(note);
  if (admitted !== undefined) send({ protocolVersion: PROTOCOL_VERSION, kind: "runtime.diagnostic", note: admitted });
} : undefined;
const permissionDiagnostics = createPermissionDiagnostics(onTrace);
const toolPermissions = workspaceAccess === "readWrite" &&
  process.env.ORCHESTRA_ACP_COMMAND_PERMISSIONS === "1" ? createNativeToolPermissions({
    timeoutMs: Math.min(runtimeLimits().humanPermissionMs + 30_000, runtimeLimits().toolOpenMs - 5_000),
    autoApprovalWaitMs: runtimeLimits().humanPermissionMs,
    diagnostics: permissionDiagnostics,
  }) : undefined;
let mcpStartupFailure;
const httpMcp = noMcp ? undefined : await startRuntimeMcp({ runtimeRoot: managedRuntimeRoot, onTrace,
  gitInspector: createGitInspector({ cwd: defaultCwd, checkWorkspace }) }).catch(error => {
  // MCP servers are tools, never a gate on ACP (ADR-254). A host whose owned MCP
  // endpoint could not start runs without MCP tools and reports why.
  mcpStartupFailure = codedError(/^MCP_[A-Z_]{1,60}$/u.test(error?.message ?? "") ? error.message : "MCP_INITIALIZATION_FAILED");
});
try { await requireMuseCommandRoute(process.env, httpMcp); }
catch (error) { await httpMcp?.close(); throw error; }
const [orchestraMcpServer, ...runtimeExternalMcpServers] = httpMcp?.servers ?? [];
/** ADR-346: the MCP servers Orchestra gives this session; calls to any other server are the agent's own. */
const catalogServerNames = () => new Set((httpMcp?.servers ?? []).map(({ name }) => name));
// ADR-346: the project's blocked servers reach the adapter shims, never one of Orchestra's own.
process.env.ORCHESTRA_ACP_BLOCKED_MCP_SERVERS = JSON.stringify(blockedMcpServers(process.env).filter((name) => !catalogServerNames().has(name)));
// ADR-314/470: project and Task sessions can use their configured bundled Playwright.
// Check the live descriptor list because deferred discovery can populate it later.
const publicCommentary = createManagedPublicCommentaryController(process.env, httpMcp?.servers, httpMcp && {
  hasTool: httpMcp.hasOrchestraTool,
  /** Match the actual ACP session, not the project or the most recently used agent. */
  activeTurn(sessionId) {
    if (shuttingDown) return undefined;
    for (const [key, turn] of nativeTurns) {
      if (sessions.get(key)?.handle.backendSessionId === sessionId) return turn;
    }
  },
});
let runtimeOwnedToolSummary = httpMcp?.summary ?? [];
// Native discovery is asynchronous in V2. Only public counts cross this private process boundary;
// ACP session admission never waits for discovery, and the first prompt has one advisory deadline.
const openCodeMcpCountsFile = Object.hasOwn(OPEN_CODE_PROVIDERS, agent)
  ? path.join(stateDir, `opencode-mcp-tool-counts-${process.pid}.json`) : undefined;
if (openCodeMcpCountsFile !== undefined) process.env.ORCHESTRA_OPENCODE_MCP_TOOL_COUNTS_FILE = openCodeMcpCountsFile;
let mcpCountsRevision = 0;
let mcpCountsPublication = Promise.resolve();
let mcpCountsWarning = false;
/** Publish atomically and in order; an older discovery cannot overwrite the current catalog. */
function publishMcpCounts(snapshot, revision) {
  if (openCodeMcpCountsFile === undefined) return Promise.resolve();
  mcpCountsPublication = mcpCountsPublication.catch(() => {}).then(async () => {
    if (shuttingDown || revision !== mcpCountsRevision) return;
    const temporary = `${openCodeMcpCountsFile}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(snapshot), { encoding: "utf8", mode: 0o600 });
      if (revision === mcpCountsRevision) await rename(temporary, openCodeMcpCountsFile);
    } finally { await rm(temporary, { force: true }).catch(() => {}); }
  });
  return mcpCountsPublication.catch(() => {
    if (!mcpCountsWarning) process.stderr.write("ORCHESTRA_OPENCODE_MCP_CATALOG_DEGRADED\n");
    mcpCountsWarning = true;
  });
}
/** Publish probe results as they settle; native session admission never waits for a tool probe. */
const observeMcpDiscovery = async () => {
  const pending = httpMcp?.discovery;
  const revision = ++mcpCountsRevision;
  await publishMcpCounts({ pending: pending !== undefined, counts: {} }, revision);
  void pending?.then((summary) => {
    if (shuttingDown || pending !== httpMcp.discovery || revision !== mcpCountsRevision) return;
    runtimeOwnedToolSummary = summary;
    const counts = Object.fromEntries(summary.filter(({ state, exposedToolCount }) =>
      state === "available" && Number.isSafeInteger(exposedToolCount) && exposedToolCount > 0)
      .map(({ name, exposedToolCount }) => [name, exposedToolCount]));
    return publishMcpCounts({ pending: false, counts }, revision);
  });
};
await observeMcpDiscovery();
// Copilot reads Orchestra's MCP servers from a startup file. It is pointed at the file only when this host wrote
// it, so without MCP it starts without those tools rather than on a missing file or an earlier host's dead
// loopback credentials (ADR-254: MCP never gates ACP).
const copilotMcpConfigFile = path.join(stateDir, "copilot-orchestra-mcp.json");
const copilotMcpConfigPath = agent === "copilot" && httpMcp !== undefined ? copilotMcpConfigFile : undefined;
if (agent === "copilot") await rm(copilotMcpConfigFile, { force: true });
if (copilotMcpConfigPath !== undefined) {
  await writeFile(
    copilotMcpConfigPath,
    `${JSON.stringify(copilotMcpConfiguration(
      orchestraMcpServer,
      runtimeExternalMcpServers,
    ), null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}
const hostDirectory = path.dirname(fileURLToPath(import.meta.url));
// ADR-256: adapter shims exchange content-free token counts through host-private files; each
// adapter process has its own file beside this name.
process.env.ORCHESTRA_ACP_USAGE_FILE = path.join(stateDir, "adapter-usage.json");
// Provider-announced model controls are public catalog metadata, separate from token evidence.
// Overlapping installed-runtime hosts must never exchange their model observations.
const modelControlsFile = path.join(stateDir, `model-controls-${process.pid}.json`);
process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE = modelControlsFile;
// Totals belong to this host's adapter processes; a predecessor's would be recounted.
await Promise.all((await readdir(stateDir)).filter(name => /^adapter-usage\.json(?:\.\d+)?$/u.test(name))
  .map(name => rm(path.join(stateDir, name), { force: true })));
if (agent === "codex") process.env.CODEX_PATH = await writeCodexLauncher(stateDir, hostDirectory);
const adapterArgv = adapterCommandLine({
  adapter,
  nodeExecutable: process.execPath,
  shimEntry: path.join(hostDirectory, "acp-adapter-shim.js"),
  adapterEntry: adapterPackagePath === undefined
    ? path.resolve(requiredEnvironment(adapter.externalExecutableEnvironment))
    : path.join(path.dirname(adapterPackagePath), adapter.executable),
  adapterArguments: adapter.arguments({
    copilotMcpConfigPath,
    runtimeServerNames: runtimeExternalMcpServers.map(({ name }) => name),
  }),
});
const adapterVersion = adapterPackage === undefined
  ? requiredEnvironment(adapter.externalVersionEnvironment)
  : requiredText(adapterPackage.version, "adapterVersion");
const sessionStore = createRuntimeStore({ stateDir });
// V2 ACP overrides reset codemode on a later model call. The exact admitted catalog is
// preconfigured with direct tools instead; own configured servers still join it.
const runtimeMcpServers = agent === "copilot" || Object.hasOwn(OPEN_CODE_PROVIDERS, agent) ? [] : httpMcp?.servers ?? [];
// Codex ACPX otherwise filters requested names against ambient project/global
// configuration before serializing session/new. The managed descriptor list is
// the authoritative per-Task catalog; disabling that compatibility filter keeps
// every discovered bundled schema in the model-facing request.
if (agent === "codex") process.env.DISABLE_MCP_CONFIG_FILTERING = "true";
const runtime = createAcpRuntime({
  cwd: defaultCwd,
  sessionStore,
  agentRegistry: createAgentRegistry({ overrides: { [agent]: adapterArgv } }),
  mcpServers: runtimeMcpServers,
  // Muse's native roots are sticky across attach/reconnect. The pinned transport
  // selects readable-only roots only for a read-only host, never as write grants.
  ...(agent === "muse" ? { orchestraWorkspaceDirectories: {
    workspaceAccess: process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS ?? "readOnly",
    writable: optionalWritableDirectoriesEnvironment(),
    readable: JSON.parse(process.env.ORCHESTRA_ACP_ADDITIONAL_READABLE_DIRECTORIES ?? "[]"),
  } } : {}),
  permissionMode: analysisOnly || (taskHelper && workspaceAccess === "readWrite") ? "deny-all" :
    process.env.ORCHESTRA_ACP_WORKSPACE_ACCESS === "readWrite"
      ? "approve-all"
      : "approve-reads",
  nonInteractivePermissions: "fail",
  onPermissionRequest: analysisOnly ? () => ({ outcome: "cancel" }) :
    createAcpPermissionHandler({ publicCommentary, taskHelper, checkWorkspace, workspaceAccess, permissionDiagnostics, toolPermissions }),
  timeoutMs: positiveInteger(
    process.env.ORCHESTRA_ACP_TURN_TIMEOUT_MS,
    180_000,
  ),
  probeAgent: agent,
});

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  void receive(line);
});
input.on("close", () => {
  void shutdown();
});
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

/** Validate one bounded private command frame and return its correlated receipt with sanitized failure metadata. */
async function receive(line) {
  if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
    send({
      protocolVersion: PROTOCOL_VERSION,
      kind: "failure",
      code: "FRAME_LIMIT_EXCEEDED",
      retryable: false,
    });
    return;
  }
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (
    !isRecord(request) ||
    request.protocolVersion !== PROTOCOL_VERSION ||
    !isText(request.id) ||
    !isText(request.method)
  ) {
    return;
  }
  try {
    const result = await dispatch(request.method, request.params ?? {});
    send({
      protocolVersion: PROTOCOL_VERSION,
      kind: "response",
      id: request.id,
      ok: true,
      result,
    });
  } catch (error) {
    const failure = error instanceof SessionPreparationFailure ? error.cause : error;
    send({
      protocolVersion: PROTOCOL_VERSION,
      kind: "response",
      id: request.id,
      ok: false,
      error: {
        code: errorCode(failure),
        retryable: isRetryable(failure),
        ...(error instanceof SessionPreparationFailure
          ? { preparationReasonCode: error.preparationReasonCode } : {}),
      },
    });
  }
}

/** Dispatch ACP commands; MCP availability never gates them, and unavailable tools fail their own calls. */
async function dispatch(method, rawParams) {
  const params = requireRecord(rawParams, "params");
  switch (method) {
    case "health": {
      const report = await runtime.doctor();
      return { ready: report.ok === true, ...(systemInstructionsDigest === undefined ? {} : { systemInstructions: systemInstructionsDigest }) };
    }
    case "capabilities":
      return {
        agent,
        adapterVersion,
        transport: "acp-jsonrpc-stdio",
        protocolVersion: PROTOCOL_VERSION,
        features: { nativeSteering: [...sessions.values()].some(session => session.features?.nativeSteering === true) },
        orchestraToolSurface: noMcp ? "none" :
          !process.env.ORCHESTRA_AGENT_BRIDGE_URL ? "progress" :
            process.env.ORCHESTRA_AGENT_BRIDGE_ROLE === "reader" ? "read" :
            process.env.ORCHESTRA_AGENT_BRIDGE_ROLE === "manager" ? "knowledge" : "terminal",
        runtimeTools: runtimeOwnedToolSummary,
        mcpConfiguration: noMcp ? { state: "notConfigured" }
          : httpMcp?.configuration ?? { state: "unavailable", reasonCode: mcpStartupFailure?.code ?? "MCP_INITIALIZATION_FAILED" },
        mcpExposure: runtimeOwnedToolSummary.map(({ name, state, reasonCode, discoveredToolCount, discoveredToolNames, exposedToolCount, exposedToolNames }) => ({
          name,
          state,
          ...(reasonCode === undefined ? {} : { reasonCode }),
          discoveredToolCount,
          discoveredToolNames,
          exposedToolCount,
          exposedToolNames,
        })),
      };
    case "session.start":
      return startSession(params);
    case "models.list":
      return readAdvertisedModels(runtime, agent, defaultCwd);
    case "permissions.list":
      return toolPermissions === undefined ? [] : toolPermissions.list(params);
    case "permissions.decide":
      return toolPermissions?.decide(params) ?? { status: "expired" };
    case "turn.start":
      return startTurn(params);
    case "turn.steer":
      return steerTurn(params);
    case "turn.cancel":
      return cancelTurn(params);
    case "session.close":
      return closeSession(params);
    case "shutdown":

      setImmediate(() => void shutdown());
      return { closing: true };
    default:
      throw codedError("METHOD_UNSUPPORTED");
  }
}

/** Bind the native session to its checkout and exact preferences, verify HTTP MCP support and preserve required retained context. */
async function startSession(params) {
  const timing = sessionPreparationTimer();
  const sessionKey = requiredText(params.sessionKey, "sessionKey");
  const cwd = path.resolve(requiredText(params.cwd, "cwd"));
  const mode = params.sessionMode === "oneshot" ? "oneshot" : "persistent";
  if (mode === "oneshot" && (params.requireExisting === true || isText(params.resumeSessionId))) {
    throw codedError("CONFIGURATION_INVALID");
  }
  const requested = preferences(params);
  // Claude's documented custom-model option advertises this exact ID on fresh
  // and resumed adapter connections; no alias substitution or global edit.
  if (agent === "claude") configureClaudeModel(process.env, requested.model);
  if (agent === "codex") {
    const configuration = codexAdapterConfiguration(requested);
    if (boundCodexConfiguration !== undefined && boundCodexConfiguration !== configuration) {
      throw codedError("CONFIGURATION_INVALID");
    }
    // ACPX 0.13.1 replays preferences for new sessions but not resumed ones.
    // Bind this attempt's adapter startup defaults, including each reconnect,
    // without touching the user's global Codex config or inheriting its overrides.
    process.env.CODEX_CONFIG = configuration;
    boundCodexConfiguration = configuration;
  }
  const ensureOptions = {
    sessionKey,
    agent,
    mode,
    cwd,
    // Claude's exact custom option is advertised during initialization, then
    // applied and verified below. Copilot sets its model at adapter startup.
    ...(requested.model === undefined || agent === "copilot" || agent === "claude"
      ? {}
      : { sessionOptions: { model: requested.model } }),
    ...(isText(params.resumeSessionId)
      ? { resumeSessionId: params.resumeSessionId.trim() }
      : {}),
    ...await retainedConversationOptions(sessionStore, sessionKey, params.requireExisting === true,
      process.env.ORCHESTRA_ACP_PREVIOUS_CWD === undefined ? undefined : {
        previousCwd: process.env.ORCHESTRA_ACP_PREVIOUS_CWD, currentCwd: cwd,
      }, mode),
  };
  timing.mark("sessionLookupMs");
  // A catalog that was unreadable at host start gets one short, bounded retry
  // so a new session can include it; failure leaves the owned tools unchanged.
  // Copilot receives its descriptors once through its startup config file.
  if (agent !== "copilot" && httpMcp?.configuration.state === "unavailable") {
    await httpMcp.refreshConfiguration();
    await observeMcpDiscovery();
    // OpenCode reads its catalog at adapter startup, after this bounded retry.
    // models.list never creates an OpenCode adapter; its model inventory belongs to the provider.
    if (Object.hasOwn(OPEN_CODE_PROVIDERS, agent)) openCodeAdapterArguments();
    timing.mark("catalogRetryMs");
  }
  const existing = sessions.get(sessionKey);
  if (existing) {
    if (existing.cwd !== cwd || existing.mode !== mode) throw codedError("SESSION_BINDING_CHANGED");
    try {
      const handle = await applySessionPreferences(
        existing.handle,
        ensureOptions,
        requested,
      );
      const features = await nativeSteeringFeatures(handle);
      sessions.set(sessionKey, { cwd, handle, features, mode });
      return sessionResult(sessionKey, handle, features);
    } catch (error) {
      sessions.delete(sessionKey);
      throw error;
    }
  }
  const ensured = await withSessionPreparationDiagnostics("ensure", () =>
    runtime.ensureSession(ensureOptions));
  timing.mark("sessionEnsureMs");
  await requireHttpMcpSupport(runtime, sessionStore, ensured, runtimeMcpServers);
  timing.mark("mcpSupportCheckMs");
  const handle = await applySessionPreferences(
    ensured,
    ensureOptions,
    requested,
  );
  timing.mark("sessionPreferencesMs");
  const features = await nativeSteeringFeatures(handle);
  timing.mark("steeringCheckMs");
  sessions.set(sessionKey, { cwd, handle, features, mode });
  return { ...sessionResult(sessionKey, handle, features), preparationTiming: timing.counters };
}

/** Reserve the identity before the first asynchronous injection decision. Both
 * APIs share it so a definite native refusal may fall back once, while injected
 * and unknown delivery can never be resubmitted as another prompt. */
function reserveTurn(params) {
  const sessionKey = requiredText(params.sessionKey, "sessionKey");
  const requestId = requiredText(params.requestId, "requestId");
  const receiptKey = `${sessionKey}\u0000${requestId}`;
  const fingerprint = JSON.stringify(params);
  const prior = turns.get(receiptKey);
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw codedError("ACP_RUNTIME_TURN_CHANGED");
    return prior;
  }
  const session = sessions.get(sessionKey);
  if (!session) throw codedError("SESSION_NOT_FOUND");
  if (
    params.attachments !== undefined &&
    Object.hasOwn(OPEN_CODE_PROVIDERS, agent) &&
    readOpenCodeRoute(process.env, agent).imageInput !== true
  ) {
    throw codedError("ACP_RUNTIME_IMAGE_INPUT_UNSUPPORTED");
  }
  // An image that cannot fit the provider request would stay in the conversation and fail every later request.
  if (Object.hasOwn(OPEN_CODE_PROVIDERS, agent) && encodedAttachmentBytes(params.attachments) > PROVIDER_ATTACHMENT_ENCODED_BYTES) {
    throw codedError("ACP_RUNTIME_PROMPT_ATTACHMENTS_TOO_LARGE");
  }
  const reservation = { fingerprint, sessionKey, requestId, session, ordinal: ++turnOrdinal };
  rememberTurn(receiptKey, reservation);
  return reservation;
}

/** Native-only steering never invokes startTurn. The pinned transport extension
 * can return promptRequired without consuming input, or inject into the exact
 * captured active turn. Every other outcome remains uncertain. */
function steerTurn(params) {
  const reservation = reserveTurn(params);
  if (reservation.steeringReceipt) return reservation.steeringReceipt;
  if (reservation.receipt) {
    reservation.steeringReceipt = reservation.receipt.then(receipt => ({
      requestId: reservation.requestId,
      status: receipt.delivery === "steered" ? "injected" : "promptRequired",
      ...(receipt.activeRequestId === undefined ? {} : { activeRequestId: receipt.activeRequestId }),
    }));
  } else reservation.steeringReceipt = Promise.resolve().then(() => injectTurnInput(reservation, params));
  void reservation.steeringReceipt.catch(() => {});
  return reservation.steeringReceipt;
}

async function injectTurnInput({ sessionKey, requestId, session }, params) {
  const native = nativeTurns.get(sessionKey);
  const promptRequired = { requestId, status: "promptRequired",
    ...(native === undefined ? {} : { activeRequestId: native.requestId }) };
  if (session.features?.nativeSteering !== true || typeof native?.steer !== "function") return promptRequired;
  const text = requiredText(params.text, "text");
  let preparationFailure;
  const delivery = turnQueue.trySteer(sessionKey, async signal => {
    if (signal.aborted) throw codedError("ACP_RUNTIME_CANCELLATION_PENDING");
    // Reserve this decision before asynchronous attachment reads. Its original
    // lane and admission order must survive preparation and native settlement.
    let attachments;
    try { attachments = await loadPromptAttachments(session.cwd, params.attachments, turnLimits(params.limits)); }
    catch (error) {
      // Local preparation never submitted input to the native extension. Join
      // its reserved position, then reject only this input outside the queue's
      // uncertain-injection fence; later valid input keeps its own outcome.
      preparationFailure = { error };
      return promptRequired;
    }
    if (signal.aborted) throw codedError("ACP_RUNTIME_CANCELLATION_PENDING");
    if (nativeTurns.get(sessionKey) !== native) return promptRequired;
    const outcome = await native.steer({ text, attachments,
      timeoutMs: runtimeLimits().runtimeStartMs });
    if (outcome?.outcome === "promptRequired" && outcome.reason === "noRunningTurn") return promptRequired;
    if (outcome?.outcome !== "injected") throw codedError("ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
    send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.event", sessionKey, requestId,
      event: { type: "status", tag: "input_delivered", delivery: "steered", activeRequestId: native.requestId } });
    return { requestId, status: "injected", activeRequestId: native.requestId };
  });
  if (delivery === undefined) return promptRequired;
  const outcome = await delivery;
  if (preparationFailure !== undefined) throw preparationFailure.error;
  return outcome;
}

/** Routine checkpoint input uses native steering when available, otherwise a
 * FIFO follow-up. Only an explicit no-running-turn response permits fallback. */
function startTurn(params) {
  const reservation = reserveTurn(params);
  if (reservation.receipt) return reservation.receipt;
  reservation.receipt = Promise.resolve().then(async () => {
    const { sessionKey, requestId, session } = reservation;
    if (reservation.steeringReceipt || params.mode === "steer") {
      const result = await (reservation.steeringReceipt ??= injectTurnInput(reservation, params));
      if (result.status === "injected") return { requestId, status: "accepted", queued: false,
        delivery: "steered", activeRequestId: result.activeRequestId };
    }
    const lifecycle = tag => send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.event",
      sessionKey, requestId, event: { type: "status", tag } });
    const admittedAt = Date.now();
    const { queued } = turnQueue.enqueue(sessionKey, {
      ordinal: reservation.ordinal,
      queued: () => lifecycle("turn_queued"),
      started: () => lifecycle("turn_started"),
      run: signal => streamTurn(sessionKey, requestId, session.handle, params, signal, admittedAt),
      discarded: () => send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.result",
        sessionKey, requestId, result: { status: "cancelled", stopReason: "cancelled" } }),
    });
    return { requestId, status: "accepted", queued, delivery: queued ? "queued" : "prompt" };
  });
  void reservation.receipt.catch(() => {});
  return reservation.receipt;
}

/** Forward normalized activity and one terminal result; commentary tool events are projected once without exposing their duplicate lifecycle. */
async function streamTurn(sessionKey, requestId, handle, params, signal, admittedAt) {
  let nativeCompletion;
  let endPermissionTurn;
  let delivered = false;
  const session = sessions.get(sessionKey);
  try {
    if (!session) throw codedError("SESSION_NOT_FOUND");
    if (session.handle === handle) session.lastFailure = undefined;
    // ADR-327: this turn's limits, as the service sent them.
    const limits = turnLimits(params.limits);
    const attachments = await loadPromptAttachments(
      session.cwd,
      params.attachments,
      limits,
    );
    if (signal.aborted) {
      const result = { status: "cancelled", stopReason: "cancelled" };
      send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.result", sessionKey, requestId, result });
      return result;
    }
    const timeoutMs = Number.isSafeInteger(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs : positiveInteger(process.env.ORCHESTRA_ACP_TURN_TIMEOUT_MS, 180_000);
    const repeatedTools = new RepeatedToolGuard(limits.repeatedReads);
    endPermissionTurn = toolPermissions?.begin(handle.backendSessionId, signal, (id, waiting, commandCallId) => {
      repeatedTools.permission(id, waiting);
      if (process.env.ORCHESTRA_ACP_INDEPENDENT_SERVICE === "1") {
        send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.activity", sessionKey, requestId,
          activity: { type: "tool_call", toolCallId: `permission:${id}`, status: waiting ? "pending" : "completed",
            ...(commandCallId === undefined ? {} : { commandCallId }) } });
      }
    }, admittedAt + timeoutMs);
    const events = runWithContextRecovery({ runtime,
      input: { handle, text: museCommandPrompt(requiredText(params.text, "text"), process.env.ORCHESTRA_MUSE_COMMANDS_REQUIRED === "1"), attachments, signal,
        mode: params.mode === "steer" ? "steer" : "prompt", requestId,
        timeoutMs },
      enabled: Object.hasOwn(OPEN_CODE_PROVIDERS, agent), limits: runtimeLimits(), contextUsage: session.contextUsage,
      onTurnStarted: turn => { nativeCompletion = turn.result; nativeTurns.set(sessionKey, turn); } });
    const publicCommentaryToolCalls = new Set();
    // Each tool call's title as it started, so a failed update without one still names its tool.
    const toolTitles = new Map();
    const shellTimeouts = new Map();
    let result;
    for (;;) {
      const next = await events.next();
      if (next.done) { result = next.value; break; }
      const event = next.value;
      // ADR-496: the adapter's plan usage report becomes one private status; its tool-shaped carrier goes nowhere else.
      if (agent === "claude" && event.type === "tool_call" && event.rawInput?.orchestraRuntimePhase === "planUsage") {
        const planUsage = boundedPlanUsage(event.rawInput.planUsage);
        if (planUsage !== undefined) {
          send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.event", sessionKey, requestId,
            event: { type: "status", tag: "plan_usage", planUsage } });
        }
        continue;
      }
      if (!delivered && event.type === "status" && event.tag === "prompt_started" && event.phase !== "compact") {
        delivered = true;
        send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.event", sessionKey, requestId,
          event: { type: "status", tag: "input_delivered", delivery: "prompt", activeRequestId: requestId } });
      }
      if ((["claude", "codex", "muse"].includes(agent) || Object.hasOwn(OPEN_CODE_PROVIDERS, agent)) && event.type === "tool_call" &&
          event.rawInput?.orchestraRuntimePhase === "compaction") {
        const status = event.rawInput.compactionStatus;
        send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.event", sessionKey, requestId,
          event: { type: "status", tag: status === "in_progress" ? "compaction_started"
            : status === "completed" ? "compaction_completed" : status === "cancelled" ? "compaction_cancelled" : "compaction_failed" } });
      }
      // Forward tool wait metadata before commentary filtering. This private
      // control frame contains no arguments/output and is never journaled or
      // displayed. Standalone stdio clients retain their existing vocabulary.
      const stopRepeatedTools = repeatedTools.observe(event);
      if (process.env.ORCHESTRA_ACP_INDEPENDENT_SERVICE === "1" && ["claude", "codex", "muse"].includes(agent) &&
          event.type === "tool_call" && typeof event.toolCallId === "string" &&
          event.rawInput?.orchestraRuntimePhase !== "compaction") {
        send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.activity", sessionKey, requestId,
          activity: { type: "tool_call", toolCallId: event.toolCallId, status: event.status, timingHint: toolTimingHint(event), ...repeatedTools.readCounts } });
      }
      if (event.type === "status" && event.tag === "usage_update" &&
          Number.isFinite(event.used) && Number.isFinite(event.size) && event.used >= 0 && event.size > 0) {
        session.contextUsage = { used: event.used, size: event.size };
      }
      if (stopRepeatedTools) {
        send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.event", sessionKey, requestId,
          event: { type: "status", tag: "repetitive_tool_loop", count: repeatedTools.limit } });
        await Promise.race([
          runtime.cancel({ handle, reason: "repetitive-tool-loop" }).catch(() => undefined),
          new Promise(resolve => setTimeout(resolve, 3_000)),
        ]);
        throw codedError("REPETITIVE_TOOL_LOOP");
      }
      const commentary = publicCommentary.observe(
        event,
        handle.backendSessionId,
      );
      if (commentary) {
        if (!publicCommentaryToolCalls.has(commentary.toolCallId)) {
          publicCommentaryToolCalls.add(commentary.toolCallId);
          send({
            protocolVersion: PROTOCOL_VERSION,
            kind: "turn.event",
            sessionKey,
            requestId,
            event: commentary.event,
          });
        }
        continue;
      }
      if (
        event?.type === "tool_call" &&
        typeof event.toolCallId === "string" &&
        publicCommentaryToolCalls.has(event.toolCallId)
      ) {
        continue;
      }
      send({
        protocolVersion: PROTOCOL_VERSION,
        kind: "turn.event",
        sessionKey,
        requestId,
        event: projectRuntimeActivityEvent(event, toolTitles, Object.hasOwn(OPEN_CODE_PROVIDERS, agent), shellTimeouts, catalogServerNames, openCodeOwnServers,
          permissionDiagnostics.observe(event, handle.backendSessionId)),
      });
    }
    await turnQueue.settleSteering(sessionKey, signal);
    if (agent === "openrouter" && result?.status === "failed") publishOpenRouterFailure(sessionKey, requestId, result.error);
    const terminal = normalizeTurnResult(result);
    if (session.handle === handle) session.lastFailure = terminal.error?.code;
    send({
      protocolVersion: PROTOCOL_VERSION,
      kind: "turn.result",
      sessionKey,
      requestId,
      result: terminal,
    });
    return terminal;
  } catch (error) {
    await turnQueue.settleSteering(sessionKey, signal);
    if (agent === "openrouter") publishOpenRouterFailure(sessionKey, requestId, error);
    if (session?.handle === handle && nativeCompletion !== undefined) session.lastFailure = errorCode(error);
    send({
      protocolVersion: PROTOCOL_VERSION,
      kind: "turn.failure",
      ...(runtimeErrorMessage(error) === undefined ? {} : { message: runtimeErrorMessage(error) }),
      sessionKey,
      requestId,
      code: errorCode(error),
      retryable: turnFailureRetryable(error, errorCode(error)),
    });
    // A local projection/guard failure does not prove the adapter stopped. Keep
    // the conversation reserved until the exact native result settles.
    if (nativeCompletion !== undefined) {
      try { await nativeTurns.get(sessionKey)?.cancel(); }
      catch { /* Stop remains uncertain until the exact native result below. */ }
      finally { await nativeCompletion; }
    }
    return { status: "failed" };
  } finally {
    endPermissionTurn?.();
    if (nativeTurns.get(sessionKey)?.result === nativeCompletion) nativeTurns.delete(sessionKey);
  }
}

/** Provider prose is visible output; local execution limits are explained once by the controller with captured counters. */
function publishOpenRouterFailure(sessionKey, requestId, error) {
  const text = openRouterFailureMessage(error);
  if (text === undefined) return;
  send({ protocolVersion: PROTOCOL_VERSION, kind: "turn.event", sessionKey, requestId,
    event: { type: "public_commentary", messageId: `provider-error-${requestId}`, text: `OpenRouter: ${text}` } });
}

/** Address cancellation to the existing native handle and return only after the runtime acknowledges it. */
async function cancelTurn(params) {
  const sessionKey = requiredText(params.sessionKey, "sessionKey");
  const session = sessions.get(sessionKey);
  if (!session) throw codedError("SESSION_NOT_FOUND");
  httpMcp?.traceStop(params.mcpStopReason === "MCP_TURN_ENDED" ? "MCP_TURN_ENDED" : "MCP_TURN_STOPPED");
  // Stop native model/tool work immediately while the command owner drains its
  // tree. A slow or failed command stop must not delay sending native cancel.
  await turnQueue.cancel(sessionKey, async () => {
    const outcomes = await Promise.allSettled([httpMcp?.cancelCommands(), nativeTurns.get(sessionKey)?.cancel()]);
    const failed = outcomes.find(outcome => outcome.status === "rejected");
    if (failed) throw failed.reason;
  }, Math.min(runtimeLimits().toolCallMs, 60_000));
  return { sessionKey, cancelled: true };
}

/** Close the selected handle; persistent conversation state is discarded only when explicitly requested. */
async function closeSession(params) {
  const sessionKey = requiredText(params.sessionKey, "sessionKey");
  const session = sessions.get(sessionKey);
  if (session) {
    let cancellationFailure;
    try { await cancelTurn({ sessionKey, mcpStopReason: "MCP_TURN_ENDED" }); } catch (error) { cancellationFailure = error; }
    await runtime.close({
      handle: session.handle,
      reason: "orchestra-session-closed",
      discardPersistentState: session.mode === "oneshot" || params.discardPersistentState === true,
    });
    if (cancellationFailure) throw cancellationFailure;
    if (Object.hasOwn(OPEN_CODE_PROVIDERS, agent) && params.discardPersistentState !== true) {
      await markOversizedManagerConversation(sessionStore, process.env.ORCHESTRA_AGENT_BRIDGE_ROLE, sessionKey, session,
        () => sessions.get(sessionKey) === session);
    }
    if (sessions.get(sessionKey) === session) sessions.delete(sessionKey);
  }
  return { sessionKey, closed: true };
}

/** Close all native handles and HTTP MCP resources while retaining persistent conversation state. */
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  httpMcp?.traceStop("MCP_RUNTIME_SHUTDOWN");
  input.close();
  await Promise.allSettled(
    [...sessions.keys()].map(sessionKey => closeSession({ sessionKey })),
  );
  await httpMcp?.close();
  await rm(modelControlsFile, { force: true }).catch(() => {});
  await mcpCountsPublication.catch(() => {});
  if (openCodeMcpCountsFile !== undefined) await rm(openCodeMcpCountsFile, { force: true }).catch(() => {});
  process.exitCode = 0;
}

/** Parse optional exact session preferences and refuse unsupported experimental context management. */
function preferences(params) {
  if (
    (params.experimentalContextManagement !== undefined &&
      typeof params.experimentalContextManagement !== "boolean") ||
    (params.experimentalContextManagement === true && agent !== "codex")
  ) {
    throw Object.assign(new Error("Experimental context management is not supported by this runtime"), {
      code: "CONFIGURATION_INVALID",
    });
  }
  return {
    runtimeKind: agent,
    model: optionalText(params.model),
    effort: optionalText(params.reasoningEffort),
    speed: optionalText(params.speed),
    experimentalContextManagement: params.experimentalContextManagement === true,
  };
}

/** Verify selected preferences, allowing replacement only before any turn and never when retained context is required. */
async function applySessionPreferences(handle, ensureOptions, requested) {
  if (agent === "copilot") {
    // Copilot applies model and reasoning flags to every ACP session at server
    // startup, but does not echo those fixed values through ACP status. The
    // exact supervised argv is therefore the verification boundary.
    return handle;
  }
  return withSessionPreparationDiagnostics("preferences", (observe) => applyOrReplaceSessionPreferences(
    runtime,
    handle,
    ensureOptions,
    requested,
    { store: sessionStore, canReplace: () => !ensureOptions.requireExisting && ![...turns.keys()].some((key) => key.startsWith(`${ensureOptions.sessionKey}\u0000`)),
      startupServerNames: (httpMcp?.servers ?? []).map(({ name }) => name), observe },
  ));
}

/** Return the host session coordinate and runtime handle metadata without exposing provider state. */
function sessionResult(sessionKey, handle, features) {
  return {
    sessionKey,
    backend: handle.backend,
    runtimeSessionName: handle.runtimeSessionName,
    features,
  };
}

/** Report actual negotiated support from the current owned client. The upstream
 * runtime alone does not expose steering and every other adapter stays FIFO. */
async function nativeSteeringFeatures(handle) {
  return { nativeSteering: (agent === "claude" || agent === "muse") && typeof runtime.getNativeSteeringFeatures === "function" &&
    (await runtime.getNativeSteeringFeatures({ handle }))?.nativeSteering === true };
}

/** Retain a bounded insertion-ordered set of recently accepted turn IDs for duplicate suppression. */
function rememberTurn(key, receipt) {
  turns.delete(key);
  turns.set(key, receipt);
  while (turns.size > MAX_RECENT_TURN_RECEIPTS) {
    turns.delete(turns.keys().next().value);
  }
}

/** Reserve stdout for one JSONL protocol frame per write. */
function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

/** Require nonempty launch configuration rather than silently falling back to ambient defaults. */
function requiredEnvironment(name) {
  return requiredText(process.env[name], name);
}

/** Provider modules supply configuration; every model uses the same ACP harness. */
function openCodeAdapterArguments() {
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(createOpenCodeConfig({
    ...readOpenCodeRoute(process.env, agent),
    additionalWritableDirectories: optionalWritableDirectoriesEnvironment(),
  }));
  // ADR-410: OpenCode's own servers join its configuration; their calls are reported as the agent's own.
  openCodeOwnServers = configureIsolatedOpenCode(process.env, defaultCwd, catalogServerNames(), httpMcp?.servers ?? []);
  return ["acp"];
}

/** Admit only bounded explicit absolute write roots, with no wildcard expansion. */
function optionalWritableDirectoriesEnvironment() {
  const encoded = process.env.ORCHESTRA_ACP_ADDITIONAL_WRITABLE_DIRECTORIES;
  if (encoded === undefined) return [];
  let values;
  try {
    values = JSON.parse(encoded);
  } catch {
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_WRITE_ROOT_INVALID");
  }
  if (!Array.isArray(values) || values.length > 8) {
    throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_WRITE_ROOT_INVALID");
  }
  return values.map((value) => {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.length > 4_096 ||
      value.includes("\0") ||
      /[*?]/u.test(value) ||
      !path.isAbsolute(value)
    ) {
      throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_WRITE_ROOT_INVALID");
    }
    return path.resolve(value);
  });
}

/** Select the packaged OpenCode binary for the host architecture and libc; unsupported platforms fail admission. */
function openCodeRuntimePackage() {
  if (process.platform === "win32" && process.arch === "x64") {
    return {
      packageName: "@opencode/cli-windows-x64-baseline",
      executable: "bin/opencode.exe",
    };
  }
  if (process.platform === "win32" && process.arch === "arm64") {
    return {
      packageName: "@opencode/cli-windows-arm64",
      executable: "bin/opencode.exe",
    };
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return {
      packageName: "@opencode/cli-darwin-x64-baseline",
      executable: "bin/opencode",
    };
  }
  if (process.platform === "darwin" && process.arch === "arm64") {
    return {
      packageName: "@opencode/cli-darwin-arm64",
      executable: "bin/opencode",
    };
  }
  if (process.platform === "linux" && process.arch === "x64") {
    const musl = process.report?.getReport()?.header?.glibcVersionRuntime === undefined;
    return {
      packageName: musl
        ? "@opencode/cli-linux-x64-baseline-musl"
        : "@opencode/cli-linux-x64-baseline",
      executable: "bin/opencode",
    };
  }
  if (process.platform === "linux" && process.arch === "arm64") {
    const musl = process.report?.getReport()?.header?.glibcVersionRuntime === undefined;
    return {
      packageName: musl ? "@opencode/cli-linux-arm64-musl" : "@opencode/cli-linux-arm64",
      executable: "bin/opencode",
    };
  }
  throw new Error("ACP_RUNTIME_LOCAL_PROVIDER_PLATFORM_UNSUPPORTED");
}

/** Use the default only when a timeout is absent; reject nonpositive or unsafe supplied values. */
function positiveInteger(value, fallback) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("ACP_RUNTIME_TIMEOUT_INVALID");
  }
  return parsed;
}

/** Trim present preferences and omit blank optional values. */
function optionalText(value) {
  return isText(value) ? value.trim() : undefined;
}

/** Require and normalize command identity/configuration text with a field-specific symbolic error. */
function requiredText(value, name) {
  if (!isText(value)) throw codedError(`${name.toUpperCase()}_INVALID`);
  return value.trim();
}

/** Reject non-object command parameters before dispatching a lifecycle operation. */
function requireRecord(value, name) {
  if (!isRecord(value)) throw codedError(`${name.toUpperCase()}_INVALID`);
  return value;
}

/** Recognize nonempty protocol/configuration strings without coercing other values. */
function isText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** Require a non-null object shape rather than arrays or primitive command values. */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Attach a machine-readable cause for the private host response envelope. */
/** ADR-496: a plan usage report as plain, small JSON; the service checks its fields. */
function boundedPlanUsage(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  try {
    const text = JSON.stringify(value);
    return Buffer.byteLength(text, "utf8") <= 4096 ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

function codedError(code) {
  return Object.assign(new Error(code), { code });
}

/** Preserve reviewed MCP, session and argument causes, and normalize provider failures without forwarding raw error text. */
function errorCode(error) {
  const code = isText(error?.code) ? error.code.toUpperCase() : "";
  if (/^MCP_[A-Z0-9_]{1,92}$/u.test(code)) return code;
  const normalized = normalizedFailureCode(error);
  if (normalized !== "ACP_RUNTIME_FAILURE") return normalized;
  if (
    [
      "METHOD_UNSUPPORTED",
      "SESSION_BINDING_CHANGED",
      "SESSION_NOT_FOUND",
      "TASK_RETRY_CONTEXT_UNAVAILABLE",
      "ACP_RUNTIME_AGENT_UNSUPPORTED",
      "ACP_RUNTIME_IMAGE_INPUT_UNSUPPORTED",
      "ACP_RUNTIME_PROMPT_ATTACHMENTS_INVALID",
      "ACP_RUNTIME_PROMPT_ATTACHMENT_INVALID",
      "ACP_RUNTIME_PROMPT_ATTACHMENT_UNAVAILABLE",
      "ACP_RUNTIME_PROMPT_ATTACHMENT_OUTSIDE_WORKSPACE",
      "ACP_RUNTIME_PROMPT_ATTACHMENT_INTEGRITY_FAILED",
      "ACP_RUNTIME_PROMPT_ATTACHMENTS_TOO_LARGE",
      "ACP_RUNTIME_TURN_CHANGED",
      "ACP_RUNTIME_CANCELLATION_PENDING",
      "ACP_RUNTIME_CANCEL_OUTCOME_UNCERTAIN",
      "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN",
      "MCP_HTTP_NOT_SUPPORTED",
    ].includes(code) ||
    /^(?:PARAMS|SESSIONKEY|CWD|TEXT|REQUESTID)_INVALID$/u.test(code)
  ) {
    return code;
  }
  return "ACP_RUNTIME_FAILURE";
}

/** Classify causes without performing retries; authentication, invalid context/configuration and cancellation remain terminal. */
function isRetryable(error) {
  const code = errorCode(error);
  if (code === "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN") return false;
  if (code.startsWith("MCP_")) return ["MCP_CONFIGURATION_UNAVAILABLE", "MCP_REQUEST_TIMEOUT"].includes(code);
  return ![
    "AUTHENTICATION_REQUIRED",
    "TURN_LIMIT_EXCEEDED",
    "CONFIGURATION_INVALID",
    "MODEL_UNSUPPORTED",
    "PROVIDER_HISTORY_INVALID",
    "PROVIDER_REQUEST_TOO_LARGE",
    // ADR-260: these never clear by resending the same request.
    "CONTEXT_WINDOW_EXCEEDED",
    "PROVIDER_QUOTA_EXHAUSTED",
    "PROVIDER_REFUSED",
    "PERMISSION_DENIED",
    "METHOD_UNSUPPORTED",
    "SESSION_BINDING_CHANGED",
    "SESSION_NOT_FOUND",
    "TASK_RETRY_CONTEXT_UNAVAILABLE",
    "ACP_RUNTIME_AGENT_UNSUPPORTED",
    "ACP_RUNTIME_IMAGE_INPUT_UNSUPPORTED",
    "ACP_RUNTIME_PROMPT_ATTACHMENTS_INVALID",
    "ACP_RUNTIME_PROMPT_ATTACHMENT_INVALID",
    "ACP_RUNTIME_PROMPT_ATTACHMENT_UNAVAILABLE",
    "ACP_RUNTIME_PROMPT_ATTACHMENT_OUTSIDE_WORKSPACE",
    "ACP_RUNTIME_PROMPT_ATTACHMENT_INTEGRITY_FAILED",
    "ACP_RUNTIME_PROMPT_ATTACHMENTS_TOO_LARGE",
    "ACP_RUNTIME_TURN_CHANGED",
    "ACP_RUNTIME_CANCELLATION_PENDING",
    "ACP_RUNTIME_CANCEL_OUTCOME_UNCERTAIN",
    "MCP_HTTP_NOT_SUPPORTED",
    "CANCELLED",
  ].includes(code) && !code.endsWith("_INVALID");
}
