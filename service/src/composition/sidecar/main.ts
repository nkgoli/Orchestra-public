/** Packaged sidecar entry point: dispatch adapter/lifecycle modes and compose core HTTP services with deferred ACP, MCP and Preview capabilities. */
import { BundledMcpInventoryStore, ManagedMcpSupervisor, readLimitsFileSync } from "../../infrastructure/index.js";
import { DesignViewServer, PackagedChromiumDesignRenderer } from "../../infrastructure/index.js";
import { adjustableLimits, isLaunchableRuntimeKind, limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";
import { PlanUsageObservations } from "../../application/index.js";

import process from "node:process";
import { runMcpCredentialAdapter, runMcpOAuthAdapter, NativeMcpOAuth, NativeMcpCredentialAdapter, HttpMcpClient, McpSkills } from "../../infrastructure/index.js";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { getHeapStatistics } from "node:v8";

import {
  CodingAgentRuntimeCatalog,
  LocalOwnMcpServers,
  type CodingAgentProfile,
  OllamaLocalModelCatalog,
  FileOperationalDiagnostics,
  PrivateNodePreviewRuntime,
  ProjectTeamCodingAgentExecutor,
  LocalProjectGitWorkspace,
  observeNativeTaskCheckoutIdle,
  LocalProjectCheckRunner,
  type CheckCommandLauncher,
  validateDataRootRelocation,
  NativeAgentProcessOwnership,
  NativeToolPermissionDirectory,
  retireStaleAcpRuntimeHosts,
  ProviderAuthDriverRegistry,
  ManagedAcpAgentSignIn,
  ManagedProviderChecks,
  RunnerdClient,
  RunnerdNodePreviewLauncher,
  createDevelopmentSidecarLifecycleHelper,
  nativeProviderAdapterLauncherFromEnvironment,
  rebindNativeBrokerEnvironment,
  nativeProjectGitHubFromEnvironment,
  nativeProjectGitHubPublicationFromEnvironment,
  nativeRemoteChatKeysFromEnvironment,
  runNvidiaKimiProviderAdapter,
  runOpenRouterProviderAdapter,
  OpenRouterUsageClient,
  OpenRouterImageClient,
  runCustomModelAdapter, CustomModelDiscovery,
  providerVerificationExitCode,
  providerVerificationFailure,
} from "../../infrastructure/index.js";
import { startSidecar } from "./runtime.js";
import { WorkPressure, hostResourceSource } from "./work-pressure.js";
import { recordSidecarProcessFailures } from "./process-failures.js";
import { observeSidecarProcessHealth, type SidecarProcessHealthObserver, type SidecarProcessStopCause } from "./process-health.js";
import {
  createDeferredInstalledAcpAgentRuntime,
  createManagedInstalledAcpAgentRuntime,
} from "./installed-acp-agent-runtime.js";
import { InstalledRemoteExecutionCoordinator } from "./installed-remote-execution.js";
import type { AgentPublicActivityObserverPort, ProjectOutputReadPurpose } from "../../ports/index.js";
import { parseSupervisedRecoveryPort } from "../../transport/index.js";
import { createRemoteChatAccessBridge, createRemoteChatBridge, readRemoteChatLaunchPacket, remoteChatPairingForUi } from "../remote-chat/bridge-launch.js";

const argv = process.argv.slice(2);
const providerAdapterMode = argv[0] === "provider-adapter";
const dataRoot = providerAdapterMode
  ? process.cwd()
  : process.env["ORCHESTRA_DATA_ROOT"] ??
  // ADR-329: the shell always passes ORCHESTRA_DATA_ROOT; a standalone run uses the same folder.
  (process.platform === "win32" && process.env["USERPROFILE"] !== undefined
    ? `${process.env["USERPROFILE"]}\\.orchestra`
    : undefined);

if (dataRoot === undefined) {
  throw new Error("SIDECAR_DATA_ROOT_UNAVAILABLE");
}
const resolvedDataRoot = dataRoot;
// Only the native lifecycle supplies this former coordinate; each custody reader
// still verifies its exact stored identity and expected current location.
const dataRootRelocation = process.env["ORCHESTRA_DATA_ROOT_RELOCATION_FROM"] === undefined
  ? undefined : validateDataRootRelocation({ from: process.env["ORCHESTRA_DATA_ROOT_RELOCATION_FROM"]!, to: resolvedDataRoot });
// ADR-327: limits.json is read once, before anything starts, so the diagnostic log and the capabilities composed here use
// it. Settings values join once the service has started; until then limits.json and the defaults apply.
const limitsFile = providerAdapterMode ? undefined : readLimitsFileSync(resolvedDataRoot);
const fileLimits = adjustableLimits(() => limitsFile?.values ?? {});
let serviceLimits: AdjustableLimitsPort | undefined;
const limits: AdjustableLimitsPort = { value: key => (serviceLimits ?? fileLimits).value(key) };
const supervisedRecoveryPort = providerAdapterMode
  ? undefined
  : parseSupervisedRecoveryPort(
      process.env["ORCHESTRA_SUPERVISED_RECOVERY_PORT"],
    );

const diagnostics = new FileOperationalDiagnostics({
  dataRoot,
  component: "sidecar",
  ...(limitsFile === undefined ? {} : { retention: {
    maxClosedGenerations: fileLimits.value("logGenerations"),
    maxRecordAgeMs: limitAmount(fileLimits, "logRetentionDays"),
    writerQuotaBytes: limitAmount(fileLimits, "logMegabytes"),
  } }),
});
const codingAgentRuntimes = new CodingAgentRuntimeCatalog();
let processHealth: SidecarProcessHealthObserver | undefined;
if (!providerAdapterMode && argv[0] !== "lifecycle") {
  const health = { memoryUsage: () => process.memoryUsage(), heapSizeLimit: () => getHeapStatistics().heap_size_limit, uptime: () => process.uptime() };
  processHealth = observeSidecarProcessHealth({ source: health, processId: process.pid, diagnostics,
    schedule: (run, intervalMs) => setInterval(run, intervalMs),
    unschedule: handle => clearInterval(handle as ReturnType<typeof setInterval>),
  });
  // Exit observers are synchronous cleanup only; an OS kill cannot promise a final diagnostic append.
  process.once("exit", () => processHealth?.dispose());
  // One second is the fatal-record retention window, not an execution timeout.
  // Exit still happens if the writer is broken; no exception text is retained.
  recordSidecarProcessFailures({ source: process, diagnostics, health,
    schedule: run => setTimeout(run, 1_000),
    unschedule: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
}
// One executable serves credential adapters, lifecycle commands and the ordinary sidecar.
const operation =
  providerAdapterMode
    ? (argv.includes("--provider=mcp") ? argv.includes("--oauth") ? runMcpOAuthAdapter : runMcpCredentialAdapter : argv.includes("--provider=custom") ? runCustomModelAdapter : argv.includes("--provider=openrouter") ? runOpenRouterProviderAdapter : runNvidiaKimiProviderAdapter)(
        argv[1] === "verify" ? "verify" : "serve",
        (() => {
          const parentPid = providerAdapterParentPid(argv.slice(2).filter((arg) => arg !== "--oauth" && !["--provider=", "--model=", "--base-url=", "--upstream-model=", "--oauth-lock=", "--oauth-lock-sha256=", "--oauth-login-ms=", "--oauth-request-ms=", "--oauth-tool-ms="].some(prefix => arg.startsWith(prefix))));
          const modelId = argv.find((arg) => arg.startsWith("--model="))?.slice(8);
          return { ...(parentPid === undefined ? {} : { parentPid }), ...(modelId === undefined ? {} : { modelId }),
            ...(argv.includes("--oauth") ? { oauthLoginMs: Number(argv.find(arg => arg.startsWith("--oauth-login-ms="))?.split("=")[1]), oauthRequestMs: Number(argv.find(arg => arg.startsWith("--oauth-request-ms="))?.split("=")[1]), oauthToolMs: Number(argv.find(arg => arg.startsWith("--oauth-tool-ms="))?.split("=")[1]), oauthLock: argv.find(arg => arg.startsWith("--oauth-lock="))?.slice(13), oauthLockSha256: argv.find(arg => arg.startsWith("--oauth-lock-sha256="))?.slice(20) } : {}),
            ...(argv.includes("--usage") ? { purpose: "usage" as const } : argv.includes("--image") ? { purpose: "image" as const } : {}),
            ...(argv.some(arg => arg.startsWith("--base-url=")) ? { baseUrl: argv.find(arg => arg.startsWith("--base-url="))!.slice(11) } : {}),
            ...(argv.some(arg => arg.startsWith("--upstream-model=")) ? { upstreamModelId: argv.find(arg => arg.startsWith("--upstream-model="))!.slice(17) } : {}) };
        })(),
      )
    : argv[0] === "lifecycle"
    ? createDevelopmentSidecarLifecycleHelper({
        dataRoot: resolvedDataRoot,
      }).run(argv)
    : startReadySidecar();

/** Publish the authenticated core first; separately supervised capabilities settle later. */
async function startReadySidecar() {
  const nativeToolPermissions = new NativeToolPermissionDirectory();
  // ADR-496: the plan usage windows agents' own accounts report, kept in memory for their Settings cards.
  const planUsage = new PlanUsageObservations({ now: () => new Date().toISOString() });
  let customModelBinding: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["customModelBinding"];
  let publicActivity: AgentPublicActivityObserverPort | undefined;
  let captureUsage: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["onUsage"];
  let assertProjectBudget: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["assertProjectBudget"];
  let providerRequestLimit: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["providerRequestLimit"];
  let providerRequestLimitScope: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["providerRequestLimitScope"];
  let isMediaProject: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["isMediaProject"];
  let terminalSubmissions: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["terminalSubmissions"];
  let providerCredentialBinding:
    | NonNullable<
        Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["providerCredentialBinding"]
      >
    | undefined;
  const releaseDirectory = dirname(process.execPath);
  const providerAdapterLauncher = nativeProviderAdapterLauncherFromEnvironment(
    process.env,
    process.execPath,
    diagnostics,
  );
  const mcpOAuth = providerAdapterLauncher === undefined ? undefined : new NativeMcpOAuth({ launcher: providerAdapterLauncher, diagnostics, limits,
    lock: () => ({ executable: releaseOwnedBinary("ORCHESTRA_RUNNER_BINARY", join(releaseDirectory, "orchestra-runner.exe")), sha256: releaseOwnedDigest("ORCHESTRA_RUNNER_SHA256") }) });
  const mcpConnections = new HttpMcpClient({ diagnostics, limits, skills: new McpSkills({ cacheRoot: join(resolvedDataRoot, "mcp-skills"), limits, diagnostics }), ...(mcpOAuth ? { oauth: mcpOAuth } : {}), ...(providerAdapterLauncher === undefined ? {} : { credentials: new NativeMcpCredentialAdapter(providerAdapterLauncher) }) });
  const acpNodeExecutable = releaseOwnedBinary(
    "ORCHESTRA_ACP_NODE_BINARY",
    join(releaseDirectory, "orchestra-agent-node.exe"),
  );
  const acpRuntimeRoot = releaseOwnedDirectory(
    "ORCHESTRA_ACP_RUNTIME_ROOT",
    join(releaseDirectory, "agent-runtime"),
  );
  const acpRuntimeReleaseDigest = releaseOwnedDigest(
    "ORCHESTRA_ACP_RUNTIME_SHA256",
  );
  const remoteExecution = await InstalledRemoteExecutionCoordinator.open(
    resolvedDataRoot,
  );
  let retirementPromise: Promise<void> = Promise.resolve();
  let delayedRetirement: Promise<void> = Promise.resolve();
  let remoteReady: Promise<void> = Promise.resolve();
  let remoteChatBridge: ReturnType<typeof createRemoteChatBridge> | undefined;
  let remoteChatReady: Promise<void> = Promise.resolve();
  const retirementDelay = new AbortController();
  // Successful package verification is shared; a failed attempt releases the cache for a later retry.
  let packageVerification: Promise<void> | undefined;
  const verifyPackage = async (): Promise<void> => {
    await retirementPromise;
    packageVerification ??= verifyPackagedAcpRuntime(acpNodeExecutable, acpRuntimeRoot, acpRuntimeReleaseDigest)
      .catch(error => { packageVerification = undefined; throw error; });
    return packageVerification;
  };
  // ADR-366: the design render page and its worker ship in the browser runtime pack; both wait for the pack to be verified.
  const designViews = new DesignViewServer({ pageRoot: join(acpRuntimeRoot, "browser-runtime", "design-render"), clock: { now: () => Date.now() },
    ready: verifyPackage });
  const workPressure = new WorkPressure(hostResourceSource(resolvedDataRoot,
    process.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"]), limits, diagnostics);
  const designRenderer = new PackagedChromiumDesignRenderer({ nodeExecutable: acpNodeExecutable,
    softwareRendering: () => workPressure.softwareRendering,
    allowPairedScreens: () => !workPressure.throttled,
    allowPairedTrials: () => workPressure.canPairBrowserTrials,
    workerPath: join(acpRuntimeRoot, "browser-runtime", "launchers", "design-render.mjs"), stateRoot: join(resolvedDataRoot, "design-render"),
    grants: designViews, ready: verifyPackage });
  const ollamaStartupProbe = new OllamaLocalModelCatalog({ dataRoot: resolvedDataRoot, nodeExecutable: acpNodeExecutable });
  const deferredRuntime = createDeferredInstalledAcpAgentRuntime([
    ...codingAgentRuntimes.snapshot().map((observation) => ({
      ...observation,
      executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime" as const,
    })),
    {
      runtimeKind: "ollama-local",
      displayName: "Ollama",
      state: "unavailable",
      reason: "backendUnavailable",
      executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime",
    },
    { runtimeKind: "custom-api", displayName: "OpenAI-compatible", state: "unavailable", reason: "backendUnavailable",
      executionBackendId: "acp-runtime", connectionMode: "managedRuntime" },
    {
      runtimeKind: "nvidia-kimi-api",
      displayName: "NVIDIA Kimi K3 API",
      state: "unavailable",
      reason: "backendUnavailable",
      executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime",
      version: "nvidia-openai-compatible-v1",
      configuredModel: "moonshotai/kimi-k3",
    },
    {
      runtimeKind: "openrouter-api", displayName: "OpenRouter", state: "unavailable",
      reason: "backendUnavailable", executionBackendId: "acp-runtime", connectionMode: "managedRuntime",
    },
  ], {
    startupTimeoutMs: () => limitAmount(limits, "runtimeStartSeconds") + 30_000,
    installedUpdates: {
      diagnostics,
      observe: async (kind, current) => {
        if (!isLaunchableRuntimeKind(kind)) return undefined;
        await codingAgentRuntimes.refreshKind(kind, current); return codingAgentRuntimes.profile(kind);
      },
    },
    ollamaStartupWait: {
      now: () => Date.now(),
      durationMs: () => limitAmount(limits, "ollamaStartupWaitSeconds"),
      intervalMs: () => limitAmount(limits, "ollamaStartupPollSeconds"),
      probe: signal => ollamaStartupProbe.probeServer(signal),
      schedule: (run, milliseconds) => { const timer = setTimeout(run, milliseconds); timer.unref(); return () => clearTimeout(timer); },
    },
    selectedRuntime: (kind, observedProfile) => discoverInstalledAgentRuntime({
      kind, remoteExecution, acpNodeExecutable, acpRuntimeRoot, acpRuntimeReleaseDigest, verifyPackage,
      nativeToolPermissions,
      ...(observedProfile === undefined ? {} : { observedProfile }),
      publicActivity: () => publicActivity,
      providerCredentialBinding: () => providerCredentialBinding,
      customModelBinding: (profileId, modelId) => customModelBinding?.(profileId, modelId) ?? Promise.resolve(undefined),
      providerAdapterLauncher, providerAdapterExecutable: process.execPath,
      captureUsage: observation => captureUsage?.(observation),
      capturePlanUsage: (runtimeKind, report) => planUsage.record(runtimeKind, report),
      assertProjectBudget: async binding => {
        if (!assertProjectBudget) throw new Error("PROJECT_BUDGET_UNAVAILABLE");
        return assertProjectBudget(binding);
      },
      providerRequestLimit: async () => {
        if (providerRequestLimit === undefined) throw new Error("PROVIDER_REQUEST_SETTINGS_UNAVAILABLE");
        return providerRequestLimit();
      },
      providerRequestLimitScope: async () => {
        if (providerRequestLimitScope === undefined) throw new Error("PROVIDER_REQUEST_SETTINGS_UNAVAILABLE");
        return providerRequestLimitScope();
      },
      isMediaProject: async projectId => isMediaProject?.(projectId) ?? false,
      limits,
      terminalSubmissions: binding => terminalSubmissions?.(binding) ?? Promise.resolve([]),
    }),
  });
  const acpAgentRuntime = deferredRuntime.runtime;
  for (const route of remoteExecution.initialRemoteRoutes()) acpAgentRuntime.addRemoteRoute(route);
  const codingAgentReadiness = acpAgentRuntime.readiness;
  const persistentCodingAgentSessions = acpAgentRuntime.sessions!;
  const previewReady = createPackagedPreviewRuntime().catch(async () => {
    await diagnostics.record({
      severity: "warning",
      code: "DELIVERY_PREVIEW_RUNTIME_UNAVAILABLE",
      subsystem: "runtime",
      stage: "preview-admission",
      processId: process.pid,
      retryable: true,
    }).catch(() => undefined);
    return undefined;
  });
  const nodePreviewRuntime = {

    /** Await the separately prepared Preview capability only when a Preview launch is requested. */
    async start(input: Parameters<PrivateNodePreviewRuntime["start"]>[0]) {
      const preview = await previewReady;
      if (preview === undefined) {
        throw new Error("DELIVERY_PREVIEW_RUNTIME_UNAVAILABLE");
      }
      return preview.runtime.start(input);
    },
  };
  /** Read retained host custody without opening project source or starting a model. */
  const retireHosts = async (stage: string): Promise<void> => {
    const shutdown = stage === "shutdown-retirement";
    try {
      const summary = await retireStaleAcpRuntimeHosts({
        attemptsRoot: join(resolvedDataRoot, "acp-runtime", "attempts"),
        runtimeReleaseDigest: acpRuntimeReleaseDigest,
        ...(shutdown ? { shutdownBudgetMs: limits.value("runtimeStopSeconds") * 1000 } : {}),
      });
      await diagnostics.record({ severity: summary.truncated || summary.unavailable ? "warning" : "info",
        code: shutdown ? "ACP_RUNTIME_SHUTDOWN_RETIREMENT_COMPLETED" : "ACP_RUNTIME_STARTUP_RETIREMENT_COMPLETED",
        subsystem: "runtime", stage, processId: process.pid,
        counters: { inspected: summary.inspected, retired: summary.retired,
          active: summary.active, unavailable: summary.unavailable,
          truncated: Number(summary.truncated) } });
    } catch {
      await diagnostics.record({ severity: "warning", code: shutdown ? "ACP_RUNTIME_SHUTDOWN_RETIREMENT_FAILED" : "ACP_RUNTIME_STARTUP_RETIREMENT_FAILED",
        subsystem: "runtime", stage, processId: process.pid,
        retryable: true }).catch(() => undefined);
    }
  };
  /** Start the first pass before background project recovery can prepare an ACP session. */
  const beginRetirement = (): void => {
    retirementPromise = retireHosts("startup-retirement");
    // A just-stopped predecessor may retain its heartbeat for 15 seconds. Retry
    // after that lease expires; the host's atomic idle check protects any turn
    // that has since reconnected, so this pass does not hold ACP readiness.
    delayedRetirement = retirementPromise.then(async () => {
      try { await delay(17_000, undefined, { signal: retirementDelay.signal }); }
      catch { return; }
      await retireHosts("startup-retirement-after-lease");
    });
  };
  const projectGit = new LocalProjectGitWorkspace({
    stateRoot: join(resolvedDataRoot, "project-git"),
    workspaceRoot: join(resolvedDataRoot, "project-workspaces"),
    ...(dataRootRelocation === undefined ? {} : { dataRootRelocation }),
    now: () => new Date().toISOString(), createId: randomUUID, parentEnvironment: process.env, limits,
    checkoutIdle: async (input, signal) => {
      const executable = process.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"];
      if (executable === undefined) throw new Error("TASK_CHECKOUT_ARCHIVE_UNAVAILABLE");
      return observeNativeTaskCheckoutIdle({ executable, cwd: resolvedDataRoot, unknownIsError: true,
        timeoutMs: limits.value("taskCheckoutProbeSeconds") * 1000,
        stopTimeoutMs: limits.value("runtimeStopSeconds") * 1000, input,
        ...(signal === undefined ? {} : { signal }) });
    },
  });
  // ADR-344: the human's checks run through the release-owned native command owner the agents' commands use,
  // loaded once the runtime package is verified.
  let checkLauncher: Promise<CheckCommandLauncher> | undefined;
  const projectChecks = new LocalProjectCheckRunner({
    folders: projectGit, parentEnvironment: process.env, receiptRoot: join(resolvedDataRoot, "project-checks", "receipts"),
    launcher: () => checkLauncher ??= (async () => {
      await verifyPackage();
      const owner = await import(pathToFileURL(join(acpRuntimeRoot, "orchestra-runtime-host", "managed-command-process.mjs")).href) as {
        readonly startManagedCommand: (input: Parameters<CheckCommandLauncher>[0] & { readonly supervisorExecutable?: string }) => ReturnType<CheckCommandLauncher>;
      };
      const supervisorExecutable = process.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"];
      const launch: CheckCommandLauncher = (input) => owner.startManagedCommand({ ...input,
        ...(supervisorExecutable === undefined ? {} : { supervisorExecutable }) });
      return launch;
    })().catch((error: unknown) => { checkLauncher = undefined; throw error; }),
  });
  try {
    const sidecar = await startSidecar({
      ...(providerAdapterLauncher === undefined ? {} : { nativeCredentialBroker: {
        instanceId: () => process.env["ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID"],
        rebind: (broker, expectedInstanceId) => rebindNativeBrokerEnvironment(process.env, broker, expectedInstanceId),
      } }),
      onStopRequested: () => { void operation.then(runtime => {
        if (runtime !== undefined && "close" in runtime) stopRuntime(runtime, "authenticatedShutdown");
      }); },
      customModels: new CustomModelDiscovery({ ...(providerAdapterLauncher === undefined ? {} : { launcher: providerAdapterLauncher }) }),
      ...(providerAdapterLauncher === undefined ? {} : { openRouterUsage: new OpenRouterUsageClient({ launcher: providerAdapterLauncher }) }),
      ...(providerAdapterLauncher === undefined ? {} : { openRouterImages: new OpenRouterImageClient(providerAdapterLauncher, fetch, limits) }),
      mcpConnections,
      ...(mcpOAuth ? { mcpOAuth } : {}),
      bundledMcpInventory: new BundledMcpInventoryStore(join(resolvedDataRoot, "managed-mcp", "inventory"), acpRuntimeReleaseDigest),
      managedMcp: new ManagedMcpSupervisor({ runtimeRoot: acpRuntimeRoot, stateRoot: join(resolvedDataRoot, "managed-mcp"), nodeExecutable: acpNodeExecutable, supervisorExecutable: process.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"], connections: mcpConnections, diagnostics, limits,
        ...(dataRootRelocation === undefined ? {} : { dataRootRelocation }),
      }),
      dataRoot: resolvedDataRoot,
      nativeToolPermissions,
      ...(limitsFile === undefined ? {} : { limitsFile }),
      workPressure, designRender: { renderer: designRenderer, views: designViews },
      // ADR-368: phone access runs only when the human turns it on; the key comes from the native vault when one is attached.
      remoteChatAccess: (() => {
        const keys = nativeRemoteChatKeysFromEnvironment(process.env);
        return { createBridge: createRemoteChatAccessBridge, ...(keys === undefined ? {} : { keys }) };
      })(),
      onListenerReady: beginRetirement,
      onRuntimeDrained: () => retireHosts("shutdown-retirement"),
      projectGitHub: nativeProjectGitHubFromEnvironment(process.env, acpRuntimeRoot, mcpConnections),
      projectGitHubPublication: nativeProjectGitHubPublicationFromEnvironment(process.env),
      projectGit,
      projectChecks,
      ...(supervisedRecoveryPort === undefined
        ? {}
        : { supervisedRecoveryPort }),
      diagnostics,
      codingAgentReadiness,
      ownMcpServers: new LocalOwnMcpServers(process.env),
      planUsage,
      // ADR-419: Sign in and Sign out run the agent's own ACP connector against the installed program discovery found.
      providerChecks: new ManagedProviderChecks({
        dataRoot: resolvedDataRoot, runtimeRoot: acpRuntimeRoot, nodeExecutable: acpNodeExecutable,
        releaseDigest: acpRuntimeReleaseDigest, verifyPackage, installations: codingAgentRuntimes,
        supervisor: process.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"],
      }),
      agentSignIn: new ManagedAcpAgentSignIn({
        runtimeRoot: acpRuntimeRoot, nodeExecutable: acpNodeExecutable, dataRoot: resolvedDataRoot,
        parentEnvironment: process.env, verifyPackage,
        executable: async (kind) => {
          if (codingAgentRuntimes.installedProgram(kind) === undefined) await codingAgentRuntimes.refreshKind(kind);
          return codingAgentRuntimes.installedProgram(kind);
        },
      }),
      providerAuthDrivers: new ProviderAuthDriverRegistry(
        codingAgentReadiness,
        ["nvidia.kimi-api", "openrouter.api"],

        async (credential, driverId) => {
          if (providerAdapterLauncher === undefined) {
            return {
              installationState: "installed",
              authenticationState: "unavailable",
              reason: "backendUnavailable",
              runtimeVersion: driverId === "openrouter.api" ? "openrouter-api-v1" : "nvidia-openai-compatible-v1",
            };
          }
          try {
            await providerAdapterLauncher.verify({
              provider: driverId === "openrouter.api" ? "openrouter" : "nvidia",
              credential,
              authority: {
                tenantId: "local",
                projectId: "provider-settings",
                runId: "provider-verification",
                attemptId: credential.providerProfileId,
                operationId: `verify-${randomUUID()}`,
                dispatchFence: `profile-revision-${credential.profileRevision}`,
              },
            });
            return {
              installationState: "installed",
              authenticationState: "ready",
              reason: "authenticated",
              runtimeVersion: driverId === "openrouter.api" ? "openrouter-api-v1" : "nvidia-openai-compatible-v1",
            };
          } catch (error) {
            return providerVerificationFailure(error,
              driverId === "openrouter.api" ? "openrouter-api-v1" : "nvidia-openai-compatible-v1");
          }
        },
      ),
      nodePreviewRuntime,
      remoteWorkers: remoteExecution,
      workExecutorFactory: async (context) => {
        publicActivity = context.agentPublicActivity;
        providerCredentialBinding = context.providerCredentialBinding;
        customModelBinding = context.customModelBinding;
        captureUsage = context.captureUsage;
        assertProjectBudget = context.assertProjectBudget;
        providerRequestLimit = context.providerRequestLimit;
        providerRequestLimitScope = context.providerRequestLimitScope;
        isMediaProject = context.isMediaProject;
        terminalSubmissions = context.terminalSubmissions;
        serviceLimits = context.limits;
      // Route each authored agent binding through the shared ACP session factory.
      // Project Git custody, output custody and current Task context remain separate
      // ports; runtime discovery never chooses an assignee.
      const executor = new ProjectTeamCodingAgentExecutor({
        selectedOutputRevision: context.selectedOutputRevision,
        dependencyOutput: context.dependencyOutput,
        ...(process.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"] === undefined ? {} : {
          processOwnership: new NativeAgentProcessOwnership({
            executable: process.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"]!,
            ownershipRoot: join(context.dataRoot, "acp-runtime", "process-ownership"),
            runtimeAttemptsRoot: join(context.dataRoot, "acp-runtime", "attempts"),
            diagnostics,
            terminalSubmissions: context.terminalSubmissions,
          }),
        }),
        ...(context.projectGit === undefined ? {} : { projectGit: context.projectGit }),
        ...(context.validateGitContract === undefined ? {} : { validateGitContract: context.validateGitContract }),
        executionRoot: join(context.dataRoot, "workspaces", "autonomous"),
        parentEnvironment: process.env,
        limits: context.limits,
        blockedMcpServers: context.blockedMcpServers,
        assertExecutionRunning: context.assertExecutionRunning,
        assertHelperBudget: (projectId, taskId) => context.assertProjectBudget({ tenantId: "local", projectId, taskId }),
        now: context.now,
        diagnostics,
        agentBridge: context.agentBridge,
        managerContextBridge: context.managerContextBridge,
        projectReadContextBridge: context.projectReadContextBridge,
        agentBridgeEndpoint: context.agentBridgeEndpoint,
        taskWorkingSetContinuity: context.taskWorkingSetContinuity,
        refreshTaskContext: context.refreshTaskContext,
        taskContext: context.taskContext,
        projectInputAttachments: context.projectInputAttachments,
        readReviewedAsset: context.readReviewedAsset,
        loadProject: context.loadProject,
        profile: (runtimeKind) =>
          runtimeKind === undefined
            ? undefined
            : acpAgentRuntime.profile(runtimeKind),
        ensureRuntimeReady: (kind) => codingAgentReadiness.ensureReady!(kind),
        ensureInstalledCurrent: deferredRuntime.ensureInstalledCurrent,
        refreshInstalledRuntime: kind => codingAgentReadiness.refreshKind!(kind).then(() => undefined),
        runtimeStarting: (kind) => codingAgentReadiness.starting?.(kind) === true,
        runtimeWaiting: (kind) => codingAgentReadiness.waitingForServer?.(kind) === true,
        runtimeAvailable: (kind) => codingAgentReadiness.snapshot().some(value => value.runtimeKind === kind && value.state === "available"),
        persistentSessionFactory: persistentCodingAgentSessions,
        executionBackendAvailable: (backendId) =>
          backendId === undefined || codingAgentReadiness.snapshot().some(
            (observation) =>
              observation.executionBackendId === backendId &&
              observation.state === "available",
          ),
        providerBindingAvailable: (providerProfileId, runtimeKind, options) =>
          runtimeKind === "ollama-local"
            ? Promise.resolve(providerProfileId === undefined)
            : context.providerBindingReady(providerProfileId, runtimeKind, options),
        onProviderFailure: context.recordProviderFailure,
        remoteExecutionCoordinates: (backendId) =>
          remoteExecution.executionCoordinates(backendId),
        onReadinessChanged: context.invalidateProjectProjection,
        onAttemptChanged: context.invalidateProjectProjection,
      });
      return {
        executor,
        managerTurns: executor,
        consultationExecutor: executor,
        agentAttemptControls: executor,
        availability: (projectId: string) => executor.availability(projectId),
        outputFiles: (projectId: string) => executor.outputFiles(projectId),
        outputRoot: (projectId: string) => executor.outputRoot(projectId),
        savedStaticPreviewRoot: (projectId: string) => executor.savedStaticPreviewRoot(projectId),
        saveReadyStaticPreview: (projectId: string, sourceRoot: string, isCurrent: () => boolean) =>
          executor.saveReadyStaticPreview(projectId, sourceRoot, isCurrent),
        ensureOutputDirectory: (projectId: string) => executor.ensureOutputDirectory(projectId),
        outputCustody: {
          legacyRevision: (projectId: string) => executor.legacyOutputRevision(projectId),
          recordedRevision: (projectId: string, revision: string) => executor.recordedOutput(projectId, revision),
          revision: (projectId: string, revision: string, purpose?: ProjectOutputReadPurpose) => executor.submittedOutput(projectId, revision, purpose),
        },
        workingOutputFiles: (projectId: string, attemptId: string) =>
          executor.workingOutputFiles(projectId, attemptId),
        workingOutputRoot: (projectId: string, attemptId: string) =>
          executor.workingOutputRoot(projectId, attemptId),
        inheritedSceneSources: (projectId: string, attemptId: string) =>
          executor.inheritedSceneSources(projectId, attemptId),
        prepareOutputSubmission: (input: {
          readonly projectId: string;
          readonly attemptId: string;
          readonly action?: "work" | "publishPreview" | "verifyPreview";
          readonly forPreview?: boolean;
          readonly previewScope?: "task";
          readonly reportedFiles?: readonly { readonly path: string; readonly digest: string }[];
          readonly artifactPolicy?:
            | "evidenceOnly"
            | "workspaceChanges"
            | "projectOutput";
        }) => executor.prepareOutputSubmission(input),
        deleteProjectData: (projectId: string) =>
          executor.deleteProjectData(projectId),
      };
      },
    });
    // ADR-345: remote human access is explicitly opted in. The actual local service supplies its private
    // bootstrap in memory; the gateway never receives it. Ordinary installations open no relay connection.
    if (process.env["ORCHESTRA_REMOTE_CHAT_CONFIG_STDIN"] === "1") {
      remoteChatReady = (async () => {
        const configuration = await readRemoteChatLaunchPacket(process.stdin, { port: sidecar.port, sessionToken: sidecar.sessionToken });
        remoteChatBridge = createRemoteChatBridge(configuration);
        const pairing = await remoteChatBridge.start();
        process.stdout.write(`${JSON.stringify(remoteChatPairingForUi(configuration, pairing))}\n`);
        void remoteChatBridge.completed().catch(async () => {
          await diagnostics.record({ severity: "warning", code: "REMOTE_CHAT_BRIDGE_STOPPED", subsystem: "runtime",
            stage: "remote-chat", processId: process.pid, retryable: false }).catch(() => undefined);
        });
      })().catch(async () => {
        await remoteChatBridge?.close();
        await diagnostics.record({ severity: "warning", code: "REMOTE_CHAT_BRIDGE_NOT_STARTED", subsystem: "runtime",
          stage: "remote-chat", processId: process.pid, retryable: false }).catch(() => undefined);
      });
    }
    // Saved local Managers start discovery independently. Only opted-in sharing needs remote readiness here.
    remoteReady = retirementPromise.then(async () => {
      await Promise.all(remoteExecution.startupRuntimeKinds().map(kind => codingAgentReadiness.ensureReady!(kind).catch(() => undefined)));
      await remoteExecution.attachRuntime(acpAgentRuntime);
    }).catch(async () => {
      await diagnostics.record({ severity: "warning", code: "REMOTE_WORKER_LISTENER_START_FAILED",
        subsystem: "runtime", stage: "remote-worker-listener", processId: process.pid, retryable: true }).catch(() => undefined);
    });
    return {
      ...sidecar,

      /** Stop deferred attachment, close the core and release owned ACP, remote and Preview runtime resources. */
      async close() {
        deferredRuntime.stopStartup();
        retirementDelay.abort();
        try {
          await remoteChatReady;
          await remoteChatBridge?.close();
          await retirementPromise;
          await delayedRetirement;
          await remoteReady;
          await sidecar.close();
        } finally {
          await acpAgentRuntime.close();
          await remoteExecution.close();
          await (await previewReady)?.runner.close();
        }
      },
    };
  } catch (error) {
    await remoteExecution.close();
    await acpAgentRuntime.close();
    await (await previewReady)?.runner.close();
    throw error;
  }
}

/** Admit one selected provider without probing unrelated installed agents, model servers or API routes. */
async function discoverInstalledAgentRuntime(input: {
  readonly customModelBinding: NonNullable<Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["customModelBinding"]>;
  readonly kind: import("../../ports/index.js").CodingAgentReadinessKind;
  readonly remoteExecution: InstalledRemoteExecutionCoordinator;
  readonly acpNodeExecutable: string;
  readonly acpRuntimeRoot: string;
  readonly acpRuntimeReleaseDigest: string;
  readonly nativeToolPermissions: NativeToolPermissionDirectory;
  readonly verifyPackage: () => Promise<void>;
  readonly publicActivity: () => AgentPublicActivityObserverPort | undefined;
  readonly providerCredentialBinding: () =>
    | Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["providerCredentialBinding"]
    | undefined;
  readonly providerAdapterLauncher: ReturnType<
    typeof nativeProviderAdapterLauncherFromEnvironment
  >;
  readonly providerAdapterExecutable: string;
  readonly captureUsage: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["onUsage"];
  /** ADR-496: the plan usage windows agents' own accounts report during their turns. */
  readonly capturePlanUsage?: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["onPlanUsage"];
  readonly assertProjectBudget: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["assertProjectBudget"];
  readonly providerRequestLimit: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["providerRequestLimit"];
  readonly providerRequestLimitScope: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["providerRequestLimitScope"];
  readonly isMediaProject: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["isMediaProject"];
  readonly terminalSubmissions: Parameters<typeof createManagedInstalledAcpAgentRuntime>[0]["terminalSubmissions"];
  readonly limits: AdjustableLimitsPort;
  readonly observedProfile?: CodingAgentProfile;
}): Promise<Awaited<ReturnType<typeof createManagedInstalledAcpAgentRuntime>>> {
  // ADR-399: a saved binding to a retired runtime reports an unavailable provider and starts nothing.
  if (!isLaunchableRuntimeKind(input.kind)) throw new Error("PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
  let installed: Awaited<ReturnType<typeof createManagedInstalledAcpAgentRuntime>> | undefined;
  const startedAt = Date.now();
  try {
    if (input.observedProfile === undefined && !["ollama-local", "nvidia-kimi-api", "openrouter-api", "custom-api"].includes(input.kind)) await codingAgentRuntimes.refreshKind(input.kind);
    await diagnostics.record({
      severity: "info",
      code: "CODING_AGENT_CLI_DISCOVERY_COMPLETED",
      subsystem: "runtime",
      stage: "cli-discovery",
      processId: process.pid,
      durationMs: Date.now() - startedAt,
      counters: { available: codingAgentRuntimes.snapshot().filter(({ state }) => state === "available").length },
    }).catch(() => undefined);
    // ADR-459: freeze the one observed installation through admission, avoiding a second racing selection.
    const selectedProfile = input.observedProfile ?? codingAgentRuntimes.profile(input.kind);
    const codexProfile = input.kind === "codex-cli" ? selectedProfile : undefined;
    const claudeProfile = input.kind === "claude-code-cli" ? selectedProfile : undefined;
    const githubCopilotProfile = input.kind === "github-copilot-cli" ? selectedProfile : undefined;
    const installedMuse = input.kind === "muse-code-cli" ? selectedProfile?.installedMuse : undefined;

    const externalAcpClis = ([
      ["muse-code-cli", "muse"],
    ] as const).flatMap(([runtimeKind, agent]) => {
      const profile = input.kind === runtimeKind ? selectedProfile : undefined;
      return profile === undefined
        ? []
        : [{
            agent,
            executable: profile.program,
            version: profile.target.packageOrBinaryVersion,
            arguments: profile.programArguments ?? [],
            ...(profile.installedMuse === undefined ? {} : { installedMuse: profile.installedMuse }),
          }];
    });
    installed = await createManagedInstalledAcpAgentRuntime({
      runtimeKinds: [input.kind],
      nativeToolPermissions: input.nativeToolPermissions,
      customModelBinding: input.customModelBinding,
      dataRoot: resolvedDataRoot,
      runtimeRoot: input.acpRuntimeRoot,
      ...(dataRootRelocation === undefined ? {} : {
        workspaceRelocation: dataRootRelocation,
      }),
      runtimeReleaseDigest: input.acpRuntimeReleaseDigest,
      nodeExecutable: input.acpNodeExecutable,
      parentEnvironment: { ...process.env, ...(installedMuse === undefined ? {} : {
        ORCHESTRA_MUSE_CODE_SHA256: installedMuse.sha256,
        ORCHESTRA_MUSE_CONFIG_HOME: installedMuse.configHome,
      }) },
      ...(selectedProfile === undefined ? {} : { installedVersions: { [input.kind]: selectedProfile.target.packageOrBinaryVersion } }),
      ...(process.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"] === undefined ? {} : {
        nativeSupervisorExecutable: process.env["ORCHESTRA_NATIVE_RUNTIME_SUPERVISOR"],
        processOwnershipRoot: join(resolvedDataRoot, "acp-runtime", "process-ownership"),
      }),
      ...(codexProfile === undefined
        ? {}
        : { codexExecutable: codexProfile.program }),
      ...(claudeProfile === undefined
        ? {}
        : { claudeCodeExecutable: claudeProfile.program }),
      ...(input.providerAdapterLauncher === undefined ||
          input.providerCredentialBinding() === undefined
        ? {}
        : {
            providerAdapterLauncher: input.providerAdapterLauncher,
            providerCredentialBinding: input.providerCredentialBinding()!,
            providerAdapterExecutable: input.providerAdapterExecutable,
          }),
      diagnostics,
      publicActivity: {

        /** Forward public activity once the core has supplied its observer; discovery can precede that binding. */
        async observe(observation) {
          await input.publicActivity()?.observe(observation);
        },
      },
      ...(githubCopilotProfile === undefined
        ? {}
        : {
            githubCopilotCli: {
              executable: githubCopilotProfile.program,
              version: githubCopilotProfile.target.packageOrBinaryVersion,
            },
          }),
      externalAcpClis,
      hostedRuntimeObservations: codingAgentRuntimes.snapshot(),
      remoteWorkerEnvironment: (attemptId) =>
        input.remoteExecution.workerEnvironment(attemptId),
      verifyPackage: input.verifyPackage,
      ...(input.captureUsage === undefined ? {} : { onUsage: input.captureUsage }),
      ...(input.capturePlanUsage === undefined ? {} : { onPlanUsage: input.capturePlanUsage }),
      ...(input.assertProjectBudget === undefined ? {} : { assertProjectBudget: input.assertProjectBudget }),
      ...(input.providerRequestLimit === undefined ? {} : { providerRequestLimit: input.providerRequestLimit }),
      ...(input.providerRequestLimitScope === undefined ? {} : { providerRequestLimitScope: input.providerRequestLimitScope }),
      ...(input.isMediaProject === undefined ? {} : { isMediaProject: input.isMediaProject }),
      limits: input.limits,
      ...(input.terminalSubmissions === undefined ? {} : { terminalSubmissions: input.terminalSubmissions }),
    });
    const observations = await installed.readiness
      .refresh()
      .catch(() => installed!.readiness.snapshot());
    await diagnostics.record({
      severity: "info",
      code: "CODING_AGENT_RUNTIME_DISCOVERY_COMPLETED",
      subsystem: "runtime",
      stage: "admission",
      processId: process.pid,
      durationMs: Date.now() - startedAt,
      counters: { available: observations.filter(({ state }) => state === "available").length },
    }).catch(() => undefined);
    for (const observation of observations) {
      if (observation.runtimeKind !== input.kind || observation.state === "available") continue;
      await diagnostics.record({
        severity: "warning",
        code: "CODING_AGENT_RUNTIME_NOT_ADMITTED",
        subsystem: "runtime",
        stage: `admission:${observation.runtimeKind}`,
        processId: process.pid,
        reasonCode: observation.reason,
      }).catch(() => undefined);
    }
    return installed;
  } catch (error) {
    await installed?.close().catch(() => undefined);
    await diagnostics.record({
      severity: "warning",
      code: "CODING_AGENT_RUNTIME_DISCOVERY_FAILED",
      subsystem: "runtime",
      stage: "admission",
      processId: process.pid,
      retryable: true,
      durationMs: Date.now() - startedAt,
    }).catch(() => undefined);
    throw error;
  }
}

/** Verify the packaged Node and manifest digests plus required runtime entry points; project source files are outside this check. */
async function verifyPackagedAcpRuntime(
  nodeExecutable: string,
  runtimeRoot: string,
  expectedManifestSha256: string,
): Promise<void> {
  const expectedNodeSha256 = releaseOwnedDigest(
    "ORCHESTRA_ACP_NODE_SHA256",
  );
  const manifestPath = join(runtimeRoot, "runtime-manifest.json");
  const [nodeSha256, manifestSha256, manifestBytes] = await Promise.all([
    sha256File(nodeExecutable),
    sha256File(manifestPath),
    readFile(manifestPath),
  ]);
  if (
    nodeSha256 !== expectedNodeSha256 ||
    manifestSha256 !== expectedManifestSha256
  ) {
    throw new Error("ACP_PACKAGED_RUNTIME_INTEGRITY_FAILED");
  }
  const manifest = parseAcpRuntimeManifest(manifestBytes);
  const required = [
    "node_modules/acpx/package.json",
    "node_modules/@agentclientprotocol/codex-acp/dist/index.js",
    "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    "orchestra-runtime-host/index.js",
    "public-commentary-server.mjs",
    "image-generation.mjs",
    "terminal-notification.mjs",
  ];
  const entries = new Map(manifest.files.map((entry) => [entry.path, entry]));
  for (const requiredPath of required) {
    const entry = entries.get(requiredPath);
    if (entry === undefined) {
      throw new Error("ACP_PACKAGED_RUNTIME_INTEGRITY_FAILED");
    }
    const resolved = join(runtimeRoot, ...requiredPath.split("/"));
    if (
      relative(runtimeRoot, resolved).startsWith("..") ||
      (await sha256File(resolved)) !== entry.sha256
    ) {
      throw new Error("ACP_PACKAGED_RUNTIME_INTEGRITY_FAILED");
    }
  }
}

/** Require the v4 manifest shape, relative slash-separated paths without dot segments, and lowercase SHA-256 digests. */
function parseAcpRuntimeManifest(bytes: Buffer): {
  readonly files: readonly {
    readonly path: string;
    readonly sha256: string;
  }[];
} {
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  if (
    typeof value !== "object" ||
    value === null ||
    !("schemaVersion" in value) ||
    value.schemaVersion !== "orchestra.acp-runtime.v4" ||
    !("files" in value) ||
    !Array.isArray(value.files)
  ) {
    throw new Error("ACP_PACKAGED_RUNTIME_MANIFEST_INVALID");
  }
  const files = value.files.map((entry: unknown) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("path" in entry) ||
      typeof entry.path !== "string" ||
      !/^(?!\/)(?!.*(?:^|\/)\.\.?($|\/))(?!.*\\)[^\0]+$/u.test(entry.path) ||
      !("sha256" in entry) ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(entry.sha256)
    ) {
      throw new Error("ACP_PACKAGED_RUNTIME_MANIFEST_INVALID");
    }
    return { path: entry.path, sha256: entry.sha256 };
  });
  return { files };
}

/** Verify the shipped Preview Node and runner binaries before composing their supervised launcher. */
async function createPackagedPreviewRuntime() {
  const releaseDirectory = dirname(process.execPath);
  const privateNodeExecutable = releaseOwnedBinary(
    "ORCHESTRA_PRIVATE_NODE_BINARY",
    join(releaseDirectory, "orchestra-preview-node.exe"),
  );
  const runnerBinary = releaseOwnedBinary(
    "ORCHESTRA_RUNNER_BINARY",
    join(releaseDirectory, "orchestra-runner.exe"),
  );
  const expectedPrivateNodeSha256 = releaseOwnedDigest(
    "ORCHESTRA_PRIVATE_NODE_SHA256",
  );
  const expectedRunnerSha256 = releaseOwnedDigest("ORCHESTRA_RUNNER_SHA256");
  const [privateNodeSha256, runnerSha256] = await Promise.all([
    sha256File(privateNodeExecutable),
    sha256File(runnerBinary),
  ]).catch(() => {
    throw new Error("DELIVERY_PREVIEW_PACKAGED_BINARY_UNAVAILABLE");
  });
  if (
    privateNodeSha256 !== expectedPrivateNodeSha256 ||
    runnerSha256 !== expectedRunnerSha256
  ) {
    throw new Error("DELIVERY_PREVIEW_PACKAGED_BINARY_INTEGRITY_FAILED");
  }
  const sandboxIdentity = sandboxIdentityFromEnvironment();
  const runner = new RunnerdClient({
    binaryPath: runnerBinary,
    ...(sandboxIdentity === undefined ? {} : { sandboxIdentity }),
    requestIds: { nextId: () => `runner-${randomUUID()}` },
    diagnostics,
  });
  return {
    runner,
    runtime: new PrivateNodePreviewRuntime({
      privateNodeExecutable,
      privateNodeSha256,
      launcher: new RunnerdNodePreviewLauncher({ runner, limits }),
    }),
  };
}

/** Read a required release digest from the environment and normalize its optional SHA-256 prefix. */
function releaseOwnedDigest(environmentName: string): string {
  const value = process.env[environmentName]?.trim();
  if (value === undefined || !/^(?:sha256:)?[0-9a-f]{64}$/u.test(value)) {
    throw new Error("DELIVERY_PREVIEW_PACKAGED_BINARY_DIGEST_INVALID");
  }
  return value.replace(/^sha256:/u, "");
}

/** Select the configured or packaged absolute binary path; existence and integrity are checked separately. */
function releaseOwnedBinary(
  environmentName: string,
  packagedPath: string,
): string {
  const configured = process.env[environmentName];
  const selected = configured?.trim() || packagedPath;
  if (!isAbsolute(selected)) {
    throw new Error("DELIVERY_PREVIEW_PACKAGED_BINARY_INVALID");
  }
  return selected;
}

/** Select the configured or packaged absolute ACP directory without traversing its contents. */
function releaseOwnedDirectory(
  environmentName: string,
  packagedPath: string,
): string {
  const configured = process.env[environmentName];
  const selected = configured?.trim() || packagedPath;
  if (!isAbsolute(selected)) {
    throw new Error("ACP_PACKAGED_RUNTIME_PATH_INVALID");
  }
  return selected;
}

/** Accept either no Preview sandbox identity or the complete four-field native configuration. */
function sandboxIdentityFromEnvironment() {
  const account = process.env["ORCHESTRA_RUNNER_SANDBOX_ACCOUNT"];
  const domain = process.env["ORCHESTRA_RUNNER_SANDBOX_DOMAIN"];
  const password = process.env["ORCHESTRA_RUNNER_SANDBOX_PASSWORD"];
  const firewallRule = process.env["ORCHESTRA_RUNNER_SANDBOX_FIREWALL_RULE"];
  const values = [account, domain, password, firewallRule];
  if (values.every((value) => value === undefined)) return undefined;
  if (values.some((value) => value === undefined || !value.trim())) {
    throw new Error("DELIVERY_PREVIEW_SANDBOX_CONFIGURATION_INVALID");
  }
  return {
    account: account as string,
    domain: domain as string,
    password: password as string,
    firewallRule: firewallRule as string,
  };
}

/** Hash packaged file bytes incrementally without loading the whole binary into memory. */
async function sha256File(path: string): Promise<string> {
  const digest = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.once("error", reject);
    stream.once("end", resolve);
  });
  return digest.digest("hex");
}

// Publish only bounded lifecycle/startup receipts; provider verification uses its exit-code contract.
void operation
  .then(async (runtime) => {
    if (providerAdapterMode) return;
    if (argv[0] === "lifecycle") {
      const operationId =
        typeof runtime === "object" &&
        runtime !== null &&
        "operationId" in runtime &&
        typeof runtime.operationId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(runtime.operationId)
          ? runtime.operationId
          : undefined;
      await diagnostics
        .record({
          severity: "info",
          code: "SIDECAR_LIFECYCLE_COMPLETED",
          subsystem: "upgrade",
          stage: "lifecycle",
          processId: process.pid,
          ...(operationId === undefined ? {} : { operationId }),
        })
        .catch(() => undefined);
      process.stdout.write(`${JSON.stringify(runtime)}\n`);
      return;
    }
    if (runtime === undefined || !("close" in runtime)) {
      throw new Error("SIDECAR_START_FAILED");
    }

    process.once("SIGINT", () => stopRuntime(runtime, "SIGINT"));
    process.once("SIGTERM", () => stopRuntime(runtime, "SIGTERM"));
  })
  .catch(async (error: unknown) => {
    if (providerAdapterMode) {
      // The native broker receives only the exit status. Provider/key details
      // remain inside the exact adapter and never enter diagnostics or stderr.
      process.exitCode = providerVerificationExitCode(error);
      return;
    }
    const code =
      error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message)
        ? error.message
        : argv[0] === "lifecycle"
          ? "SIDECAR_LIFECYCLE_FAILED"
          : "SIDECAR_START_FAILED";
    processHealth?.dispose();
    const receipt = await diagnostics
      .record({
        severity: "error",
        code,
        subsystem: argv[0] === "lifecycle" ? "upgrade" : "sidecar",
        stage: argv[0] === "lifecycle" ? "lifecycle" : "startup",
        processId: process.pid,
        retryable: true,
      })
      .catch(() => undefined);
    process.stderr.write(
      `${JSON.stringify({
        code,
        ...(receipt === undefined
          ? {}
          : { diagnosticId: receipt.diagnosticId }),
      })}\n`,
    );
    process.exitCode = 1;
  });

/** Parse an optional positive parent PID used to bind adapter lifetime to its supervisor. */
function providerAdapterParentPid(arguments_: readonly string[]): number | undefined {
  const raw = arguments_.find((value) => value.startsWith("--parent-pid="))
    ?.slice("--parent-pid=".length);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("NVIDIA_ADAPTER_PARENT_INVALID");
  }
  return value;
}

let stopPromise: Promise<void> | undefined;
/** Drain every owned resource once; a failed close must not claim a successful exit. */
function stopRuntime(runtime: { close(): Promise<void> }, cause: SidecarProcessStopCause): void {
  processHealth?.stopRequested(cause);
  stopPromise ??= runtime.close().then(() => { process.exit(0); }, async () => {
    await diagnostics.record({ severity: "error", code: "SIDECAR_SHUTDOWN_FAILED", subsystem: "runtime", stage: "shutdown", processId: process.pid }).catch(() => undefined);
    process.exit(1);
  });
}
