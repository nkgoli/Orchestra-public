/** Own managed ACP host startup, process leases and minimal child environment. Discovery captures observations then closes its process; execution binds the selected adapter and workspace authority. */
import { access, mkdir, readdir, realpath } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  AgentTaskBinding,
  ProjectAgentReasoningEffort,
  ProjectAgentSpeed,
} from "../../domain/index.js";
import { isValidProjectAgentBilling, limitAmount, type AdjustableLimitsPort, type ProjectAgentBilling } from "../../domain/index.js";
import type {
  OperationalDiagnosticEvent,
  OperationalDiagnosticsPort,
} from "../../ports/index.js";
import {
  StdioAcpRuntimeHostClient,
  AcpRuntimeHostClientError,
  ACP_RUNTIME_HOST_AGENTS,
  type AcpRuntimeHostAgent,
  type AcpRuntimeHostClientPort,
  type StdioAcpRuntimeHostClientOptions,
} from "./acp-runtime-host-client.js";
import { ReconnectableAcpRuntimeHostClient } from "./reconnectable-acp-runtime-host-client.js";
import type { RuntimeTerminalSubmissionLookup } from "./runtime-service-recovery-receipts.js";
import { resolveOpenCodeRoute } from "./open-code-provider-route.js";
import { NativeAgentProcessOwnership } from "./native-agent-process-ownership.js";
import { ORCHESTRA_AGENT_SKILLS, ORCHESTRA_MANAGER_DECISION_SKILL } from "./orchestra-agent-skills.js";
import { executableMatchesFingerprint } from "./executable-fingerprint.js";
import { turnTimingDiagnostics } from "./turn-timing.js";
import { McpCallTraceReceiver } from "./mcp-call-trace.js";
import type { HelperPermissionOwner, NativeToolPermissionDirectory } from "./native-tool-permissions.js";

const DEFAULT_START_TIMEOUT_MS = 90_000;

/**
 * ADR-327: the limits an agent runtime reads when it starts, passed as ORCHESTRA_RUNTIME_LIMITS. The image, Git and design
 * tools wait a little longer than the service's own timeouts, so the service's answer reaches the agent first.
 */
export function runtimeHostLimits(limits: AdjustableLimitsPort): Readonly<Record<string, number>> {
  return {
    runtimeStartMs: limitAmount(limits, "runtimeStartSeconds"),
    runtimeStopMs: limitAmount(limits, "runtimeStopSeconds"),
    modelIdleMs: limitAmount(limits, "modelIdleSeconds"),
    compactionMs: limitAmount(limits, "compactionSeconds"),
    overflowCompactionAttempts: limits.value("overflowCompactionAttempts"),
    customRequestRetries: limits.value("customRequestRetries"),
    backgroundCommandMs: limitAmount(limits, "backgroundCommandSeconds"),
    commandYieldMs: limitAmount(limits, "commandYieldSeconds"),
    commandOutputBytes: limitAmount(limits, "commandOutputKib"),
    backgroundCommandCount: limits.value("backgroundCommandCount"),
    commandSessionCount: limits.value("commandSessionCount"),
    shellCommandMs: limitAmount(limits, "shellCommandSeconds"),
    toolCallMs: limitAmount(limits, "toolCallSeconds"),
    liveMcpResponseBytes: limitAmount(limits, "mcpResponseMegabytes"),
    modelOutputTokens: limits.value("modelOutputTokens"),
    assumedContextWindowTokens: limits.value("assumedContextWindowTokens"),
    imageToolMs: limitAmount(limits, "imageGenerationSeconds") + 15_000,
    gitUpstreamToolMs: limitAmount(limits, "gitOperationSeconds") + 30_000,
    designToolMs: limitAmount(limits, "designRenderSeconds") + 15_000,
    toolOpenMs: limitAmount(limits, "toolOpenMinutes"),
    humanPermissionMs: limitAmount(limits, "humanWaitMinutes"),
  };
}
const MINIMAL_ENVIRONMENT_KEYS = [
  "APPDATA",
  "COMSPEC",
  "HOME",
  "LOCALAPPDATA",
  "PATH",
  "PATHEXT",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "WINDIR",
] as const;

export interface ManagedAcpRuntimeHostLease {
  readonly client: AcpRuntimeHostClientPort;
  /** ADR-400: the SHA-256 of the standing instructions the host holds in its runtime's system channel, as the host reports it. */
  readonly systemInstructionsDigest?: string;
  close(): Promise<void>;
}

export interface ManagedAcpRuntimeHostOptions {
  readonly dataRoot: string;
  readonly terminalSubmissions?: RuntimeTerminalSubmissionLookup;
  /** Native-owned data-folder move; project workspaces outside this root stay exact. */
  readonly workspaceRelocation?: { readonly from: string; readonly to: string };
  /** Retained provider history; runtime receipts and process ownership stay in dataRoot. */
  readonly conversationDataRoot?: string;
  readonly runtimeRoot: string;
  /** Verified packaged runtime manifest digest used to retire stale retained hosts after an app upgrade. */
  readonly runtimeReleaseDigest?: string;
  readonly nodeExecutable: string;
  readonly nativeSupervisorExecutable?: string;
  readonly processOwnershipRoot?: string;
  readonly executionBinding?: AgentTaskBinding;
  readonly nativeToolPermissions?: NativeToolPermissionDirectory;
  readonly nativePermissionAgentId?: string;
  readonly helperOwner?: HelperPermissionOwner;
  readonly parentEnvironment: Readonly<Record<string, string | undefined>>;
  readonly agent: AcpRuntimeHostAgent;
  readonly cwd: string;
  readonly workspaceAccess: "readOnly" | "readWrite";
  /** Exact service-admitted attempt roots writable outside the workspace binding. */
  readonly additionalWritableDirectories?: readonly string[];
  readonly additionalReadableDirectories?: readonly string[];
  /** ADR-346: the agent's own MCP servers the project blocks; the host leaves Orchestra's own servers out. */
  readonly blockedMcpServers?: readonly string[];
  /** ADR-400: standing instructions the host adopts into its runtime's system channel when the runtime has one. */
  readonly systemInstructionsFile?: string;
  readonly reasoningEffort?: ProjectAgentReasoningEffort;
  readonly speed?: ProjectAgentSpeed;
  readonly configuredModel?: string;
  /** ADR-416: exact admitted installed Claude Code executable; the claude agent requires it and has no bundled copy. */
  readonly claudeCodeExecutable?: string;
  /** ADR-496: the account a Claude Code profile bills; absent is Claude Code's own sign-in. */
  readonly claudeBilling?: ProjectAgentBilling;
  /** ADR-496: the folder Claude Code keeps its separate Anthropic API sign-in in; `anthropicApi` billing requires it. */
  readonly claudeApiConfigDirectory?: string;
  /** ADR-416: exact admitted installed Codex executable the app-server stand-in runs; the codex agent requires it. */
  readonly codexExecutable?: string;
  /** ADR-459: observed version of the exact admitted installed CLI, including same-path replacements. */
  readonly installedVersion?: string;
  /** Optional native-observed content fingerprint for an installed route such as Muse. */
  readonly installedFingerprint?: string;
  /** Native-admitted Muse account configuration home, frozen with this installation observation. */
  readonly installedConfigHome?: string;
  /** Exact observed GitHub Copilot native executable and version. */
  readonly githubCopilotCli?: {
    readonly executable: string;
    readonly version: string;
  };
  /** Exact reviewed installed route; Muse's MSP executable is driven by the packaged ACP bridge. */
  readonly externalAcpCli?: {
    readonly executable: string;
    readonly version: string;
    readonly arguments: readonly string[];
  };
  /** Exact selected Ollama local or cloud model route used by the shared OpenCode ACP harness. */
  readonly ollama?: {
    readonly modelId: string;
    readonly baseUrl: string;
    readonly contextWindowTokens: number | null;
    readonly imageInput?: boolean;
  };
  /** Loopback route and short-lived token for the exact native OpenRouter adapter. */
  readonly openRouter?: { readonly modelId: string; readonly baseUrl: string; readonly contextWindowTokens: number; readonly maxOutputTokens?: number; readonly routeToken: string; readonly imageInput?: boolean };
  readonly customModel?: { readonly reasoningField?: "reasoning_content"; readonly modelId: string; readonly baseUrl: string; readonly contextWindowTokens: number | null; readonly routeToken: string; readonly imageInput?: boolean };
  readonly nvidiaKimi?: {
    readonly modelId: string;
    readonly baseUrl: string;
    readonly contextWindowTokens: number | null;
    readonly routeToken: string;
  };
  readonly diagnostics?: OperationalDiagnosticsPort;
  readonly diagnosticCoordinates?: Pick<
    OperationalDiagnosticEvent,
    | "projectId"
    | "workItemId"
    | "attemptId"
    | "operationId"
    | "correlationId"
  >;
  readonly includeAttemptBridgeAuthority?: boolean;
  readonly startTimeoutMs?: number;
  /** ADR-327: the human-set limits; read when the runtime starts. */
  readonly limits?: AdjustableLimitsPort;
  readonly turnTimeoutMs?: number;
  readonly verifyPackage?: () => Promise<void>;
  /** Inject the native execution probe for deterministic host-boundary tests. */
  readonly prepareMuseSandbox?: (input: { executable: string; environment: Readonly<Record<string, string>>; cwd: string; timeoutMs: number }) => Promise<string>;
  readonly createClient?: (
    options: StdioAcpRuntimeHostClientOptions,
  ) => AcpRuntimeHostClientPort;
}

/**
 * Owns one attempt-scoped ACP host process. The host inherits a minimal
 * environment and launches only the exact pinned adapter selected by Orchestra.
 */
export class ManagedAcpRuntimeHostSupervisor {
  readonly #options: ManagedAcpRuntimeHostOptions;
  readonly #openCodeRoute: ReturnType<typeof resolveOpenCodeRoute>;

  /** Discovery retains observations, not an idle process tree per catalog model. */
  async discover(): Promise<ManagedAcpRuntimeHostLease> {
    if (this.#options.executionBinding !== undefined) {
      throw new Error("ACP_RUNTIME_DISCOVERY_EXECUTION_BOUND");
    }
    const initial = await this.start();
    let health: unknown;
    let capabilities: unknown;
    try {
      [health, capabilities] = await Promise.all([
        initial.client.request("health", {}),
        initial.client.request("capabilities", {}),
      ]);
    } finally {
      await initial.close();
    }
    let closed = false;
    const refreshes = new Set<Promise<unknown>>();
    const start = () => new ManagedAcpRuntimeHostSupervisor(this.#options).start();
    /** Stop discovery reads and await outstanding short-lived refresh leases before closure finishes. */
    const close = async () => {
      closed = true;
      await Promise.allSettled([...refreshes]);
    };
    const client: AcpRuntimeHostClientPort = {
      /** Serve cached health/capabilities and use a short-lived host only for model refresh; reject execution requests on discovery leases. */
      async request<T>(method: string, params: Readonly<Record<string, unknown>>): Promise<T> {
        if (closed) throw new Error("ACP_RUNTIME_DISCOVERY_CLOSED");
        if (method === "health") return structuredClone(health) as T;
        if (method === "capabilities") return structuredClone(capabilities) as T;
        if (method !== "models.list") throw new Error("ACP_RUNTIME_DISCOVERY_ONLY");
        const refresh = (async () => {
          const lease = await start();
          try {
            return await lease.client.request<T>(method, params);
          } finally {
            await lease.close();
          }
        })();
        refreshes.add(refresh);
        try { return await refresh; } finally { refreshes.delete(refresh); }
      },
      // Discovery never owns an execution or its event stream.
      async *events() {},
      close,
    };
    return { client, close };
  }
  #lease: Promise<ManagedAcpRuntimeHostLease> | undefined;

  /** Validate exact adapter, path and workspace-access bindings before permitting a managed host start. */
  constructor(options: ManagedAcpRuntimeHostOptions) {
    if (!ACP_RUNTIME_HOST_AGENTS.includes(options.agent)) throw new Error("ACP_RUNTIME_AGENT_UNSUPPORTED");
    if ((options.nativeSupervisorExecutable === undefined) !== (options.processOwnershipRoot === undefined) ||
        (options.nativeSupervisorExecutable !== undefined && !isAbsolute(options.nativeSupervisorExecutable)) ||
        (options.processOwnershipRoot !== undefined && !isAbsolute(options.processOwnershipRoot))) {
      throw new Error("ACP_PROCESS_SUPERVISION_CONFIGURATION_INVALID");
    }
    for (const [name, value] of [
      ["dataRoot", options.dataRoot],
      ["conversationDataRoot", options.conversationDataRoot ?? options.dataRoot],
      ["runtimeRoot", options.runtimeRoot],
      ["nodeExecutable", options.nodeExecutable],
      ["cwd", options.cwd],
    ] as const) {
      if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path`);
    }
    if (options.systemInstructionsFile !== undefined && !isAbsolute(options.systemInstructionsFile)) {
      throw new Error("systemInstructionsFile must be an absolute path");
    }
    // ADR-416/417: Codex and Claude run only the person's installed program, through their ACP connectors, like Copilot and Muse.
    if ((options.agent === "claude") !== (options.claudeCodeExecutable !== undefined)) {
      throw new Error("claude requires one exact installed Claude Code executable");
    }
    if (options.claudeCodeExecutable !== undefined && !isAbsolute(options.claudeCodeExecutable)) {
      throw new Error("claudeCodeExecutable requires an absolute Claude route");
    }
    // ADR-496: billing belongs to Claude Code alone, and the API account's folder is exact.
    if (options.claudeBilling !== undefined) claudeBillingEnvironment(options.agent, options.claudeBilling, options.claudeApiConfigDirectory);
    if ((options.agent === "codex") !== (options.codexExecutable !== undefined)) {
      throw new Error("codex requires one exact installed Codex executable");
    }
    if (options.codexExecutable !== undefined && !isAbsolute(options.codexExecutable)) {
      throw new Error("codexExecutable requires an absolute Codex route");
    }
    if (
      (options.agent === "copilot") !==
        (options.githubCopilotCli !== undefined)
    ) {
      throw new Error("copilot requires one exact installed GitHub Copilot executable");
    }
    if (
      options.githubCopilotCli !== undefined &&
      (!isAbsolute(options.githubCopilotCli.executable) ||
        options.githubCopilotCli.version.trim().length === 0)
    ) {
      throw new Error("GitHub Copilot route is invalid");
    }
    if ((options.agent === "muse") !== (options.externalAcpCli !== undefined)) {
      throw new Error("Muse requires one exact installed Muse Code route");
    }
    if (
      options.externalAcpCli !== undefined &&
      (!isAbsolute(options.externalAcpCli.executable) ||
        options.externalAcpCli.version.trim().length === 0 ||
        options.externalAcpCli.arguments.length > 32 ||
        options.externalAcpCli.arguments.some(
          (argument) => argument.length === 0 || argument.length > 4_096,
        ))
    ) {
      throw new Error("Muse Code route is invalid");
    }
    if (options.agent === "muse" && options.externalAcpCli!.arguments.length !== 0) {
      throw new Error("Muse model and effort must be selected through ACP");
    }
    this.#openCodeRoute = resolveOpenCodeRoute(options);
    if (
      (options.additionalWritableDirectories?.length ?? 0) > 0 &&
      options.workspaceAccess !== "readWrite"
    ) {
      throw new Error("additional writable directories require write access");
    }
    if (
      options.runtimeReleaseDigest !== undefined &&
      !/^[a-f0-9]{64}$/u.test(options.runtimeReleaseDigest)
    ) {
      throw new Error("runtimeReleaseDigest must be a SHA-256 digest");
    }
    if (options.installedVersion !== undefined &&
        (!["codex", "claude", "copilot", "muse"].includes(options.agent) || options.installedVersion.trim().length === 0)) {
      throw new Error("installedVersion requires the exact observed installed CLI route");
    }
    if (options.installedFingerprint !== undefined &&
        (!["codex", "claude", "copilot", "muse"].includes(options.agent) || !/^sha256:[a-f0-9]{64}$/u.test(options.installedFingerprint))) {
      throw new Error("installedFingerprint requires the exact observed installed CLI route");
    }
    if (options.installedConfigHome !== undefined && (options.agent !== "muse" ||
        !isAbsolute(options.installedConfigHome) || options.installedConfigHome.includes("\0"))) {
      throw new Error("installedConfigHome requires the exact observed Muse configuration home");
    }
    if ((options.additionalWritableDirectories?.length ?? 0) > 8 || (options.additionalReadableDirectories?.length ?? 0) > 8) {
      throw new Error("too many additional writable directories");
    }
    for (const directory of [...options.additionalWritableDirectories ?? [], ...options.additionalReadableDirectories ?? []]) {
      if (
        !isAbsolute(directory) ||
        directory.includes("\0") ||
        /[*?]/u.test(directory)
      ) {
        throw new Error("additional writable directory is invalid");
      }
    }
    this.#options = options;
  }

  /** Share this supervisor’s single start result, including failure; a new supervisor is needed for another launch. */
  start(): Promise<ManagedAcpRuntimeHostLease> {
    this.#lease ??= this.#start();
    return this.#lease;
  }

  /** Verify runtime entries, construct isolated provider state and await ready health before exposing the client lease. */
  async #start(): Promise<ManagedAcpRuntimeHostLease> {
    const preflight = async <T>(stage: string, work: () => Promise<T> | T): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        await this.#record({ severity: "error", code: "ACP_RUNTIME_HOST_PREFLIGHT_FAILED",
          reasonCode: stage, retryable: false, outcome: "failed" });
        throw error;
      }
    };
    await preflight("ACP_RUNTIME_PACKAGE_VERIFICATION", () => this.#options.verifyPackage?.());
    const additionalWritableDirectories = await preflight("ACP_RUNTIME_WRITABLE_DIRECTORIES", () => Promise.all(
      (this.#options.additionalWritableDirectories ?? []).map((directory) =>
        realpath(directory)
      ),
    ));
    const runtimeEntry = join(
      this.#options.runtimeRoot,
      "orchestra-runtime-host",
      "index.js",
    );
    const adapterEntry =
      this.#openCodeRoute !== undefined
      ? managedOpenCodeAdapterEntry(this.#options.runtimeRoot)
      : this.#options.agent === "copilot"
        ? this.#options.githubCopilotCli!.executable
        : this.#options.agent === "muse"
          ? join(this.#options.runtimeRoot, "node_modules", "@brokkai", "muse-acp", "bin", "muse-acp.cjs")
        : join(
            this.#options.runtimeRoot,
            "node_modules",
            "@agentclientprotocol",
            this.#options.agent === "codex" ? "codex-acp" : "claude-agent-acp",
            "dist",
            "index.js",
          );
    await preflight("ACP_RUNTIME_PATHS", () => Promise.all([
      access(this.#options.nodeExecutable),
      access(runtimeEntry),
      access(adapterEntry),
      ...[this.#options.claudeCodeExecutable, this.#options.codexExecutable]
        .flatMap((executable) => executable === undefined ? [] : [access(executable)]),
      mkdir(this.#options.dataRoot, { recursive: true }),
      mkdir(this.#options.cwd, { recursive: true }),
    ]));
    if (this.#options.agent === "muse") {
      await preflight("ACP_RUNTIME_MUSE_EXECUTABLE", async () => {
        if (!(await executableMatchesFingerprint(this.#options.externalAcpCli!.executable,
          this.#options.parentEnvironment["ORCHESTRA_MUSE_CODE_SHA256"]))) {
          throw new Error("ACP_RUNTIME_MUSE_EXECUTABLE_CHANGED");
        }
      });
    }
    const environment = await preflight("ACP_RUNTIME_BRIDGE_ENVIRONMENT", () => managedAcpRuntimeEnvironment(
      this.#options.parentEnvironment,
      this.#options.includeAttemptBridgeAuthority ?? false,
      this.#options,
    ));
    // Only an isolated owner helper has this service-issued binding. Ordinary readers and discovery retain their tools.
    const binding = this.#options.executionBinding;
    const helper = this.#options.helperOwner;
    if (binding?.taskId.startsWith("helper:") || helper !== undefined) {
      if (!helper || !binding || !/^helper:[a-f0-9]{64}$/u.test(binding.taskId) ||
          binding.taskId !== binding.attemptId || binding.taskId !== binding.workReceiptId ||
          binding.attemptId === helper.attemptId || binding.taskId === helper.taskId ||
          !this.#options.nativePermissionAgentId || this.#options.includeAttemptBridgeAuthority !== false ||
          this.#options.additionalReadableDirectories?.length || additionalWritableDirectories.length ||
          (this.#options.workspaceAccess === "readWrite" && !this.#options.nativeToolPermissions)) {
        throw new Error("ACP_RUNTIME_HELPER_BINDING_INVALID");
      }
      environment.ORCHESTRA_ACP_TASK_HELPER = "1";
    }
    const analysisOnly = binding?.taskId.startsWith("analysis:") === true;
    if (analysisOnly) {
      if (binding.taskId !== binding.attemptId || binding.taskId !== binding.workReceiptId ||
          this.#options.workspaceAccess !== "readOnly" || this.#options.includeAttemptBridgeAuthority !== false ||
          this.#options.additionalReadableDirectories?.length || additionalWritableDirectories.length) {
        throw new Error("ACP_RUNTIME_ANALYSIS_BINDING_INVALID");
      }
      environment.ORCHESTRA_ACP_ANALYSIS_ONLY = "1";
    }
    if (this.#options.configuredModel !== undefined) {
      environment.ORCHESTRA_ACP_MODEL = this.#options.configuredModel;
    }
    if (this.#options.agent === "muse") {
      const configHome = this.#options.installedConfigHome ?? this.#options.parentEnvironment["ORCHESTRA_MUSE_CONFIG_HOME"];
      if (configHome === undefined || !isAbsolute(configHome)) throw new Error("ACP_RUNTIME_MUSE_CONFIG_HOME_INVALID");
      const root = join(this.#options.conversationDataRoot ?? this.#options.dataRoot, "muse");
      environment.MUSE_CLI = this.#options.externalAcpCli!.executable;
      environment.XDG_CONFIG_HOME = configHome;
      environment.XDG_DATA_HOME = join(root, "data");
      environment.XDG_STATE_HOME = join(root, "state");
      environment.XDG_CACHE_HOME = join(root, "cache");
      // FR-RUNTIME-003/008: admit this Task workspace's rules, skills and native
      // subagent definitions. Trust does not disable native sandboxing; read-only
      // hosts still prohibit native writes and every native shell invocation.
      environment.MUSE_SERVE_ARGS = analysisOnly ? "--disable-write --disable-shell --disable-request-user-input"
        : helper ? (this.#options.workspaceAccess === "readOnly" ? "--disable-write " : "") + "--disable-shell --disable-request-user-input"
        : this.#options.workspaceAccess === "readOnly"
        ? "--trust-workspace --disable-write --disable-shell"
        : "--trust-workspace";
      await preflight("ACP_RUNTIME_MUSE_STATE", () => Promise.all([
        mkdir(environment.XDG_DATA_HOME!, { recursive: true }),
        mkdir(environment.XDG_STATE_HOME!, { recursive: true }),
        mkdir(environment.XDG_CACHE_HOME!, { recursive: true }),
      ]));
    }
    if (this.#options.limits !== undefined) {
      environment.ORCHESTRA_RUNTIME_LIMITS = JSON.stringify(runtimeHostLimits(this.#options.limits));
    }
    const permissionBinding = this.#options.executionBinding;
    const permissionAgentId = this.#options.nativePermissionAgentId;
    const permissionDirectory = this.#options.workspaceAccess === "readWrite" &&
      permissionBinding !== undefined && permissionAgentId !== undefined ? this.#options.nativeToolPermissions : undefined;
    if (permissionDirectory !== undefined) environment.ORCHESTRA_ACP_COMMAND_PERMISSIONS = "1";
    environment.ORCHESTRA_ACP_ADDITIONAL_READABLE_DIRECTORIES = JSON.stringify(
      await preflight("ACP_RUNTIME_READABLE_DIRECTORIES", () => Promise.all((this.#options.additionalReadableDirectories ?? []).map(directory => realpath(directory)))));
    // Explicit service-owned skills remain available while ambient discovery is disabled.
    environment.ORCHESTRA_ACP_SKILL_PATHS = analysisOnly || helper ? "[]" : JSON.stringify([
      ...ORCHESTRA_AGENT_SKILLS.map(skill => skill.name),
      ORCHESTRA_MANAGER_DECISION_SKILL.name, "orchestra-git-workflow",
    ].map(name => join(this.#options.cwd, ".agents", "skills", name)));
    // The host permission boundary applies to every adapter, not only OpenCode.
    environment.ORCHESTRA_ACP_ADDITIONAL_WRITABLE_DIRECTORIES = JSON.stringify(additionalWritableDirectories);
    // Only the exact admitted writable directory crosses the native temp seam; ambient values confer no grant.
    const taskScratchDirectory = this.#options.parentEnvironment["ORCHESTRA_TASK_SCRATCH_DIRECTORY"];
    if (taskScratchDirectory !== undefined && this.#options.workspaceAccess === "readWrite") {
      try {
        const canonical = await realpath(taskScratchDirectory);
        if (!isAbsolute(taskScratchDirectory) || relative(taskScratchDirectory, canonical) !== "" ||
            !additionalWritableDirectories.some(directory => relative(directory, canonical) === "")) throw new Error("scope");
        environment.ORCHESTRA_TASK_SCRATCH_DIRECTORY = canonical;
      } catch {
        void this.#record({ severity: "warning", code: "TASK_SCRATCH_DIRECTORY_DEFERRED",
          reasonCode: "TASK_SCRATCH_DIRECTORY_UNAVAILABLE", outcome: "failed" }).catch(() => undefined);
      }
    }
    // ADR-346: Claude and Codex start without the project's blocked servers.
    if ((this.#options.blockedMcpServers?.length ?? 0) > 0) {
      environment.ORCHESTRA_ACP_BLOCKED_MCP_SERVERS = JSON.stringify(this.#options.blockedMcpServers);
    }
    // ADR-400: the host decides whether its runtime has a system channel and reports what it adopted.
    if (this.#options.systemInstructionsFile !== undefined) {
      environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE = this.#options.systemInstructionsFile;
    }
    if (this.#options.agent === "copilot") {
      environment.COPILOT_AUTO_UPDATE = "false";
    }
    if (this.#openCodeRoute !== undefined) {
      const route = this.#openCodeRoute;
      const prefix = `ORCHESTRA_${route.provider.toUpperCase()}`;
      environment[`${prefix}_MODEL`] = route.modelId;
      environment[`${prefix}_BASE_URL`] = route.baseUrl;
      environment[`${prefix}_CONTEXT_TOKENS`] = route.contextWindowTokens === null ? "" : String(route.contextWindowTokens);
      if (route.reasoningField !== undefined) environment[`${prefix}_REASONING_FIELD`] = route.reasoningField;
      if (route.maxOutputTokens !== undefined) environment[`${prefix}_OUTPUT_TOKENS`] = String(route.maxOutputTokens);
      if (route.routeToken !== undefined) environment[`${prefix}_ROUTE_TOKEN`] = route.routeToken;
      environment[`${prefix}_IMAGE_INPUT`] = route.imageInput === true ? "1" : "0";
      environment.ORCHESTRA_ACP_MODEL = route.modelId;
      // ADR-410: the host reads the MCP servers the person's own OpenCode configuration names; nothing else in it.
      const ownConfig = openCodeOwnConfigDirectory(this.#options.parentEnvironment);
      if (!analysisOnly && !helper && ownConfig !== undefined) environment.ORCHESTRA_OPENCODE_OWN_CONFIG_DIR = ownConfig;
      const root = join(this.#options.conversationDataRoot ?? this.#options.dataRoot, "opencode");
      environment.OPENCODE_CONFIG_DIR = join(root, "config", "opencode");
      environment.XDG_CONFIG_HOME = join(root, "config");
      environment.XDG_DATA_HOME = join(root, "data");
      environment.XDG_CACHE_HOME = join(root, "cache");
      environment.NO_COLOR = "1";
    }
    if (this.#options.reasoningEffort !== undefined) {
      environment.ORCHESTRA_ACP_REASONING_EFFORT =
        this.#options.reasoningEffort;
    }
    if (this.#options.speed !== undefined) {
      environment.ORCHESTRA_ACP_SPEED = this.#options.speed;
    }
    // Helpers never run Muse shells or acquire its managed command server.
    if (this.#options.agent === "muse" && this.#options.workspaceAccess === "readWrite" && !helper) {
      await preflight("ACP_RUNTIME_MUSE_SANDBOX", async () => {
        const probe = this.#options.prepareMuseSandbox ??
          (await import(pathToFileURL(join(this.#options.runtimeRoot, "orchestra-runtime-host", "prepare-muse-sandbox.mjs")).href)).prepareMuseSandbox;
        let observed: string;
        try { observed = await probe({ executable: this.#options.externalAcpCli!.executable,
          environment, cwd: this.#options.cwd,
          timeoutMs: this.#options.startTimeoutMs ?? (this.#options.limits === undefined
            ? DEFAULT_START_TIMEOUT_MS : limitAmount(this.#options.limits, "runtimeStartSeconds")) });
        } catch (error) {
          // ADR-441: keep Muse's exact conversation and file tools, but remove
          // its broken Windows shell. These writable hosts already own /commands;
          // the real host verifies that endpoint before admitting inference.
          if (error instanceof Error && error.message === "ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE" &&
              this.#options.nativeSupervisorExecutable !== undefined && isAbsolute(this.#options.nativeSupervisorExecutable) &&
              this.#options.processOwnershipRoot !== undefined &&
              !(environment.ORCHESTRA_AGENT_BRIDGE_ROLE === "manager" && environment.ORCHESTRA_MANAGER_SESSION_KIND === "human")) {
            environment.MUSE_SERVE_ARGS = "--trust-workspace --disable-shell";
            environment.ORCHESTRA_MUSE_COMMANDS_REQUIRED = "1";
            await this.#record({ severity: "warning", code: "ACP_RUNTIME_MUSE_MANAGED_COMMANDS", outcome: "succeeded" });
            return;
          }
          const reason = error instanceof Error && ["ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE", "ACP_RUNTIME_MUSE_SANDBOX_DISABLED", "ACP_RUNTIME_MUSE_SANDBOX_PROBE_TIMEOUT",
            "ACP_RUNTIME_MUSE_SANDBOX_PROBE_INVALID"].includes(error.message) ? error.message : "ACP_RUNTIME_MUSE_SANDBOX_PROBE_FAILED";
          throw new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, reason);
        }
        if (observed === "unknown") await this.#record({ severity: "warning", code: "ACP_RUNTIME_MUSE_SANDBOX_UNOBSERVED", outcome: "succeeded" });
      });
    }
    // Long-lived Agent sessions and consultations reuse logical attempt labels.
    // Native custody must also distinguish their project and work scope.
    const scopedCustody = binding !== undefined &&
      (binding.attemptId.startsWith("manager:") || binding.attemptId.startsWith("consultation:"));
    const ownershipRoot = this.#options.processOwnershipRoot === undefined ? undefined : scopedCustody
      ? join(this.#options.processOwnershipRoot, "scoped", createHash("sha256").update(JSON.stringify([binding!.tenantId, binding!.projectId, binding!.taskId, binding!.attemptId, binding!.workReceiptId])).digest("hex"))
      : this.#options.processOwnershipRoot;
    let supervision: StdioAcpRuntimeHostClientOptions["supervision"];
    if (this.#options.nativeSupervisorExecutable !== undefined && this.#options.processOwnershipRoot !== undefined) {
      environment.ORCHESTRA_ACP_PROCESS_SUPERVISOR = this.#options.nativeSupervisorExecutable;
      const identity = this.#options.diagnosticCoordinates?.attemptId ?? `discovery:${this.#options.dataRoot}`;
      const directory = join(ownershipRoot!, createHash("sha256").update(identity).digest("hex"));
      await preflight("ACP_RUNTIME_PROCESS_OWNERSHIP", () => mkdir(directory, { recursive: true }));
      supervision = { executable: this.#options.nativeSupervisorExecutable,
        receiptPath: join(directory, `${randomUUID()}.json`), ownerProcessId: process.pid };
    }
    const diagnostics = this.#options.diagnostics;
    const callTraces = new McpCallTraceReceiver(diagnostics === undefined ? undefined : async note => {
      const permissionCode = note.reasonCode === "ACP_PERMISSION_PROMPT_LISTED" ? "ACP_TOOL_PERMISSION_LISTED" :
        { started: "ACP_TOOL_PERMISSION_WAITING", completed: "ACP_TOOL_PERMISSION_ALLOWED", stopped: "ACP_TOOL_PERMISSION_STOPPED" }[note.stage];
      await diagnostics.record({
        ...this.#options.diagnosticCoordinates,
        severity: note.outcome === "started" || note.outcome === "succeeded" ? "info" : "warning",
        code: note.boundary === "nativePermission" ? permissionCode
          : { started: "ACP_MCP_CALL_STARTED", completed: "ACP_MCP_CALL_COMPLETED", stopped: "ACP_MCP_CALL_STOPPED" }[note.stage],
        subsystem: "runtime", stage: note.boundary === "nativePermission" ? "nativePermission" : `mcpCall:${note.boundary}:${note.stage}`,
        requestId: note.callId, operationId: `${note.boundary === "nativePermission" ? "permission" : "mcp-call"}:${note.callId}`, reasonCode: note.reasonCode,
        outcome: note.outcome, durationMs: note.durationMs,
        counters: { deadlineMs: note.deadlineMs, deliveryNotDispatched: note.delivery === "notDispatched" ? 1 : 0,
          deliveryUnknown: note.delivery === "unknown" ? 1 : 0, deliveryObserved: note.delivery === "observed" ? 1 : 0 },
      });
    });
    const clientOptions: StdioAcpRuntimeHostClientOptions = {
      executable: this.#options.nodeExecutable,
      runtimeEntry,
      agent: this.#options.agent,
      stateDir: join(this.#options.conversationDataRoot ?? this.#options.dataRoot, "sessions"),
      cwd: this.#options.cwd,
      environment,
      ...(callTraces.enabled ? { onDiagnostic: (note) => callTraces.observe(note) } : {}),
      workspaceAccess: this.#options.workspaceAccess,
      ...(supervision === undefined ? {} : { supervision }),
      ...(this.#options.turnTimeoutMs === undefined
        ? {}
        : { turnTimeoutMs: this.#options.turnTimeoutMs }),
    };
    let client: AcpRuntimeHostClientPort | undefined;
    let systemInstructionsDigest: string | undefined;
    try {
      client = this.#options.createClient !== undefined
        ? this.#options.createClient(clientOptions)
        : this.#options.executionBinding !== undefined && supervision !== undefined
          ? await ReconnectableAcpRuntimeHostClient.connect({ ...clientOptions,
              binding: this.#options.executionBinding,
              onPermissionPending: () => {
                if (permissionBinding && client) permissionDirectory?.permissionPending(permissionBinding, client);
              },
              onTurnTiming: async timing => {
                if (!diagnostics) return;
                for (const event of turnTimingDiagnostics(timing)) {
                  try { await diagnostics.record({ ...this.#options.diagnosticCoordinates, ...event }); }
                  catch { /* One dropped diagnostic must not hide sibling observations or delay delivery. */ }
                }
              },
              ...(this.#options.terminalSubmissions === undefined ? {} : { terminalSubmissions: this.#options.terminalSubmissions }),
              ...(this.#options.workspaceRelocation === undefined ? {} : {
                previousCwd: relocatedAcpWorkspace(this.#options.cwd, this.#options.workspaceRelocation),
              }),
              ...(this.#options.runtimeReleaseDigest === undefined
                ? {}
                : { runtimeReleaseDigest: this.#options.runtimeReleaseDigest }),
              quiesceBeforeRestart: async attemptId => {
                let root = ownershipRoot!;
                // A retained pre-fix host has only legacy custody. Reconcile it
                // with the existing native proof; never waive another live owner.
                if (scopedCustody && (await readdir(join(root, createHash("sha256").update(attemptId).digest("hex")))).length === 0) {
                  root = this.#options.processOwnershipRoot!;
                }
                await new NativeAgentProcessOwnership({
                  executable: this.#options.nativeSupervisorExecutable!, ownershipRoot: root,
                }).quiesce(attemptId);
              },
              // ADR-388: a replaced host's tool calls without an observed result are a content-free warning, not a refusal.
              onRecoveryWarning: (code, counters) => this.#options.diagnostics?.record({ severity: "warning", code, counters,
                subsystem: "runtime", stage: "recoveryInventory", ...this.#options.diagnosticCoordinates }).then(() => undefined, () => undefined),
              serviceDirectory: join(this.#options.dataRoot, "runtime-service") })
          : new StdioAcpRuntimeHostClient(clientOptions);
      const health = await withTimeout(
        client.request<unknown>("health", {}),
        this.#options.startTimeoutMs ?? (this.#options.limits === undefined ? DEFAULT_START_TIMEOUT_MS
          : limitAmount(this.#options.limits, "runtimeStartSeconds")),
      );
      if (!isRecord(health) || health.ready !== true) {
        throw new Error("ACP_RUNTIME_HOST_NOT_READY");
      }
      if (typeof health.systemInstructions === "string" && /^[a-f0-9]{64}$/u.test(health.systemInstructions)) {
        systemInstructionsDigest = health.systemInstructions;
      }
      await this.#record({
        severity: "info",
        code: "ACP_RUNTIME_HOST_READY",
        outcome: "succeeded",
      });
    } catch (error) {
      await client?.close().catch(() => undefined);
      await this.#record({
        severity: "error",
        code: "ACP_RUNTIME_HOST_START_FAILED",
        reasonCode: error instanceof AcpRuntimeHostClientError ? error.reasonCode
          : error instanceof Error && /^ACP_[A-Z0-9_]{3,59}$/u.test(error.message)
            ? error.message : "ACP_RUNTIME_PROTOCOL_NOT_READY",
        retryable: error instanceof AcpRuntimeHostClientError ? error.retryable : true,
        outcome: "failed",
      });
      throw error;
    }
    if (client === undefined) throw new Error("ACP_RUNTIME_HOST_START_FAILED");
    const untrackPermissions = permissionDirectory?.track({ binding: permissionBinding!, agentId: permissionAgentId!, client,
      ...(helper ? { helperOwner: helper } : {}) });
    return {
      client,
      ...(systemInstructionsDigest === undefined ? {} : { systemInstructionsDigest }),

      /** Delegate lease shutdown to the selected host client, preserving its process-ownership cleanup. */
      async close() {
        untrackPermissions?.();
        await client.close();
      },
    };
  }

  /** Record content-free startup facts without allowing diagnostic failure to replace the runtime outcome. */
  async #record(event: {
    readonly severity: "info" | "warning" | "error";
    readonly code: string;
    readonly reasonCode?: string;
    readonly retryable?: boolean;
    readonly outcome: "succeeded" | "failed";
  }): Promise<void> {
    await this.#options.diagnostics
      ?.record({
        ...event,
        subsystem: "runtime",
        stage: "managedAcpRuntimeHost:start",
        ...this.#options.diagnosticCoordinates,
      })
      .catch(() => undefined);
  }
}

/** Copy only required host variables and explicitly admitted bridge/adapter coordinates; do not inherit arbitrary parent credentials. */
export function managedAcpRuntimeEnvironment(
  parent: Readonly<Record<string, string | undefined>>,
  includeAttemptBridgeAuthority = false,
  installed: Pick<ManagedAcpRuntimeHostOptions, "claudeCodeExecutable" | "codexExecutable" | "installedVersion" | "installedFingerprint" | "installedConfigHome" | "githubCopilotCli" | "externalAcpCli" | "claudeBilling" | "claudeApiConfigDirectory"> = {},
): Record<string, string> {
  const { claudeCodeExecutable, codexExecutable, installedVersion, installedFingerprint, installedConfigHome, githubCopilotCli, externalAcpCli,
    claudeBilling, claudeApiConfigDirectory: apiConfigDirectory } = installed;
  const parentEntries = new Map(
    Object.entries(parent).map(([name, value]) => [name.toUpperCase(), value]),
  );
  const environment = Object.fromEntries(
    MINIMAL_ENVIRONMENT_KEYS.flatMap((name) => {
      const value = parentEntries.get(name);
      return value === undefined ? [] : [[name, value]];
    }),
  );
  if (includeAttemptBridgeAuthority) {
    for (const name of [
      "ORCHESTRA_AGENT_BRIDGE_URL",
      "ORCHESTRA_AGENT_BRIDGE_TOKEN",
    ] as const) {
      const value = parentEntries.get(name);
      if (value === undefined) {
        throw new Error("ACP_RUNTIME_ATTEMPT_BRIDGE_AUTHORITY_MISSING");
      }
      environment[name] = value;
    }
    if (parentEntries.get("ORCHESTRA_AGENT_BRIDGE_ROLE") === "manager") {
      environment["ORCHESTRA_AGENT_BRIDGE_ROLE"] = "manager";
      if (parentEntries.get("ORCHESTRA_MANAGER_COMMANDS") === "1") environment["ORCHESTRA_MANAGER_COMMANDS"] = "1";
      if (parentEntries.get("ORCHESTRA_MANAGER_SESSION_KIND") === "human") environment["ORCHESTRA_MANAGER_SESSION_KIND"] = "human";
    }
    if (parentEntries.get("ORCHESTRA_AGENT_BRIDGE_ROLE") === "reader") environment["ORCHESTRA_AGENT_BRIDGE_ROLE"] = "reader";
    if (parentEntries.get("ORCHESTRA_AGENT_BRIDGE_ROLE") !== "reader" && parentEntries.get("ORCHESTRA_AGENT_BRIDGE_GIT_UPSTREAM_REFRESH") === "1") {
      environment["ORCHESTRA_AGENT_BRIDGE_GIT_UPSTREAM_REFRESH"] = "1";
    }
    // ADR-394: the optional tool groups a Task's subagent sees, as the executor named them; the Agent and readers have none.
    const taskTools = parentEntries.get("ORCHESTRA_AGENT_TASK_TOOLS");
    if (!["reader", "manager"].includes(parentEntries.get("ORCHESTRA_AGENT_BRIDGE_ROLE") ?? "") && taskTools !== undefined
      && /^(?:none|[a-z]+(?:,[a-z]+)*)$/u.test(taskTools)) environment["ORCHESTRA_AGENT_TASK_TOOLS"] = taskTools;
  }
  if (claudeCodeExecutable !== undefined) {
    environment.CLAUDE_CODE_EXECUTABLE = claudeCodeExecutable;
  }
  if (claudeBilling !== undefined) {
    Object.assign(environment, claudeBillingEnvironment(claudeCodeExecutable === undefined ? undefined : "claude", claudeBilling, apiConfigDirectory));
  }
  // ADR-416: only the Codex app-server stand-in reads this; it runs the installed Codex.
  if (codexExecutable !== undefined) {
    environment.ORCHESTRA_CODEX_EXECUTABLE = codexExecutable;
    if (installedVersion !== undefined) environment.ORCHESTRA_CODEX_EXECUTABLE_VERSION = installedVersion;
  }
  if (githubCopilotCli !== undefined) {
    environment.GITHUB_COPILOT_CLI_EXECUTABLE = githubCopilotCli.executable;
    environment.GITHUB_COPILOT_CLI_VERSION = githubCopilotCli.version;
  }
  const routes = [
    ...(codexExecutable === undefined ? [] : [{ agent: "codex", executable: codexExecutable, version: installedVersion, arguments: [] }]),
    ...(claudeCodeExecutable === undefined ? [] : [{ agent: "claude", executable: claudeCodeExecutable, version: installedVersion, arguments: [] }]),
    ...(githubCopilotCli === undefined ? [] : [{ agent: "copilot", executable: githubCopilotCli.executable,
      version: installedVersion ?? githubCopilotCli.version, arguments: [] }]),
    ...(externalAcpCli === undefined ? [] : [{ agent: "muse", executable: externalAcpCli.executable,
      version: installedVersion ?? externalAcpCli.version, arguments: externalAcpCli.arguments }]),
  ];
  if (routes.length > 1) throw new Error("ACP_INSTALLED_RUNTIME_IDENTITY_INVALID");
  if (routes.length === 1) {
    environment.ORCHESTRA_INSTALLED_CLI_IDENTITY = JSON.stringify({ ...routes[0],
      ...(installedFingerprint === undefined ? {} : { fingerprint: installedFingerprint }),
      ...(installedConfigHome === undefined ? {} : { configHome: installedConfigHome }) });
  }
  return environment;
}

/** ADR-496: the folder Claude Code keeps its separate Anthropic API sign-in in, under Orchestra's data folder. */
export function claudeApiConfigDirectory(dataRoot: string): string {
  return join(dataRoot, "claude-accounts", "anthropic-api");
}

/**
 * ADR-496: the variables that send a Claude Code profile's work to the account it bills. The usual sign-in adds none;
 * the Anthropic API account is Claude Code's own Console sign-in in a folder of its own; Bedrock and Vertex use the
 * person's own cloud credentials, which Claude Code reads from their home folder. No key or token passes here.
 */
export function claudeBillingEnvironment(
  agent: AcpRuntimeHostAgent | undefined,
  billing: ProjectAgentBilling,
  apiConfigDirectory: string | undefined,
): Record<string, string> {
  if (agent !== "claude" || !isValidProjectAgentBilling(billing)) throw new Error("ACP_RUNTIME_BILLING_INVALID");
  switch (billing.kind) {
    case "subscription":
      return {};
    case "anthropicApi":
      if (apiConfigDirectory === undefined || !isAbsolute(apiConfigDirectory)) throw new Error("ACP_RUNTIME_BILLING_INVALID");
      return { CLAUDE_CONFIG_DIR: apiConfigDirectory };
    case "bedrock":
      return { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: billing.region,
        ...(billing.awsProfile === undefined ? {} : { AWS_PROFILE: billing.awsProfile }) };
    case "vertex":
      return { CLAUDE_CODE_USE_VERTEX: "1", CLOUD_ML_REGION: billing.region, ANTHROPIC_VERTEX_PROJECT_ID: billing.projectId };
  }
}

/**
 * ADR-410: the folder OpenCode reads the person's own configuration from, as it finds it: their XDG configuration
 * folder, or `.config` in their home folder, under `opencode`. Undefined when neither is known.
 */
export function openCodeOwnConfigDirectory(parent: Readonly<Record<string, string | undefined>>): string | undefined {
  const value = (name: string) => Object.entries(parent).find(([key]) => key.toUpperCase() === name)?.[1];
  const xdg = value("XDG_CONFIG_HOME");
  const home = value("USERPROFILE") ?? value("HOME");
  const base = xdg !== undefined && isAbsolute(xdg) ? xdg : home !== undefined && isAbsolute(home) ? join(home, ".config") : undefined;
  return base === undefined ? undefined : join(base, "opencode");
}

/** Bound the startup wait and clear its timer; the caller closes the client when readiness fails. */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("ACP_RUNTIME_HOST_START_TIMEOUT")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Recognize the health response object before checking its ready flag. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolve the packaged OpenCode binary for the current architecture and libc variant, rejecting unsupported platforms. */
export function managedOpenCodeAdapterEntry(runtimeRoot: string): string {

  const packageName = (() => {
    if (process.platform === "win32" && process.arch === "x64") {
      return "@opencode/cli-windows-x64-baseline";
    }
    if (process.platform === "win32" && process.arch === "arm64") {
      return "@opencode/cli-windows-arm64";
    }
    if (process.platform === "darwin" && process.arch === "x64") {
      return "@opencode/cli-darwin-x64-baseline";
    }
    if (process.platform === "darwin" && process.arch === "arm64") {
      return "@opencode/cli-darwin-arm64";
    }
    if (process.platform === "linux" && process.arch === "x64") {
      const musl = runningOnMusl();
      return musl
        ? "@opencode/cli-linux-x64-baseline-musl"
        : "@opencode/cli-linux-x64-baseline";
    }
    if (process.platform === "linux" && process.arch === "arm64") {
      const musl = runningOnMusl();
      return musl ? "@opencode/cli-linux-arm64-musl" : "@opencode/cli-linux-arm64";
    }
    throw new Error("OpenCode ACP platform is unsupported");
  })();
  return join(
    runtimeRoot,
    "node_modules",
    packageName,
    "bin",
    process.platform === "win32" ? "opencode.exe" : "opencode",
  );
}

/** Map only workspaces strictly inside the native-owned destination back to their former coordinate. */
export function relocatedAcpWorkspace(cwd: string, relocation: { readonly from: string; readonly to: string }): string | undefined {
  if (!isAbsolute(cwd) || !isAbsolute(relocation.from) || !isAbsolute(relocation.to) || relocation.from === relocation.to) return undefined;
  const suffix = relative(relocation.to, cwd);
  if (!suffix || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) return undefined;
  return join(relocation.from, suffix);
}

/** Select the musl package when the Node report does not advertise a glibc runtime. */
function runningOnMusl(): boolean {
  const report = process.report?.getReport() as
    | { readonly header?: { readonly glibcVersionRuntime?: string } }
    | undefined;
  return report?.header?.glibcVersionRuntime === undefined;
}
