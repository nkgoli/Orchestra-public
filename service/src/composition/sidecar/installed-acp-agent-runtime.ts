/** Composes installed ACP discovery, provider readiness and exact local/remote persistent sessions, keeping per-attempt authority separate from retained conversation state. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import { OllamaStartupWait, type OllamaStartupWaitOptions } from "./ollama-startup-wait.js";

import type {
  AgentCapability,
  AgentEvent,
  AgentTaskRequest,
  AgentTaskBinding,
  AgentTaskResultEvidence,
} from "../../domain/index.js";
import { ADJUSTABLE_LIMITS, AGENT_TASK_MANIFEST_VERSION, AgentBackendError, limitAmount, projectAgentBillingIdentity, type AdjustableLimitsPort } from "../../domain/index.js";
import type {
  AgentBackend,
  AgentPublicActivityObserverPort,
  OperationalDiagnosticsPort,
  AgentTaskEvidenceCollectorPort,
  CodingAgentReadinessObservation,
  CodingAgentReadinessPort,
  CodingAgentAdvertisedModel,
  CodingAgentModelDiscoveryKind,
} from "../../ports/index.js";
import {
  claudeApiConfigDirectory,
  ACP_RUNTIME_BACKEND_ID,
  AcpAgentBackend,
  acpTurnLimits,
  AcpRuntimeHostDiscovery,
  AgentBackendPersistentSessionFactory,
  CompositeAgentBackend,
  ManagedAcpRuntimeHostSupervisor,
  ManagedRemoteWorkerAgentBackend,
  OllamaLocalModelCatalog,
  PersistentCodingAgentSessionError,
  captureWorkspaceSnapshotEvidence,
  captureTaskGitEvidence,
  createClaudeCodeProfile,
  createCodexProfile,
  createGitHubCopilotProfile,
  createMuseCodeProfile,
  createNvidiaKimiApiProfile,
  createOpenRouterApiProfile,
  OpenRouterModelCatalog,
  createCustomModelApiProfile, startCustomModelAdapter,
  NVIDIA_KIMI_CONTEXT_TOKENS,
  NVIDIA_KIMI_MODEL,
  NativeProviderAdapterError,
  type AcpRuntimeHostAgent,
  type AcpRuntimeHostClientPort,
  type ManagedAcpRuntimeHostLease,
  type ManagedAcpRuntimeHostOptions,
  type ManagedRemoteWorkerRoute,
  type ProviderAdapterLauncherPort,
  type ProviderAdapterLease,
  type ProviderCredentialBinding,
  type AdmittedOllamaLocalModel,
  type CodingAgentProfile,
  type CodingAgentTurnCompletion,
  type PersistentCodingAgentSession,
  type PersistentCodingAgentSessionConfig,
  type PersistentCodingAgentSessionFactory,
  type PersistentCodingAgentTurn,
  type TaskWorkingSetRuntimeSupervisorPolicy,
} from "../../infrastructure/index.js";

type AdmittedLocalModel = AdmittedOllamaLocalModel;

/** Preserved-data routing alias only; no OpenClaw process is launched. */
export const LEGACY_OPENCLAW_BACKEND_ID = "openclaw-gateway";
const INSTALLED_ACP_RUNTIME_POLICY_VERSION = "installed-acp-runtime-v1";
const TASK_WORKING_SET_RUNTIME_POLICY = {
  policyVersion: "task-working-set-runtime-policy-v1",
  checkpointReserveTokens: 4_096,
  terminalNotificationReserveTokens: 1_024,
  maximumActivityUnitsWithoutCheckpoint: 24,
  maximumElapsedMsWithoutCheckpoint: 30 * 60 * 1_000,
  maximumCheckpointToolAttempts: 2,
  controlledShutdownCheckpointTimeoutMs: 15_000,
} as const;

/** ADR-327: the checkpoint policy with the human's reserve, steps and interval, read when an agent session opens. */
function workingSetRuntimePolicy(limits: AdjustableLimitsPort | undefined): TaskWorkingSetRuntimeSupervisorPolicy {
  if (limits === undefined) return TASK_WORKING_SET_RUNTIME_POLICY;
  return {
    ...TASK_WORKING_SET_RUNTIME_POLICY,
    checkpointReserveTokens: limits.value("checkpointReserveTokens"),
    maximumActivityUnitsWithoutCheckpoint: limits.value("checkpointSteps"),
    maximumElapsedMsWithoutCheckpoint: limitAmount(limits, "checkpointIntervalMinutes"),
  };
}

export interface InstalledAcpAgentRuntime {
  readonly backendId: typeof ACP_RUNTIME_BACKEND_ID;
  readonly backend?: AgentBackend | undefined;
  readonly readiness: CodingAgentReadinessPort;
  readonly sessions?: PersistentCodingAgentSessionFactory;
  profile(
    runtimeKind: CodingAgentReadinessObservation["runtimeKind"],
  ): CodingAgentProfile | undefined;
  /** Exercise one exact worker capability before this installation may advertise it. */
  qualifyRemoteSharing(capabilityId: string): Promise<RemoteSharingQualificationResult>;
  /** Worker-role backend for an explicitly enrolled remote route. */
  remoteWorkerBackend(
    backendId: string,
    allowedCapabilityIds: readonly string[],
  ): AgentBackend & {
    closeAll(): Promise<void>;
  };
  addRemoteRoute(route: InstalledRemoteAgentRoute): void;
  removeRemoteRoute(executionBackendId: string): Promise<void>;
  close(): Promise<void>;
}

export interface DeferredInstalledAcpAgentRuntime {
  readonly runtime: InstalledAcpAgentRuntime;
  /** Before binding a new local turn, join a refresh or replace a retired installation. */
  ensureInstalledCurrent(kind: CodingAgentReadinessObservation["runtimeKind"]): Promise<boolean>;
  attach(runtime: InstalledAcpAgentRuntime): Promise<boolean>;
  /** Settle a failed background discovery without closing separately available API routes. */
  failStartup(): void;
  /** Release startup waits before the service drains its active work. */
  stopStartup(): void;
}

/** Only a confirmed removal retires a previously admitted executable. */
async function installedFilePresent(path: string): Promise<boolean | undefined> {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : undefined;
  }
}

/** Some Codex distributions ship the tool host separately. Only track it when supplied. */
async function installedFiles(profile: CodingAgentProfile | undefined): Promise<string[]> {
  if (!profile || !isAbsolute(profile.program)) return [];
  const files = [profile.program];
  if (profile.runtimeKind === "codex-cli") {
    const host = join(dirname(profile.program), "codex-code-mode-host" + extname(profile.program));
    if (await installedFilePresent(host)) files.push(host);
  }
  return files;
}

/**
 * Keeps the authenticated service and project projection available while installed
 * agent discovery runs under its own supervisor. Saved API routes can start without
 * that scan; selectedRuntime instead admits each exact provider on demand. Attach is single-use and wakes
 * subscribers without inventing a Task, retry, or fallback.
 */
export function createDeferredInstalledAcpAgentRuntime(
  initialObservations: readonly CodingAgentReadinessObservation[] = [],
  options: {
    readonly configuredApiRuntime?: () => Promise<InstalledAcpAgentRuntime>;
    /** ADR-301: admit only the exact selected kind; idle catalog reads never invoke this factory. */
    readonly selectedRuntime?: (kind: CodingAgentReadinessObservation["runtimeKind"], observedProfile?: CodingAgentProfile) => Promise<InstalledAcpAgentRuntime>;
    readonly scheduleTimeout?: (expire: () => void, milliseconds: number) => () => void;
    readonly startupTimeoutMs?: () => number;
    readonly ollamaStartupWait?: OllamaStartupWaitOptions;
    /** ADR-459: observe exact installed CLIs only when their caller requests a refresh. */
    readonly installedUpdates?: {
      readonly diagnostics?: OperationalDiagnosticsPort;
      readonly observe: (kind: CodingAgentReadinessObservation["runtimeKind"]) => Promise<CodingAgentProfile | undefined>;
    };
  } = {},
): DeferredInstalledAcpAgentRuntime {
  let delegate: InstalledAcpAgentRuntime | undefined;
  let apiRuntime: InstalledAcpAgentRuntime | undefined;
  let apiStartup: Promise<void> | undefined;
  const selected = new Map<CodingAgentReadinessObservation["runtimeKind"], InstalledAcpAgentRuntime>();
  const retained = new Set<InstalledAcpAgentRuntime>();
  const selectedStartups = new Map<CodingAgentReadinessObservation["runtimeKind"], Promise<void>>();
  let closed = false;
  const queuedRoutes: InstalledRemoteAgentRoute[] = [];
  const readiness = new DeferredCodingAgentReadiness(initialObservations, options.selectedRuntime !== undefined, options);
  const installedRefreshes = new Map<CodingAgentReadinessObservation["runtimeKind"], Promise<"unavailable" | void>>();
  let stopObservations = false;
  const isInstalledCli = (kind: CodingAgentReadinessObservation["runtimeKind"]) =>
    ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli"].includes(kind);
  const files = new WeakMap<InstalledAcpAgentRuntime, string[]>();
  const retired = async (installed: InstalledAcpAgentRuntime) =>
    (await Promise.all((files.get(installed) ?? []).map(installedFilePresent))).includes(false);
  const installedIdentity = (profile: CodingAgentProfile | undefined) => profile === undefined ? undefined
    : JSON.stringify([profile.program, profile.programArguments ?? [], profile.target.packageOrBinaryVersion,
        profile.installedMuse?.sha256, profile.installedMuse?.configHome]);
  const localInstalledReady = (kind: CodingAgentReadinessObservation["runtimeKind"], installed: InstalledAcpAgentRuntime) => installed.readiness.snapshot().some(value =>
    value.runtimeKind === kind && value.state === "available" &&
    (value.executionBackendId === undefined || value.executionBackendId === ACP_RUNTIME_BACKEND_ID));
  /** Keep the current ready delegate until a changed native route has completed disposable admission. */
  const refreshInstalled = (kind: CodingAgentReadinessObservation["runtimeKind"]): Promise<"unavailable" | void> => {
    if (closed || stopObservations || options.installedUpdates === undefined || options.selectedRuntime === undefined) return Promise.resolve();
    let refresh = installedRefreshes.get(kind);
    if (refresh !== undefined) return refresh;
    refresh = (async () => {
      await selectedStartups.get(kind)?.catch(() => undefined);
      const previous = selected.get(kind);
      if (closed || stopObservations || previous === undefined) return;
      const observed = await options.installedUpdates!.observe(kind);
      if (closed || stopObservations) return;
      if (observed === undefined) return "unavailable" as const;
      if (observed.runtimeKind !== kind) throw new Error("PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
      if (installedIdentity(observed) === installedIdentity(previous.profile(kind))) return;
      const replacement = await options.selectedRuntime!(kind, observed);
      files.set(replacement, await installedFiles(replacement.profile(kind)));
      if (closed || stopObservations || selected.get(kind) !== previous || !localInstalledReady(kind, replacement)) {
        await replacement.close(); return;
      }
      try { for (const route of queuedRoutes) replacement.addRemoteRoute(route); }
      catch (error) { await replacement.close(); throw error; }
      retained.add(previous);
      selected.set(kind, replacement);
      readiness.attachSelected(kind, replacement.readiness);
    })().finally(() => { installedRefreshes.delete(kind); });
    installedRefreshes.set(kind, refresh);
    return refresh;
  };
  const ollamaWait = options.ollamaStartupWait === undefined ? undefined : new OllamaStartupWait({ ...options.ollamaStartupWait,
    changed: waiting => readiness.setOllamaWaiting(waiting),
    refresh: async () => {
      await readiness.refreshKind("ollama-local");
      return readiness.snapshot().some(value => value.runtimeKind === "ollama-local" && value.state === "available");
    },
  });
  const unsubscribeOllamaWait = readiness.subscribe(observations => {
    if (ollamaWait?.waiting && observations.some(value => value.runtimeKind === "ollama-local" && value.state === "available")) ollamaWait.stop();
  });
  const isApi = (kind: CodingAgentReadinessObservation["runtimeKind"]) =>
    kind === "custom-api" || kind === "openrouter-api" || kind === "nvidia-kimi-api";
  readiness.admissionFailed = (kind, error) => {
    const observation = readiness.snapshot().find(value => value.runtimeKind === kind);
    if (!closed && kind === "ollama-local" && error instanceof Error &&
        ["PROJECT_RUNTIME_PROVIDER_UNAVAILABLE", "PROJECT_RUNTIME_STARTUP_TIMEOUT"].includes(error.message) &&
        observation?.state === "unavailable" && ["statusUnreadable", "backendUnavailable"].includes(observation.reason) && ollamaWait?.begin()) {
      return new Error("PROJECT_RUNTIME_OLLAMA_WAITING");
    }
    return error;
  };
  readiness.ensureReady = (kind) => readiness.waitForRuntime(kind, async () => {
    if (options.selectedRuntime !== undefined) {
      const previous = selected.get(kind);
      if (previous?.readiness.snapshot().some(value => value.runtimeKind === kind && value.state === "available" &&
          (value.executionBackendId === undefined || value.executionBackendId === ACP_RUNTIME_BACKEND_ID))) return;
      if (previous !== undefined) { retained.add(previous); selected.delete(kind); readiness.detachSelected(kind); }
      let startup = selectedStartups.get(kind);
      if (startup === undefined) {
        readiness.beginSelected(kind);
        startup = options.selectedRuntime(kind).then(async installed => {
          if (options.installedUpdates && isInstalledCli(kind)) files.set(installed, await installedFiles(installed.profile(kind)));
          if (closed) { await installed.close(); throw new Error("PROJECT_RUNTIME_CLOSED"); }
          try { for (const route of queuedRoutes) installed.addRemoteRoute(route); }
          catch (error) { await installed.close(); throw error; }
          selected.set(kind, installed);
          readiness.attachSelected(kind, installed.readiness);
        }).catch(error => { readiness.endSelected(kind); throw error; })
          .finally(() => { selectedStartups.delete(kind); });
        selectedStartups.set(kind, startup);
      }
      await startup;
      return;
    }
    if (!isApi(kind) || delegate?.profile(kind) !== undefined || apiRuntime !== undefined ||
        options.configuredApiRuntime === undefined) return;
    apiStartup ??= options.configuredApiRuntime().then(async (installed) => {
      if (closed) { await installed.close(); throw new Error("PROJECT_RUNTIME_CLOSED"); }
      apiRuntime = installed;
      readiness.attachApi(installed.readiness);
    }).finally(() => { apiStartup = undefined; });
    await apiStartup;
  }, options.scheduleTimeout, options.startupTimeoutMs?.());
  if (options.selectedRuntime !== undefined) {
    // A desktop can reconnect to a long-lived service. Cold providers already
    // discover current installations on first use, including during service startup.
    readiness.recheckInstalled = async () => {
      if (!options.installedUpdates || stopObservations) return;
      const kinds = [...selected.keys()].filter(kind => isInstalledCli(kind) && !selectedStartups.has(kind));
      await Promise.all(kinds.map(kind => readiness.refreshKind(kind)));
    };
    readiness.refreshSelectedKind = async (kind, current) => {
      // A startup already in flight predates this retry; wait for it before making a fresh observation.
      await selectedStartups.get(kind)?.catch(() => undefined);
      if (!current()) throw new Error("PROJECT_RUNTIME_STARTUP_TIMEOUT");
      const installed = selected.get(kind);
      if (isInstalledCli(kind) && installed !== undefined && localInstalledReady(kind, installed) && options.installedUpdates !== undefined) {
        if (await refreshInstalled(kind) !== "unavailable") return;
        if (!current()) throw new Error("PROJECT_RUNTIME_STARTUP_TIMEOUT");
      }
      if (installed !== undefined) { retained.add(installed); selected.delete(kind); readiness.detachSelected(kind); }
      await readiness.ensureReady!(kind);
    };
    readiness.refreshSelected = async () => {
      await Promise.all(initialObservations.map(async ({ runtimeKind }) => {
        const installed = selected.get(runtimeKind);
        if (isInstalledCli(runtimeKind) && installed !== undefined && localInstalledReady(runtimeKind, installed) && options.installedUpdates !== undefined) {
          // Register the per-provider operation before Settings starts its concurrent
          // model reads. Unrelated providers and active sessions never wait on it.
          await readiness.refreshKind(runtimeKind).catch(() => undefined);
          return;
        }
        // An explicit refresh may update admission, while existing session objects keep their original runtime alive.
        if (installed !== undefined) { retained.add(installed); selected.delete(runtimeKind); readiness.detachSelected(runtimeKind); }
        await readiness.ensureReady!(runtimeKind).catch(() => undefined);
      }));
    };
  }
  const sessions: PersistentCodingAgentSessionFactory = {

    /** Open through the selected API or attached runtime factory; absence is an explicit startup failure. */
    open(config) {
      const factory = selected.get(config.profile.runtimeKind)?.sessions ?? (isApi(config.profile.runtimeKind) && apiRuntime !== undefined
        ? apiRuntime.sessions : delegate?.sessions);
      if (factory === undefined) {
        throw new PersistentCodingAgentSessionError(
          "PERSISTENT_ACP_RUNTIME_UNAVAILABLE",
        );
      }
      return factory.open(config);
    },
  };
  const runtime: InstalledAcpAgentRuntime = {
    backendId: ACP_RUNTIME_BACKEND_ID,
    /** Observe only admitted capabilities; this getter never probes providers. */
    get backend() {
      const routes = [...selected.values()].flatMap(runtime => runtime.backend === undefined ? [] : [runtime.backend]);
      return routes.length === 0 ? delegate?.backend : new CompositeAgentBackend({ backendId: ACP_RUNTIME_BACKEND_ID, routes });
    },
    readiness,
    sessions,

    /** Use only the exact selected provider, retaining legacy attached-runtime support. */
    profile(runtimeKind) {
      return selected.get(runtimeKind)?.profile(runtimeKind) ?? (isApi(runtimeKind) ? apiRuntime?.profile(runtimeKind) : undefined) ?? delegate?.profile(runtimeKind);
    },

    /** Report discovery as incomplete until the full installed runtime can exercise the exact capability. */
    async qualifyRemoteSharing(capabilityId) {
      for (const installed of selected.values()) {
        if ((await installed.backend?.capabilities() ?? []).some(value => value.capabilityId === capabilityId)) return installed.qualifyRemoteSharing(capabilityId);
      }
      return delegate === undefined
        ? {
            capabilityId,
            qualified: false,
            reasonCode: "REMOTE_SHARE_RUNTIME_DISCOVERING",
          }
        : delegate.qualifyRemoteSharing(capabilityId);
    },

    /** Require the full runtime before exposing a worker-role backend. */
    remoteWorkerBackend(backendId, allowedCapabilityIds) {
      const providers = [...selected.values()].filter(installed => installed.backend !== undefined);
      if (providers.length > 0) {
        const workers = providers.map(installed => installed.remoteWorkerBackend(backendId, allowedCapabilityIds));
        return Object.assign(new CompositeAgentBackend({ backendId, routes: workers }), {
          closeAll: async () => { await Promise.all(workers.map(worker => worker.closeAll())); },
        });
      }
      if (delegate === undefined) throw new Error("REMOTE_WORKER_RUNTIME_UNAVAILABLE");
      return delegate.remoteWorkerBackend(backendId, allowedCapabilityIds);
    },

    /** Queue an enrolled route during discovery or forward it to the attached runtime. */
    addRemoteRoute(route) {
      if (options.selectedRuntime !== undefined) {
        if (queuedRoutes.some(value => value.executionBackendId === route.executionBackendId)) throw new Error("ACP_REMOTE_ROUTE_DUPLICATE");
        queuedRoutes.push(route);
        for (const installed of selected.values()) installed.addRemoteRoute(route);
        readiness.remoteRoutes = queuedRoutes;
      } else if (delegate === undefined) {
        queuedRoutes.push(route);
      } else {
        delegate.addRemoteRoute(route);
      }
    },

    /** Remove the queued route, if present, and forward removal to the attached runtime. */
    async removeRemoteRoute(executionBackendId) {
      const queued = queuedRoutes.findIndex(
        (route) => route.executionBackendId === executionBackendId,
      );
      if (queued >= 0) queuedRoutes.splice(queued, 1);
      await Promise.all([...selected.values(), ...retained].map(installed => installed.removeRemoteRoute(executionBackendId)));
      await delegate?.removeRemoteRoute(executionBackendId);
    },

    /** Close startup waits, current delegates and session factories retained across explicit refreshes. */
    async close() {
      if (closed) return;
      closed = true;
      stopObservations = true;
      unsubscribeOllamaWait();
      ollamaWait?.close();
      readiness.close();
      await Promise.all([delegate?.close(), apiRuntime?.close(), ...[...selected.values(), ...retained].map(installed => installed.close())]);
    },
  };
  return {
    runtime,
    async ensureInstalledCurrent(kind) {
      if (!options.installedUpdates || !isInstalledCli(kind)) return false;
      const pending = readiness.ongoingRefresh(kind);
      // A failed background probe must not displace a still-usable installation.
      if (pending) await pending.catch(() => undefined);
      if (closed || stopObservations) throw new Error("PROJECT_RUNTIME_CLOSED");
      const previous = selected.get(kind);
      if (!previous) {
        // A previous refresh can lose its route while an installer is between versions.
        // A later turn can admit it again without requiring a manual Settings refresh.
        if (!pending && options.selectedRuntime) await readiness.ensureReady!(kind);
        return true;
      }
      if (!await retired(previous)) return pending !== undefined || previous !== selected.get(kind);

      const start = Date.now();
      let recovered = false;
      try {
        // Other projects may already have replaced this delegate during the file checks.
        if (selected.get(kind) === previous && !pending) await readiness.refreshKind(kind);
        const current = selected.get(kind);
        if (!current || !localInstalledReady(kind, current) || await retired(current)) {
          throw new Error("PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
        }
        recovered = true;
        return true;
      } finally {
        void options.installedUpdates.diagnostics?.record({
          severity: recovered ? "info" : "warning", subsystem: "runtime",
          code: recovered ? "INSTALLED_CLI_RETIRED_RECOVERED" : "INSTALLED_CLI_RETIRED_UNAVAILABLE",
          stage: kind, processId: process.pid, outcome: recovered ? "succeeded" : "failed", durationMs: Date.now() - start,
        }).catch(() => undefined);
      }
    },
    stopStartup: () => { stopObservations = true; ollamaWait?.close(); readiness.close(); },
    failStartup: () => readiness.failStartup(),

    /** Attach the discovery result once, replay queued routes, and close an arriving runtime if shutdown already began. */
    async attach(installed) {
      if (delegate !== undefined) {
        throw new Error("ACP_DEFERRED_RUNTIME_ALREADY_ATTACHED");
      }
      if (closed) {
        await installed.close();
        return false;
      }
      for (const route of queuedRoutes.splice(0)) installed.addRemoteRoute(route);
      delegate = installed;
      readiness.attach(installed.readiness);
      return true;
    },
  };
}

/** Combines initial discovery observations with an optional early API runtime and bounded waits for a selected runtime kind. */
class DeferredCodingAgentReadiness implements CodingAgentReadinessPort {
  admissionFailed?: (kind: CodingAgentReadinessObservation["runtimeKind"], error: unknown) => unknown;
  #ollamaWaiting = false;

  /** Background server availability never becomes a foreground runtime-preparation wait. */
  waitingForServer(kind: CodingAgentReadinessObservation["runtimeKind"]): boolean { return kind === "ollama-local" && this.#ollamaWaiting; }

  setOllamaWaiting(waiting: boolean): void {
    if (this.#ollamaWaiting === waiting) return;
    this.#ollamaWaiting = waiting;
    this.#publish(this.#observations);
  }
  readonly #attempted = new Set<CodingAgentReadinessObservation["runtimeKind"]>();
  readonly #selected = new Map<CodingAgentReadinessObservation["runtimeKind"], CodingAgentReadinessPort>();
  readonly #loading = new Set<CodingAgentReadinessObservation["runtimeKind"]>();
  readonly #lazy: boolean;
  remoteRoutes: readonly InstalledRemoteAgentRoute[] = [];
  recheckInstalled?: () => Promise<void>;
  refreshSelected?: () => Promise<void>;
  refreshSelectedKind?: (kind: CodingAgentReadinessObservation["runtimeKind"], current: () => boolean) => Promise<void>;
  readonly #refreshClosures = new Set<() => void>();
  readonly #refreshOptions: {
    readonly scheduleTimeout?: (expire: () => void, milliseconds: number) => () => void;
    readonly startupTimeoutMs?: () => number;
  };
  readonly #kindRefreshes = new Map<CodingAgentReadinessObservation["runtimeKind"], Promise<readonly CodingAgentReadinessObservation[]>>();
  #delegate: CodingAgentReadinessPort | undefined;
  #api: CodingAgentReadinessPort | undefined;
  #closed = false;
  #startupFailed = false;
  readonly #pending = new Map<CodingAgentReadinessObservation["runtimeKind"], Promise<void>>();
  #observations: readonly CodingAgentReadinessObservation[];
  readonly #listeners = new Set<(
    observations: readonly CodingAgentReadinessObservation[],
    changedInstallation?: CodingAgentModelDiscoveryKind,
  ) => void | Promise<void>>();

  /** Detach initial observations from caller-owned data. */
  constructor(initial: readonly CodingAgentReadinessObservation[], lazy = false, options: {
    readonly scheduleTimeout?: (expire: () => void, milliseconds: number) => () => void;
    readonly startupTimeoutMs?: () => number;
  } = {}) {
    this.#lazy = lazy;
    this.#refreshOptions = options;
    this.#observations = structuredClone(lazy ? initial.map(value => ({ ...value, state: "unavailable" as const,
      reason: "backendUnavailable" as const, statusDetail: "Checked when this provider is used or Settings is refreshed." })) : initial);
  }

  /** Mark an exact provider as starting without giving idle providers a false discovery spinner. */
  beginSelected(kind: CodingAgentReadinessObservation["runtimeKind"]): void {
    this.#attempted.add(kind); this.#loading.add(kind); this.#publish(this.#observations);
  }

  /** Settle a failed selected factory; the waiting call retains its typed failure. */
  endSelected(kind: CodingAgentReadinessObservation["runtimeKind"]): void {
    this.#loading.delete(kind);
    // waitForRuntime publishes after its rejection retains the original factory cause.
    this.#observations = this.#observations.map(value => value.runtimeKind === kind
      ? { ...value, statusDetail: "Provider availability could not be checked." } : value);
  }

  /** Reset admission for an explicit refresh; active session instances retain their original authority. */
  detachSelected(kind: CodingAgentReadinessObservation["runtimeKind"]): void { this.#selected.delete(kind); }

  /** Install only the requested provider facts, leaving unrelated providers unprobed. */
  attachSelected(kind: CodingAgentReadinessObservation["runtimeKind"], source: CodingAgentReadinessPort): void {
    const replaced = kind === "codex-cli" && this.#selected.has(kind) && this.#selected.get(kind) !== source;
    this.#selected.set(kind, source);
    this.#loading.delete(kind);
    this.#publish(this.#observations, replaced ? kind : undefined);
  }

  /** Report active discovery across selected kinds, rather than using Codex as a proxy. */
  discovering(): boolean { return !this.#closed && (this.#lazy ? this.#loading.size > 0 : this.starting("codex-cli")); }

  /** Install the discovered readiness source and publish its current snapshot. */
  attach(delegate: CodingAgentReadinessPort): void {
    this.#delegate = delegate;
    this.#publish(delegate.snapshot());
  }

  /** Overlay early API readiness without waiting for discovery of unrelated installed agents. */
  attachApi(api: CodingAgentReadinessPort): void {
    this.#api = api;
    this.#publish(this.#observations);
  }

  /** Wake pending readiness checks so they fail with the closed-runtime cause. */
  close(): void {
    this.#closed = true;
    for (const settle of this.#refreshClosures) settle();
    this.#publish(this.#observations);
  }

  /** Replace provisional installation claims with a terminal backend failure when discovery cannot attach. */
  failStartup(): void {
    if (this.#closed || this.#delegate !== undefined) return;
    this.#startupFailed = true;
    this.#publish(this.#observations.map((observation) => ({
      ...observation,
      state: "unavailable" as const,
      reason: "backendUnavailable" as const,
    })));
  }

  /** Distinguish discovery in progress from an attached route, including early API attachment. */
  starting(kind: CodingAgentReadinessObservation["runtimeKind"]): boolean {
    if (this.#lazy) return !this.#closed && this.#loading.has(kind);
    const apiAttached = this.#api !== undefined && (kind === "custom-api" || kind === "openrouter-api" || kind === "nvidia-kimi-api");
    return !this.#closed && !this.#startupFailed && this.#delegate === undefined && !apiAttached;
  }

  ensureReady?: (kind: CodingAgentReadinessObservation["runtimeKind"]) => Promise<void>;

  /** Share one wait per kind, honor the startup budget, and preserve closed, login-required and unavailable outcomes. */
  waitForRuntime(kind: CodingAgentReadinessObservation["runtimeKind"], prepare: () => Promise<void>,
    schedule = (expire: () => void, milliseconds: number) => {
      const timer = setTimeout(expire, milliseconds); return () => clearTimeout(timer);
    }, timeoutMs = 120_000): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("PROJECT_RUNTIME_CLOSED"));
    const existing = this.#pending.get(kind);
    if (existing !== undefined) return existing;
    const run = new Promise<void>((resolve, reject) => {
      let finished = false;
      let cancelTimeout = () => {};
      const finish = (reason?: string) => {
        if (finished) return;
        finished = true; cancelTimeout(); this.#listeners.delete(check);
        if (reason === undefined) resolve(); else reject(new Error(reason));
      };
      const check = () => {
        if (this.#closed) return finish("PROJECT_RUNTIME_CLOSED");
        const observation = this.snapshot().find(value => value.runtimeKind === kind);
        if (observation?.state === "available" && !this.starting(kind)) return finish();
        if (!this.starting(kind)) finish(observation?.state === "loginRequired"
          ? "PROJECT_RUNTIME_NOT_AUTHENTICATED" : "PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
      };
      this.#listeners.add(check);
      cancelTimeout = schedule(() => finish("PROJECT_RUNTIME_STARTUP_TIMEOUT"), timeoutMs);
      void prepare().then(check, error => finish(error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message)
        ? error.message : "PROJECT_RUNTIME_PROVIDER_UNAVAILABLE"));
    }).catch(error => { throw this.admissionFailed?.(kind, error) ?? error; })
      .finally(() => { this.#pending.delete(kind); if (this.#lazy) this.#publish(this.#observations); });
    this.#pending.set(kind, run);
    return run;
  }

  /** Return detached observations, replacing API-kind placeholders with the early API runtime’s current facts. */
  snapshot(): readonly CodingAgentReadinessObservation[] {
    const api = this.#api?.snapshot().filter(value => value.runtimeKind === "custom-api" || value.runtimeKind === "openrouter-api" || value.runtimeKind === "nvidia-kimi-api") ?? [];
    if (this.#lazy) {
      const values = this.#observations.map(value => ({
        ...(this.#selected.get(value.runtimeKind)?.snapshot().find(item =>
          item.runtimeKind === value.runtimeKind && (item.executionBackendId === undefined || item.executionBackendId === ACP_RUNTIME_BACKEND_ID)) ?? value),
        ...(this.#loading.has(value.runtimeKind) ? { statusDetail: "Orchestra is checking this agent runtime." } : {}),
        ...(this.waitingForServer(value.runtimeKind) ? { statusDetail: "Waiting for Ollama" } : {}),
        discoveryState: this.#loading.has(value.runtimeKind) || this.waitingForServer(value.runtimeKind) ? "checking" as const
          : this.#attempted.has(value.runtimeKind) ? "checked" as const : "notChecked" as const,
      }));
      return structuredClone([...values, ...this.remoteRoutes.map(route => route.readiness)]);
    }
    return structuredClone([...this.#observations.filter(value => !api.some(ready => ready.runtimeKind === value.runtimeKind)), ...api]);
  }

  /** Refresh the attached discovery delegate when present, then return the merged snapshot. */
  async refresh(): Promise<readonly CodingAgentReadinessObservation[]> {
    if (this.#closed) throw new Error("PROJECT_RUNTIME_CLOSED");
    if (this.refreshSelected !== undefined) { await this.refreshSelected(); this.#publish(this.#observations); }
    if (this.#delegate !== undefined) {
      this.#publish(await this.#delegate.refresh());
    }
    return this.snapshot();
  }

  /** A new turn may join this provider's bounded refresh without starting discovery. */
  ongoingRefresh(kind: CodingAgentReadinessObservation["runtimeKind"]) { return this.#kindRefreshes.get(kind); }

  /** Recheck one explicitly retried provider; never use the full catalog refresh as a fallback. */
  refreshKind(kind: CodingAgentReadinessObservation["runtimeKind"]): Promise<readonly CodingAgentReadinessObservation[]> {
    if (this.#closed) return Promise.reject(new Error("PROJECT_RUNTIME_CLOSED"));
    const existing = this.#kindRefreshes.get(kind);
    if (existing !== undefined) return existing;
    let current = true;
    let cancelTimeout = () => {};
    let closed = () => {};
    const schedule = this.#refreshOptions.scheduleTimeout ?? ((expire: () => void, milliseconds: number) => {
      const timer = setTimeout(expire, milliseconds); return () => clearTimeout(timer);
    });
    const refresh = new Promise<readonly CodingAgentReadinessObservation[]>((resolve, reject) => {
      closed = () => { current = false; reject(new Error("PROJECT_RUNTIME_CLOSED")); };
      this.#refreshClosures.add(closed);
      cancelTimeout = schedule(() => { current = false; reject(new Error("PROJECT_RUNTIME_STARTUP_TIMEOUT")); },
        this.#refreshOptions.startupTimeoutMs?.() ?? 120_000);
      void (async () => {
        await this.#pending.get(kind)?.catch(() => undefined);
        if (!current) return;
        if (this.#closed) throw new Error("PROJECT_RUNTIME_CLOSED");
        if (this.refreshSelectedKind !== undefined) {
          await this.refreshSelectedKind(kind, () => current && !this.#closed);
          if (!current) return;
          this.#publish(this.#observations);
        } else {
          const source = this.#selected.get(kind) ??
            (["custom-api", "openrouter-api", "nvidia-kimi-api"].includes(kind) ? this.#api : undefined) ?? this.#delegate;
          if (source?.refreshKind === undefined) throw new Error("PROJECT_RUNTIME_SCOPED_REFRESH_UNAVAILABLE");
          const observations = await source.refreshKind(kind);
          if (!current) return;
          this.#publish([...this.#observations.filter(value => value.runtimeKind !== kind),
            ...observations.filter(value => value.runtimeKind === kind)]);
        }
        if (this.#closed) throw new Error("PROJECT_RUNTIME_CLOSED");
        resolve(this.snapshot());
      })().catch(reject);
    }).finally(() => {
      current = false; cancelTimeout(); this.#refreshClosures.delete(closed); this.#kindRefreshes.delete(kind);
    });
    this.#kindRefreshes.set(kind, refresh);
    return refresh;
  }

  /** Use the early API source for OpenRouter discovery; other supported catalogs come from the full delegate. */
  async refreshModels(runtimeKind: CodingAgentModelDiscoveryKind): Promise<readonly CodingAgentAdvertisedModel[]> {
    // A ready CLI remains usable during an update. Model discovery must join
    // that update before selecting its source, even if ensureReady is immediate.
    await this.#kindRefreshes.get(runtimeKind);
    if (this.#lazy) await this.ensureReady?.(runtimeKind);
    const current = () => this.#selected.get(runtimeKind) ?? (runtimeKind === "openrouter-api" && this.#api !== undefined ? this.#api : this.#delegate);
    // A scoped resume can also replace the CLI during a model read. Discard
    // the old response and retry once against the admitted replacement.
    for (let attempt = 0; attempt < 2; attempt++) {
      const source = current();
      if (this.#closed || source?.refreshModels === undefined) break;
      try {
        const models = await source.refreshModels(runtimeKind);
        if (!this.#closed && current() === source) return models;
      } catch (error) {
        if (current() === source) throw error;
      }
    }
    throw new Error("MODEL_DISCOVERY_UNAVAILABLE");
  }

  /** Register a local readiness listener and return its removal function. */
  subscribe(
    listener: (
      observations: readonly CodingAgentReadinessObservation[],
      changedInstallation?: CodingAgentModelDiscoveryKind,
    ) => void | Promise<void>,
  ): () => void {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Replace cached observations and notify local subscribers, ignoring rejected asynchronous listener results. */
  #publish(observations: readonly CodingAgentReadinessObservation[], changedInstallation?: CodingAgentModelDiscoveryKind): void {
    this.#observations = structuredClone(observations);
    const snapshot = this.snapshot();
    for (const listener of this.#listeners) {
      void Promise.resolve(listener(snapshot, changedInstallation)).catch(() => undefined);
    }
  }
}

export interface RemoteSharingQualificationResult {
  readonly capabilityId: string;
  readonly qualified: boolean;
  readonly reasonCode: string;
}

export type ManagedInstalledAcpAgentRuntimeOptions = Omit<
  ManagedAcpRuntimeHostOptions,
  "agent" | "cwd" | "workspaceAccess" | "externalAcpCli" | "installedVersion" | "installedFingerprint" | "installedConfigHome"
> & {
  /** Exact discovered versions belong to their own installed provider, never a shared adapter version. */
  readonly installedVersions?: Readonly<Partial<Record<CodingAgentReadinessObservation["runtimeKind"], string>>>;
  /** Injectable clock for bounded startup measurements. */
  readonly now?: () => number;
  /** Admit saved API routes immediately; do not discover unrelated installed agents or local models. */
  readonly configuredApiOnly?: boolean;
  /** When present, only these explicitly selected providers are admitted or probed. */
  readonly runtimeKinds?: readonly CodingAgentReadinessObservation["runtimeKind"][];
  readonly publicActivity?: AgentPublicActivityObserverPort;
  /** Acceptance may force an earlier safe boundary; production uses the fixed policy. */
  readonly taskWorkingSetRuntimePolicy?: TaskWorkingSetRuntimeSupervisorPolicy;
  readonly externalAcpClis?: readonly {
    readonly agent: "muse";
    readonly executable: string;
    readonly version: string;
    readonly arguments: readonly string[];
    readonly installedMuse?: CodingAgentProfile["installedMuse"];
  }[];
  /** Discovery truth for installed agents that could not be admitted as ACP routes. */
  readonly hostedRuntimeObservations?: readonly CodingAgentReadinessObservation[];
  /**
   * Owner-enrolled remote placements. Placement remains provider-neutral: the remote
   * endpoint exposes the same AgentBackend and provisions an opaque worker workspace
   * only when a real turn is dispatched.
   */
  readonly remoteRoutes?: readonly InstalledRemoteAgentRoute[];
  /** Worker-role attempt bridge environment, resolved only after signed provisioning. */
  readonly remoteWorkerEnvironment?: (
    attemptId: string,
  ) => Readonly<Record<string, string>>;
  /** Provider catalog supplies the selected OpenRouter model’s context and output limits. */
  readonly openRouterModels?: OpenRouterModelCatalog;
  readonly customModelBinding?: (profileId: string, modelId: string) => Promise<import("../../ports/index.js").CustomModelExecutionBinding | undefined>;
  readonly providerAdapterLauncher?: ProviderAdapterLauncherPort;
  readonly providerAdapterExecutable?: string;
  readonly providerCredentialBinding?: (
    providerProfileId: string,
    runtimeKind: "nvidia-kimi-api" | "openrouter-api" | "custom-api",
  ) => Promise<ProviderCredentialBinding | undefined>;
  /** ADR-496: observe the plan usage windows an agent's own account reports; never affects execution. */
  readonly onPlanUsage?: (runtimeKind: "claude-code-cli", report: import("../../domain/index.js").PlanUsageReport) => void;
  /** REQ-1/FR-COST-003: observe normalized provider usage at the ACP boundary; never affects execution. */
  readonly onUsage?: (observation: {
    readonly provider: import("../../domain/index.js").UsageProvider;
    readonly model: string;
    readonly binding: AgentTaskBinding;
    readonly turnId: string;
    /** Exact retained usage identity; repeated observation records it once. */
    readonly eventId?: string;
    readonly raw: unknown;
  }) => void;
  /** Human-owned settings are resolved for each new turn, without rebuilding provider discovery. */
  readonly providerRequestLimit?: () => Promise<number | null>;
  /** ADR-340: which requests that ceiling counts, from whether the token budget is on. */
  readonly providerRequestLimitScope?: () => Promise<"all" | "unreportedUsage">;
  readonly assertProjectBudget?: (binding: AgentTaskBinding) => Promise<void>;
};

export interface InstalledRemoteAgentRoute {
  readonly executionBackendId: string;
  readonly backend: AgentBackend;
  readonly readiness: CodingAgentReadinessObservation;

  provision(config: PersistentCodingAgentSessionConfig): Promise<{
    readonly cwd: string;
    readonly additionalWritableDirectories?: readonly string[];
    readonly release?: () => Promise<void>;
  }>;
}

/** Compose discovered installed-agent and Ollama routes, configured API profiles, attempt sessions and enrolled remote placements behind one ACP runtime. */
export async function createManagedInstalledAcpAgentRuntime(
  options: ManagedInstalledAcpAgentRuntimeOptions,
): Promise<InstalledAcpAgentRuntime> {
  const {
    claudeCodeExecutable,
    codexExecutable,
    installedVersions,
    githubCopilotCli,
    externalAcpClis = [],
    hostedRuntimeObservations = [],
    remoteRoutes = [],
    remoteWorkerEnvironment: _remoteWorkerEnvironment,
    openRouterModels = new OpenRouterModelCatalog(),
    providerAdapterLauncher,
    providerAdapterExecutable,
    providerCredentialBinding,
    configuredApiOnly = false,
    runtimeKinds,
    ...hostOptions
  } = options;
  const selectedKind = (kind: CodingAgentReadinessObservation["runtimeKind"]) => runtimeKinds === undefined
    ? !configuredApiOnly || ["custom-api", "openrouter-api", "nvidia-kimi-api"].includes(kind) : runtimeKinds.includes(kind);
  const leases: ManagedAcpRuntimeHostLease[] = [];
  const modelClients = new Map<CodingAgentModelDiscoveryKind, AcpRuntimeHostClientPort>();
  const routes: AgentBackend[] = [];
  const managedProfiles = new Map<
    CodingAgentReadinessObservation["runtimeKind"],
    CodingAgentProfile
  >();
  const workerRoutes: ManagedRemoteWorkerRoute[] = [];
  const workerBackends = new Set<ManagedRemoteWorkerAgentBackend>();
  const apiProvidersConfigured =
    providerAdapterLauncher !== undefined &&
    providerAdapterExecutable !== undefined &&
    providerCredentialBinding !== undefined;
  if (selectedKind("custom-api") && options.customModelBinding !== undefined) managedProfiles.set("custom-api", createCustomModelApiProfile({
    program: options.nodeExecutable, packageOrBinaryVersion: "custom-openai-v1",
    configurationDigest: createHash("sha256").update("custom-openai-v1").digest("hex"),
  }));
  if (apiProvidersConfigured) {
    if (selectedKind("openrouter-api")) managedProfiles.set("openrouter-api", createOpenRouterApiProfile({
      program: providerAdapterExecutable, packageOrBinaryVersion: "openrouter-api-v1",
      configurationDigest: createHash("sha256").update("openrouter-api-v1").digest("hex"),
    }));
    if (selectedKind("nvidia-kimi-api")) managedProfiles.set("nvidia-kimi-api", createNvidiaKimiApiProfile({
      program: providerAdapterExecutable,
      packageOrBinaryVersion: "nvidia-openai-compatible-v1",
      configurationDigest: createHash("sha256")
        .update(JSON.stringify({
          adapter: "nvidia-openai-compatible-v1",
          model: NVIDIA_KIMI_MODEL,
          endpoint: "https://integrate.api.nvidia.com/v1/chat/completions",
        }), "utf8")
        .digest("hex"),
      configuredModel: NVIDIA_KIMI_MODEL,
    }));
  }
  const ollamaModels = new OllamaLocalModelCatalog({
    dataRoot: options.dataRoot,
    nodeExecutable: options.nodeExecutable,
  });
  const ollamaSnapshot = selectedKind("ollama-local") ? await ollamaModels.refresh() : ollamaModels.snapshot();
  // Discovery hosts inspect capabilities in separate read-only workspaces; real Task hosts are created by the session factory.
  const discoveryTasks: Promise<void>[] = [];
  for (const [agent, runtimeKind, executable] of [
    ["codex", "codex-cli", codexExecutable],
    ["claude", "claude-code-cli", claudeCodeExecutable],
  ] as const) {
    // ADR-416: Codex and Claude run only the installed program discovery admitted; without one nothing starts.
    if (!selectedKind(runtimeKind) || executable === undefined) continue;
    discoveryTasks.push((async () => {
      try {
        const lease = await new ManagedAcpRuntimeHostSupervisor({
          ...hostOptions,
          agent,
          ...(agent === "codex" ? { codexExecutable: executable } : { claudeCodeExecutable: executable }),
          ...(installedVersions?.[runtimeKind] === undefined ? {} : { installedVersion: installedVersions[runtimeKind] }),
          dataRoot: join(options.dataRoot, "acp-runtime", "discovery", agent),
          cwd: join(options.dataRoot, "acp-runtime", "discovery", agent, "workspace"),
          workspaceAccess: "readOnly",
        }).discover();
        leases.push(lease);
        modelClients.set(runtimeKind, lease.client);
        const route = createRoute(lease.client, agent, "readOnly");
        routes.push(route);
        managedProfiles.set(runtimeKind, await managedHostedProfile(route, agent, executable, [], installedVersions?.[runtimeKind]));
        workerRoutes.push(createManagedWorkerRoute({
          discovery: route,
          options,
          agent,
        }));
      } catch {
        await options.diagnostics
        ?.record({
          severity: "warning",
          code: "ACP_MANAGED_RUNTIME_UNAVAILABLE",
          subsystem: "runtime",
          stage: `managedAcpRuntime:${agent}`,
          processId: process.pid,
          retryable: true,
          outcome: "degraded",
        })
          .catch(() => undefined);
      }
    })());
  }
  if (selectedKind("github-copilot-cli") && githubCopilotCli !== undefined) {
    discoveryTasks.push((async () => {
      try {
        const lease = await new ManagedAcpRuntimeHostSupervisor({
          ...hostOptions,
          agent: "copilot",
          githubCopilotCli,
          dataRoot: join(
            options.dataRoot,
            "acp-runtime",
            "discovery",
            "copilot",
          ),
          cwd: join(
            options.dataRoot,
            "acp-runtime",
            "discovery",
            "copilot",
            "workspace",
          ),
          workspaceAccess: "readOnly",
        }).discover();
        leases.push(lease);
        modelClients.set("github-copilot-cli", lease.client);
        const route = createRoute(lease.client, "copilot", "readOnly");
        routes.push(route);
        managedProfiles.set(
          "github-copilot-cli",
          await managedHostedProfile(
            route,
            "copilot",
            githubCopilotCli.executable,
            [],
            githubCopilotCli.version,
          ),
        );
        workerRoutes.push(createManagedWorkerRoute({
          discovery: route,
          options,
          agent: "copilot",
          githubCopilotCli,
        }));
      } catch {
        await options.diagnostics
        ?.record({
          severity: "warning",
          code: "ACP_MANAGED_RUNTIME_UNAVAILABLE",
          subsystem: "runtime",
          stage: "managedAcpRuntime:copilot",
          processId: process.pid,
          retryable: true,
          outcome: "degraded",
        })
          .catch(() => undefined);
      }
    })());
  }
  for (const externalAcpCli of externalAcpClis) {
    if (!selectedKind("muse-code-cli")) continue;
    discoveryTasks.push((async () => {
      try {
        const lease = await new ManagedAcpRuntimeHostSupervisor({
          ...hostOptions,
          agent: externalAcpCli.agent,
          externalAcpCli,
          ...(externalAcpCli.installedMuse === undefined ? {} : {
            installedFingerprint: externalAcpCli.installedMuse.sha256,
            ...(externalAcpCli.installedMuse.configHome === undefined ? {} : { installedConfigHome: externalAcpCli.installedMuse.configHome }),
          }),
          dataRoot: join(
            options.dataRoot,
            "acp-runtime",
            "discovery",
            externalAcpCli.agent,
          ),
          cwd: join(
            options.dataRoot,
            "acp-runtime",
            "discovery",
            externalAcpCli.agent,
            "workspace",
          ),
          workspaceAccess: "readOnly",
        }).discover();
        leases.push(lease);
        modelClients.set("muse-code-cli", lease.client);
        const route = createRoute(
          lease.client,
          externalAcpCli.agent,
          "readOnly",
        );
        routes.push(route);
        managedProfiles.set(
          "muse-code-cli",
          await managedHostedProfile(
            route,
            externalAcpCli.agent,
            externalAcpCli.executable,
            externalAcpCli.arguments,
            externalAcpCli.version,
            externalAcpCli.installedMuse,
          ),
        );
        workerRoutes.push(createManagedWorkerRoute({
          discovery: route,
          options,
          agent: externalAcpCli.agent,
          externalAcpCli,
        }));
      } catch {
        await options.diagnostics
        ?.record({
          severity: "warning",
          code: "ACP_MANAGED_RUNTIME_UNAVAILABLE",
          subsystem: "runtime",
          stage: `managedAcpRuntime:${externalAcpCli.agent}`,
          processId: process.pid,
          retryable: true,
          outcome: "degraded",
        })
          .catch(() => undefined);
      }
    })());
  }
  for (const localModel of selectedKind("ollama-local") ? ollamaSnapshot.admitted : []) {
    discoveryTasks.push((async () => {
      try {
        const instance = createHash("sha256")
          .update(localModel.modelId, "utf8")
          .digest("hex")
          .slice(0, 24);
        const lease = await new ManagedAcpRuntimeHostSupervisor({
          ...hostOptions,
          agent: "ollama",
          dataRoot: join(
            options.dataRoot,
            "acp-runtime",
            "discovery",
            "ollama",
            instance,
          ),
          cwd: join(
            options.dataRoot,
            "acp-runtime",
            "discovery",
            "ollama",
            instance,
            "workspace",
          ),
          workspaceAccess: "readOnly",
          configuredModel: localModel.modelId,
          ollama: {
            modelId: localModel.modelId,
            baseUrl: localModel.baseUrl,
            contextWindowTokens: localModel.contextWindowTokens,
            imageInput: localModel.imageInput,
          },
        }).discover();
        leases.push(lease);
        const route = createRoute(
          lease.client,
          "ollama",
          "readOnly",
          localModel.modelId,
          undefined,
          undefined,
          localModel,
        );
        routes.push(route);
        workerRoutes.push(createManagedWorkerRoute({
          discovery: route,
          options,
          agent: "ollama",
          configuredModel: localModel.modelId,
          localModel,
        }));
      } catch {
        await options.diagnostics
        ?.record({
          severity: "warning",
          code: "ACP_MANAGED_RUNTIME_UNAVAILABLE",
          subsystem: "runtime",
          stage: "managedAcpRuntime:ollama",
          processId: process.pid,
          retryable: true,
          outcome: "degraded",
        })
          .catch(() => undefined);
      }
    })());
  }
  await Promise.all(discoveryTasks);
  if (
    routes.length === 0 &&
    remoteRoutes.length === 0 &&
    !apiProvidersConfigured &&
    options.customModelBinding === undefined
  ) {
    return unavailableInstalledRuntime(
      "backendUnavailable",
      ollamaModels,
      hostedRuntimeObservations,
      selectedKind("ollama-local"),
    );
  }
  const backend = routes.length === 0
    ? undefined
    : new CompositeAgentBackend({
      backendId: ACP_RUNTIME_BACKEND_ID,
      routes,
    });
  const sessions = new ManagedAcpAttemptSessionFactory(
    { ...options, openRouterModels },
    ollamaModels,
    remoteRoutes,
  );
  const localReadiness = new AcpCodingAgentReadiness(
    backend,
    "backendNotConfigured",
    ollamaModels,
    [
      ...(codexExecutable === undefined ? [] : ["codex-cli" as const]),
      ...(claudeCodeExecutable === undefined ? [] : ["claude-code-cli" as const]),
      ...(githubCopilotCli === undefined ? [] : ["github-copilot-cli" as const]),
      ...externalAcpClis.map(() => "muse-code-cli" as const),
    ],
    hostedRuntimeObservations,
    async (runtimeKind) => {
      if (runtimeKind === "openrouter-api") return openRouterModels.refresh();
      const client = modelClients.get(runtimeKind);
      if (client === undefined) throw new Error("MODEL_DISCOVERY_UNAVAILABLE");
      return (await client.request<{ readonly models: readonly CodingAgentAdvertisedModel[] }>("models.list", {})).models;
    },
    selectedKind("ollama-local"),
  );
  // These observations describe configured adapter routes. Attempt startup still resolves the selected profile’s credential and model.
  let providerAwareReadiness: CodingAgentReadinessPort = apiProvidersConfigured && selectedKind("nvidia-kimi-api")
    ? new ProviderConfiguredCodingAgentReadiness(localReadiness, {
        runtimeKind: "nvidia-kimi-api",
        executionBackendId: ACP_RUNTIME_BACKEND_ID,
        connectionMode: "managedRuntime",
        displayName: "ACP · NVIDIA Kimi K3 API",
        state: "available",
        reason: "authenticated",
        version: "nvidia-openai-compatible-v1",
        configuredModel: NVIDIA_KIMI_MODEL,
      })
    : localReadiness;
  if (apiProvidersConfigured && selectedKind("openrouter-api")) providerAwareReadiness = new ProviderConfiguredCodingAgentReadiness(providerAwareReadiness, {
    runtimeKind: "openrouter-api", executionBackendId: ACP_RUNTIME_BACKEND_ID,
    connectionMode: "managedRuntime", displayName: "OpenRouter", state: "available",
    reason: "authenticated", version: "openrouter-api-v1",
  });
  if (selectedKind("custom-api") && options.customModelBinding !== undefined) providerAwareReadiness = new ProviderConfiguredCodingAgentReadiness(providerAwareReadiness, {
    runtimeKind: "custom-api", executionBackendId: ACP_RUNTIME_BACKEND_ID, connectionMode: "managedRuntime",
    displayName: "OpenAI-compatible", state: "available", reason: "authenticated", version: "custom-openai-v1",
  });
  const readiness = new InstalledRemoteAwareReadiness(
    providerAwareReadiness,
    remoteRoutes,
  );
  return {
    backendId: ACP_RUNTIME_BACKEND_ID,
    ...(backend === undefined ? {} : { backend }),
    readiness,
    sessions,

    /** Return the exact admitted hosted/API profile or the Ollama catalog’s current profile. */
    profile(runtimeKind) {
      return managedProfiles.get(runtimeKind) ?? (runtimeKind === "ollama-local"
        ? ollamaModels.profile()
          : undefined);
    },

    /** Exercise one advertised local capability through a temporary worker backend and release that backend afterward. */
    async qualifyRemoteSharing(capabilityId) {

      const capability = (await backend?.capabilities() ?? []).find(
        (candidate) =>
          candidate.capabilityId === capabilityId &&
          candidate.readiness !== "unavailable",
      );
      if (capability === undefined) {
        return {
          capabilityId,
          qualified: false,
          reasonCode: "REMOTE_SHARE_CAPABILITY_UNAVAILABLE",
        };
      }
      const qualificationBackend = new ManagedRemoteWorkerAgentBackend({
        backendId: `remote-qualification:${createHash("sha256").update(capabilityId).digest("hex").slice(0, 24)}`,
        routes: workerRoutes,
        allowedCapabilityIds: [capabilityId],
      });
      try {
        return await qualifyRemoteSharingCapability({
          backend: qualificationBackend,
          capability,
          dataRoot: options.dataRoot,
          ...(options.limits === undefined ? {} : { timeoutMs: limitAmount(options.limits, "remoteQualificationMinutes") }),
        });
      } finally {
        await qualificationBackend.closeAll().catch(() => undefined);
      }
    },

    /** Create an allow-listed worker backend and retain it for runtime shutdown. */
    remoteWorkerBackend(backendId, allowedCapabilityIds) {
      const backend = new ManagedRemoteWorkerAgentBackend({
        backendId,
        routes: workerRoutes,
        allowedCapabilityIds,
      });
      workerBackends.add(backend);
      return backend;
    },

    /** Add the same exact remote route to session routing and readiness projections. */
    addRemoteRoute(route) {
      sessions.addRemoteRoute(route);
      readiness.addRemoteRoute(route);
    },

    /** Stop advertising the route before closing sessions attached to it. */
    async removeRemoteRoute(executionBackendId) {
      readiness.removeRemoteRoute(executionBackendId);
      await sessions.removeRemoteRoute(executionBackendId);
    },

    /** Drain attempt sessions, worker backends and discovery host leases. */
    async close() {
      await sessions.close();
      await Promise.allSettled(
        [...workerBackends].map((backend) => backend.closeAll()),
      );
      workerBackends.clear();
      await Promise.allSettled(leases.map((lease) => lease.close()));
    },
  };
}

/** Poll readiness within the configured attempt budget, requiring the selected runtime kind when supplied. */
export async function waitForManagedAcpReadiness(
  readiness: CodingAgentReadinessPort,
  options: {
    readonly attempts?: number;
    readonly delayMs?: number;
    readonly sleep?: (milliseconds: number) => Promise<void>;
    readonly requiredRuntimeKind?: CodingAgentReadinessObservation["runtimeKind"];
  } = {},
): Promise<readonly CodingAgentReadinessObservation[]> {
  const attempts = options.attempts ?? 120;
  const delayMs = options.delayMs ?? 250;
  const sleep =
    options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  let observations = readiness.snapshot();
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    observations = await readiness.refresh();
    if (
      observations.some(
        ({ runtimeKind, state }) =>
          state === "available" &&
          (options.requiredRuntimeKind === undefined ||
            runtimeKind === options.requiredRuntimeKind),
      )
    ) {
      return observations;
    }
    if (attempt < attempts) await sleep(delayMs);
  }
  throw new Error("ACP_RUNTIME_PROTOCOL_NOT_READY");
}

const REMOTE_SHARING_QUALIFICATION_TIMEOUT_MS = 15 * 60 * 1_000;
/** ADR-327: the person may set the qualification window (15 minutes by default) up to this. */
const MAX_REMOTE_SHARING_QUALIFICATION_TIMEOUT_MS = ADJUSTABLE_LIMITS.remoteQualificationMinutes.maximum * 60 * 1_000;
const REMOTE_SHARING_QUALIFICATION_PROJECT_ID = "remote-sharing-qualification";
const REMOTE_SHARING_QUALIFICATION_RESPONSE = Object.freeze({
  orchestraRemoteSharing: "qualified",
});

/** Run a bounded read-only qualification through the exact worker capability, requiring a completed exact JSON reply and no tool, approval or artifact events. */
export async function qualifyRemoteSharingCapability(input: {
  readonly backend: AgentBackend;
  readonly capability: AgentCapability;
  readonly dataRoot: string;
  /** The human-set qualification window (ADR-327); tests narrow it. */
  readonly timeoutMs?: number;
}): Promise<RemoteSharingQualificationResult> {
  const timeoutMs = input.timeoutMs ?? REMOTE_SHARING_QUALIFICATION_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_REMOTE_SHARING_QUALIFICATION_TIMEOUT_MS
  ) {
    throw new Error("REMOTE_SHARE_QUALIFICATION_TIMEOUT_INVALID");
  }
  const qualificationId = randomUUID();
  const workspace = join(
    input.dataRoot,
    "remote-execution",
    "qualification-workspaces",
    createHash("sha256")
      .update(input.capability.capabilityId, "utf8")
      .digest("hex")
      .slice(0, 32),
  );
  await mkdir(workspace, { recursive: true });
  const initial = await captureWorkspaceSnapshotEvidence(workspace);
  const attemptId = `remote-sharing-qualification:${qualificationId}`;
  const contextReceiptId = `remote-sharing-context:${qualificationId}`;
  const manifestDraft = {
    schemaVersion: AGENT_TASK_MANIFEST_VERSION,
    manifestId: `remote-sharing-manifest:${qualificationId}`,
    objective: "Confirm this exact agent runtime can execute through Orchestra's remote worker backend.",
    acceptanceCriteria: ["Return the exact structured qualification response without using tools."],
    contextReceiptId,
    workspace: {
      repository: "orchestra-remote-sharing-qualification",
      executionRoot: workspace,
      worktreePath: workspace,
      attemptId,
      fence: 1,
      branch: `qualification/${qualificationId}`,
      baseSha: initial.digest,
      initialHead: initial.digest,
      readPaths: [workspace],
      writePaths: [],
    },
    allowedActions: ["workspaceRead"],
    requiredChecks: [],
    budgets: {
      wallClockMs: timeoutMs,
      maxOutputBytes: 64 * 1024,
      maxArtifactBytes: 1,
    },
    expectedEvidence: { workspaceChange: false, artifactKinds: [] },
  } as const;
  const manifest = {
    ...manifestDraft,
    manifestDigest: contentDigest(JSON.stringify(manifestDraft)),
  };
  const instruction = [
    "This is an Orchestra remote-sharing qualification, not project work.",
    "Do not inspect files, call tools, ask questions, or modify anything.",
    "Return only this exact JSON value and then stop:",
    JSON.stringify(REMOTE_SHARING_QUALIFICATION_RESPONSE),
  ].join("\n");
  const receipt = {
    contextReceiptId,
    correlationId: `remote-sharing-correlation:${qualificationId}`,
    causationId: `remote-sharing-cause:${qualificationId}`,
  };
  const request: AgentTaskRequest = {
    requestId: `remote-sharing-request:${qualificationId}`,
    idempotencyKey: `remote-sharing:${qualificationId}`,
    capabilityId: input.capability.capabilityId,
    binding: {
      tenantId: "local",
      projectId: REMOTE_SHARING_QUALIFICATION_PROJECT_ID,
      taskId: `remote-sharing-task:${qualificationId}`,
      attemptId,
      workReceiptId: `remote-sharing-receipt:${qualificationId}`,
    },
    receipt,
    manifest,
    instruction,
    instructionDigest: contentDigest(instruction),
    responseVisibility: "structuredProtocol",
  };
  let sessionId: string | undefined;
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const health = await input.backend.health();
    if (health.status !== "ready") {
      return failure("REMOTE_SHARE_BACKEND_NOT_READY");
    }
    const advertised = await input.backend.capabilities();
    if (
      advertised.length !== 1 ||
      advertised[0]!.capabilityId !== input.capability.capabilityId
    ) {
      return failure("REMOTE_SHARE_CAPABILITY_SCOPE_MISMATCH");
    }
    const session = await input.backend.start(request);
    sessionId = session.sessionId;
    const timeoutMarker = Symbol("remote-sharing-qualification-timeout");
    const timeout = new Promise<typeof timeoutMarker>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(timeoutMarker);
        void input.backend.cancel(session.sessionId).catch(() => undefined);
      }, timeoutMs);
    });
    const messageChunks = new Map<string, string[]>();
    const messageOrder: string[] = [];
    const ungrouped: string[] = [];
    let completed = false;
    let disallowedActivity = false;
    const events = input.backend.events(session.sessionId)[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await Promise.race([events.next(), timeout]);
        if (next === timeoutMarker) {
          return failure("REMOTE_SHARE_QUALIFICATION_TIMEOUT");
        }
        if (next.done) break;
        const event = next.value;
        if (event.type === "MessageDelta") {
          appendMessage(event, messageChunks, messageOrder, ungrouped);
        } else if (
          event.type === "ToolStarted" ||
          event.type === "ApprovalRequested" ||
          event.type === "ArtifactProduced"
        ) {
          disallowedActivity = true;
        } else if (event.type === "TaskFailed") {
          return failure(timedOut
            ? "REMOTE_SHARE_QUALIFICATION_TIMEOUT"
            : "REMOTE_SHARE_AGENT_TURN_FAILED");
        } else if (event.type === "TaskCompleted") {
          completed = true;
        }
      }
    } finally {
      const release = events.return?.();
      if (timedOut) {
        void release?.catch(() => undefined);
      } else {
        await release?.catch(() => undefined);
      }
    }
    if (timedOut) return failure("REMOTE_SHARE_QUALIFICATION_TIMEOUT");
    if (!completed) return failure("REMOTE_SHARE_AGENT_RESULT_MISSING");
    if (disallowedActivity) return failure("REMOTE_SHARE_QUALIFICATION_USED_TOOLS");
    const lastMessageId = messageOrder.at(-1);
    const finalMessage = lastMessageId === undefined
      ? ungrouped.join("")
      : messageChunks.get(lastMessageId)!.join("");
    if (!qualificationResponseMatches(finalMessage)) {
      return failure("REMOTE_SHARE_QUALIFICATION_RESPONSE_INVALID");
    }
    return {
      capabilityId: input.capability.capabilityId,
      qualified: true,
      reasonCode: "REMOTE_SHARE_QUALIFIED",
    };
  } catch (error) {
    return failure(
      error instanceof AgentBackendError
        ? `REMOTE_SHARE_BACKEND_${error.code}`
        : "REMOTE_SHARE_QUALIFICATION_FAILED",
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (sessionId !== undefined) {
      await input.backend.close(sessionId).catch(() => undefined);
    }
  }

  /** Keep qualification failure tied to the requested capability and a stable reason code. */
  function failure(reasonCode: string): RemoteSharingQualificationResult {
    return {
      capabilityId: input.capability.capabilityId,
      qualified: false,
      reasonCode,
    };
  }
}

/** Assemble qualification deltas by message ID while retaining a separate stream for adapters without message IDs. */
function appendMessage(
  event: Extract<AgentEvent, { readonly type: "MessageDelta" }>,
  chunks: Map<string, string[]>,
  order: string[],
  ungrouped: string[],
): void {
  if (event.messageId === undefined) {
    ungrouped.push(event.text);
    return;
  }
  let values = chunks.get(event.messageId);
  if (values === undefined) {
    values = [];
    chunks.set(event.messageId, values);
    order.push(event.messageId);
  }
  values.push(event.text);
}

/** Accept only the single-field qualification JSON object, with no extra keys. */
function qualificationResponseMatches(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) &&
      Object.keys(parsed).length === 1 &&
      (parsed as Record<string, unknown>)["orchestraRemoteSharing"] === "qualified";
  } catch {
    return false;
  }
}

/** Hash manifest/instruction text using the prefixed SHA-256 identity contract. */
function contentDigest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

/** Overlays one configured API route’s observation; exact profile credentials are resolved later for the requested attempt. */
class ProviderConfiguredCodingAgentReadiness implements CodingAgentReadinessPort {
  readonly #delegate: CodingAgentReadinessPort;
  readonly #observation: CodingAgentReadinessObservation;

  /** Retain the delegate and a detached configured-route observation. */
  constructor(
    delegate: CodingAgentReadinessPort,
    observation: CodingAgentReadinessObservation,
  ) {
    this.#delegate = delegate;
    this.#observation = structuredClone(observation);
  }

  /** Overlay the configured route on the delegate’s cached observations. */
  snapshot(): readonly CodingAgentReadinessObservation[] {
    return this.#withProviderObservation(this.#delegate.snapshot());
  }

  /** Refresh the delegate without discarding the configured API route. */
  async refresh(): Promise<readonly CodingAgentReadinessObservation[]> {
    return this.#withProviderObservation(await this.#delegate.refresh());
  }

  /** Forward provider-specific catalog discovery when the delegate supports it. */
  async refreshModels(runtimeKind: CodingAgentModelDiscoveryKind): Promise<readonly CodingAgentAdvertisedModel[]> {
    if (this.#delegate.refreshModels === undefined) throw new Error("MODEL_DISCOVERY_UNAVAILABLE");
    return this.#delegate.refreshModels(runtimeKind);
  }

  /** Overlay the configured route on delegated notifications; a delegate without subscriptions yields a no-op unsubscribe. */
  subscribe(
    listener: (
      observations: readonly CodingAgentReadinessObservation[],
    ) => void | Promise<void>,
  ): () => void {
    if (this.#delegate.subscribe === undefined) return () => undefined;
    return this.#delegate.subscribe((observations) =>
      listener(this.#withProviderObservation(observations))
    );
  }

  /** Replace only the matching runtime/backend/connection tuple, preserving unrelated local and remote routes. */
  #withProviderObservation(observations: readonly CodingAgentReadinessObservation[]): readonly CodingAgentReadinessObservation[] {
    // FR-RUNTIME-002/UI-120: this configured API route owns its readiness fact.
    // Replace its generic placeholder, never another runtime or remote route.
    return [
      ...observations.filter((entry) => entry.runtimeKind !== this.#observation.runtimeKind ||
        entry.executionBackendId !== this.#observation.executionBackendId ||
        entry.connectionMode !== this.#observation.connectionMode),
      structuredClone(this.#observation),
    ];
  }
}

/** Combines local readiness with owner-enrolled remote routes and their observed health/capabilities. */
class InstalledRemoteAwareReadiness implements CodingAgentReadinessPort {
  readonly #local: CodingAgentReadinessPort;
  readonly #routes: InstalledRemoteAgentRoute[];
  #remote: readonly CodingAgentReadinessObservation[];

  /** Copy enrolled routes and their initial readiness facts. */
  constructor(
    local: CodingAgentReadinessPort,
    routes: readonly InstalledRemoteAgentRoute[],
  ) {
    this.#local = local;
    this.#routes = [...routes];
    this.#remote = routes.map(({ readiness }) => structuredClone(readiness));
  }

  /** Reject duplicate backend IDs before appending a remote observation. */
  addRemoteRoute(route: InstalledRemoteAgentRoute): void {
    if (this.#routes.some(({ executionBackendId }) => executionBackendId === route.executionBackendId)) {
      throw new Error("REMOTE_EXECUTION_BACKEND_ID_DUPLICATE");
    }
    this.#routes.push(route);
    this.#remote = [...this.#remote, structuredClone(route.readiness)];
  }

  /** Remove the exact backend from both route lookup and cached readiness. */
  removeRemoteRoute(executionBackendId: string): void {
    const index = this.#routes.findIndex((route) =>
      route.executionBackendId === executionBackendId
    );
    if (index < 0) return;
    this.#routes.splice(index, 1);
    this.#remote = this.#remote.filter((observation) =>
      observation.executionBackendId !== executionBackendId
    );
  }

  /** Return detached local and remote readiness observations. */
  snapshot(): readonly CodingAgentReadinessObservation[] {
    return [
      ...this.#local.snapshot(),
      ...this.#remote,
    ].map((observation) => structuredClone(observation));
  }

  /** Keep model catalog refresh on the local provider-discovery port. */
  async refreshModels(runtimeKind: CodingAgentModelDiscoveryKind): Promise<readonly CodingAgentAdvertisedModel[]> {
    if (this.#local.refreshModels === undefined) throw new Error("MODEL_DISCOVERY_UNAVAILABLE");
    return this.#local.refreshModels(runtimeKind);
  }

  /** Refresh local state and each remote’s health/capabilities concurrently, requiring its selected model when specified. */
  async refresh(): Promise<readonly CodingAgentReadinessObservation[]> {
    const [local, remote] = await Promise.all([
      this.#local.refresh(),
      Promise.all(this.#routes.map(async (route) => {
        try {
          const [health, capabilities] = await Promise.all([
            route.backend.health(),
            route.backend.capabilities(),
          ]);
          const expectedModel = route.readiness.configuredModel;
          const available = health.status === "ready" && capabilities.some((capability) =>
            capability.readiness === "ready" &&
            (expectedModel === undefined || capability.modelId === expectedModel)
          );
          return {
            ...route.readiness,
            executionBackendId: route.executionBackendId,
            state: available ? "available" as const : "unavailable" as const,
            reason: available ? "authenticated" as const : "backendUnavailable" as const,
          };
        } catch {
          return {
            ...route.readiness,
            executionBackendId: route.executionBackendId,
            state: "unavailable" as const,
            reason: "backendUnavailable" as const,
          };
        }
      })),
    ]);
    this.#remote = remote;
    return [...local, ...remote].map((observation) => structuredClone(observation));
  }
}

/** Lazily provisions the enrolled worker workspace and wraps its persistent session, releasing provisioned custody on close. */
class ManagedRemoteAttemptSession implements PersistentCodingAgentSession {
  readonly runtimeKind: PersistentCodingAgentSessionConfig["profile"]["runtimeKind"];
  readonly #route: InstalledRemoteAgentRoute;
  readonly #meter: Pick<ManagedInstalledAcpAgentRuntimeOptions, "assertProjectBudget" | "onUsage">;
  readonly #config: PersistentCodingAgentSessionConfig;
  readonly #publicActivity: AgentPublicActivityObserverPort | undefined;
  readonly #workingSetPolicy: TaskWorkingSetRuntimeSupervisorPolicy;
  readonly #onClose: () => void;
  #delegate: PersistentCodingAgentSession | undefined;
  #initializing: Promise<PersistentCodingAgentSession> | undefined;
  #release: (() => Promise<void>) | undefined;
  #closed = false;

  /** Bind the exact remote route, attempt configuration, public observer and checkpoint policy. */
  constructor(
    route: InstalledRemoteAgentRoute,
    config: PersistentCodingAgentSessionConfig,
    publicActivity: AgentPublicActivityObserverPort | undefined,
    workingSetPolicy: TaskWorkingSetRuntimeSupervisorPolicy,
    onClose: () => void,
    meter: Pick<ManagedInstalledAcpAgentRuntimeOptions, "assertProjectBudget" | "onUsage">,
  ) {
    this.#meter = meter;
    this.#route = route;
    this.#config = config;
    this.#publicActivity = publicActivity;
    this.#workingSetPolicy = workingSetPolicy;
    this.#onClose = onClose;
    this.runtimeKind = config.profile.runtimeKind;
  }

  /** Expose the delegated provider session ID only after initialization. */
  get sessionId(): string | undefined {
    return this.#delegate?.sessionId;
  }

  /** Check remote health and model readiness without provisioning a worker workspace. */
  async prepare(): Promise<void> {
    if (this.#closed) throw new Error("Managed remote session is closed");
    const [health, capabilities] = await Promise.all([
      this.#route.backend.health(),
      this.#route.backend.capabilities(),
    ]);
    if (
      health.status !== "ready" ||
      !capabilities.some(({ readiness, modelId }) =>
        readiness === "ready" &&
        (this.#config.profile.target.configuredModel === "user-configured" ||
          modelId === this.#config.profile.target.configuredModel)
      )
    ) throw new PersistentCodingAgentSessionError("PERSISTENT_REMOTE_RUNTIME_UNAVAILABLE");
  }

  /** Initialize the bound remote session as needed and forward the turn. */
  async runTurn(turn: PersistentCodingAgentTurn): Promise<CodingAgentTurnCompletion> {
    return (await this.#session()).runTurn(turn);
  }

  /** Forward an addressed follow-up with its client message identity through the same remote session. */
  /** Attempt native steering only on the already-addressed delegate. */
  async trySteer(prompt: string, clientMessageId: string): Promise<boolean> {
    return await (await this.#session()).trySteer?.(prompt, clientMessageId) ?? false;
  }

  /** Forward an addressed follow-up with its client message identity through the same remote session. */
  async steer(prompt: string, clientMessageId: string): Promise<void> {
    await (await this.#session()).steer(prompt, clientMessageId);
  }

  /** Request continuity capture through the remote session’s checkpoint protocol. */
  async requestWorkingSetCheckpoint(
    reason:
      | "providerSessionReplacement"
      | "projectLeadHandover"
      | "agentRequested",
  ): Promise<"requested" | "deferred" | "notNeeded" | "alreadyPending"> {
    return (await this.#session()).requestWorkingSetCheckpoint(reason);
  }

  /** Forward interruption through the initialized remote session. */
  async interrupt(): Promise<void> {
    await (await this.#session()).interrupt();
  }

  /** Await initialization, close the provider session and release provisioned storage while preserving the first cleanup failure. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    let primaryError: unknown;
    try {
      await this.#initializing?.catch(() => undefined);
      await this.#delegate?.close();
    } catch (error) {
      primaryError = error;
    } finally {
      try {
        await this.#release?.();
      } catch (error) {
        primaryError ??= error;
      } finally {
        this.#onClose();
      }
    }
    if (primaryError !== undefined) throw primaryError;
  }

  /** Share initialization, including its failure, and reject access after closure. */
  #session(): Promise<PersistentCodingAgentSession> {
    if (this.#closed) throw new Error("Managed remote session is closed");
    this.#initializing ??= this.#initialize();
    return this.#initializing;
  }

  /** Replace origin filesystem grants with provisioned worker coordinates before opening the remote persistent-session adapter. */
  async #initialize(): Promise<PersistentCodingAgentSession> {
    try {
      const provisioned = await this.#route.provision(this.#config);
      this.#release = provisioned.release;
      const {
        additionalWritableDirectories: _originAdditionalWritableDirectories,
        additionalReadableDirectories: _originAdditionalReadableDirectories,
        ...baseConfig
      } = this.#config;
      const config: PersistentCodingAgentSessionConfig = {
        ...baseConfig,
        cwd: provisioned.cwd,
        executionBackendId: this.#route.executionBackendId,
        ...(provisioned.additionalWritableDirectories === undefined
          ? {}
          : { additionalWritableDirectories: provisioned.additionalWritableDirectories }),
      };
      this.#delegate = new AgentBackendPersistentSessionFactory({
        backendId: this.#route.executionBackendId,
        backend: this.#route.backend,
        originBudget: {
          ...(this.#meter.assertProjectBudget ? { check: this.#meter.assertProjectBudget } : {}),
          record: (event, model) => {
            if (event.costUsd == null && event.inputTokens == null && event.outputTokens == null &&
                event.cacheReadTokens == null && event.cacheWriteTokens == null && event.reasoningTokens == null) return;
            const binding = event.binding;
            const eventId = createHash("sha256").update(JSON.stringify([this.#route.executionBackendId,
              binding.tenantId, binding.projectId, binding.taskId, binding.attemptId, binding.workReceiptId,
              event.inputId, event.eventId])).digest("hex");
            this.#meter.onUsage?.({
              provider: runtimeAgent(this.runtimeKind), model: model ?? config.profile.target.configuredModel,
              binding, turnId: event.inputId, eventId: `remote-usage:${eventId}`,
              raw: { inputTokens: event.inputTokens, outputTokens: event.outputTokens, cacheReadTokens: event.cacheReadTokens,
                cacheWriteTokens: event.cacheWriteTokens, reasoningTokens: event.reasoningTokens,
                costUsd: event.costUsd, costProvenance: event.costProvenance, totalDurationMs: event.totalDurationMs,
                loadDurationMs: event.loadDurationMs, promptEvalDurationMs: event.promptEvalDurationMs, evalDurationMs: event.evalDurationMs },
            });
          },
        },
        workingSetPolicy: this.#workingSetPolicy,
        // ADR-395: the worker keys its conversation by the attempt, so a retry starts a new one and gets the complete prompt.
        conversationPerAttempt: true,
        ...(this.#publicActivity === undefined ? {} : { publicActivity: this.#publicActivity }),
      }).open(config);
      return this.#delegate;
    } catch (error) {
      throw error instanceof PersistentCodingAgentSessionError
        ? error
        : new PersistentCodingAgentSessionError(
          "PERSISTENT_REMOTE_BACKEND_START_FAILED",
          error,
        );
    }
  }
}

/** Routes each persistent session to the exact local ACP or enrolled remote backend and tracks owned sessions for cleanup. */
class ManagedAcpAttemptSessionFactory
  implements PersistentCodingAgentSessionFactory
{
  readonly #options: ManagedInstalledAcpAgentRuntimeOptions;
  readonly #ollamaModels: OllamaLocalModelCatalog;
  readonly #remoteRoutes = new Map<string, InstalledRemoteAgentRoute>();
  readonly #sessions = new Set<PersistentCodingAgentSession>();
  readonly #remoteSessions = new Map<PersistentCodingAgentSession, string>();

  /** Bind local runtime dependencies and register the explicitly supplied remote routes. */
  constructor(
    options: ManagedInstalledAcpAgentRuntimeOptions,
    ollamaModels: OllamaLocalModelCatalog,
    remoteRoutes: readonly InstalledRemoteAgentRoute[],
  ) {
    this.#options = options;
    this.#ollamaModels = ollamaModels;
    for (const route of remoteRoutes) this.addRemoteRoute(route);
  }

  /** Require a unique backend ID for each enrolled remote placement. */
  addRemoteRoute(route: InstalledRemoteAgentRoute): void {
    if (this.#remoteRoutes.has(route.executionBackendId)) {
      throw new Error("REMOTE_EXECUTION_BACKEND_ID_DUPLICATE");
    }
    this.#remoteRoutes.set(route.executionBackendId, route);
  }

  /** Remove the route and close only sessions that used that backend. */
  async removeRemoteRoute(executionBackendId: string): Promise<void> {
    this.#remoteRoutes.delete(executionBackendId);
    const sessions = [...this.#remoteSessions.entries()]
      .filter(([, backendId]) => backendId === executionBackendId)
      .map(([session]) => session);
    for (const session of sessions) {
      this.#remoteSessions.delete(session);
      this.#sessions.delete(session);
    }
    await Promise.allSettled(sessions.map((session) => session.close()));
  }

  /** Validate backend and experimental-context eligibility, then construct a lazy session without substituting providers or models. */
  open(config: PersistentCodingAgentSessionConfig): PersistentCodingAgentSession {
    const migrated = config.executionBackendId === undefined
      ? { ...config, executionBackendId: ACP_RUNTIME_BACKEND_ID }
      : config;
    const remoteRoute = this.#remoteRoutes.get(migrated.executionBackendId!);
    if (
      migrated.experimentalContextManagement === true &&
      (migrated.executionBackendId !== ACP_RUNTIME_BACKEND_ID ||
        migrated.remoteExecution !== undefined ||
        migrated.profile.runtimeKind !== "codex-cli" ||
        migrated.profile.target.configuredModel !== "gpt-6-astra")
    ) {
      throw new PersistentCodingAgentSessionError("PERSISTENT_BACKEND_CONFIGURATION_INVALID");
    }
    if (
      remoteRoute === undefined &&
      migrated.executionBackendId !== ACP_RUNTIME_BACKEND_ID
    ) {
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_EXECUTION_BACKEND_ROUTE_INVALID",
      );
    }

    const removeSession = () => {
      this.#sessions.delete(session);
      this.#remoteSessions.delete(session);
    };
    const session = remoteRoute === undefined
      ? new ManagedAcpAttemptSession(
      this.#options,
      this.#ollamaModels,
      migrated,
      removeSession,
      )
      : new ManagedRemoteAttemptSession(
        remoteRoute,
        migrated,
        this.#options.publicActivity,
        this.#options.taskWorkingSetRuntimePolicy ??
          workingSetRuntimePolicy(this.#options.limits),
        removeSession,
        this.#options,
      );
    this.#sessions.add(session);
    if (remoteRoute !== undefined) {
      this.#remoteSessions.set(session, migrated.executionBackendId!);
    }
    return session;
  }

  /** Clear ownership indexes and attempt to close all tracked sessions. */
  async close(): Promise<void> {
    const sessions = [...this.#sessions];
    this.#sessions.clear();
    this.#remoteSessions.clear();
    await Promise.allSettled(sessions.map((session) => session.close()));
  }
}

/**
 * ADR-400: a helper agent a runtime starts may inherit its system instructions (Codex passes developer instructions on), so the
 * system channel also says whose they are. The prompt's own copy of the standing block never carries this line.
 */
const HELPER_AGENT_INSTRUCTIONS = "These standing instructions belong to the agent Orchestra started. A helper agent that agent starts reports back to it and never calls Orchestra's tools that report, delegate or change work.";

/** ADR-400: what the host's system channel holds: the standing block, then whose instructions they are. */
function systemChannelInstructions(standing: string): string {
  return `${standing}\n\n${HELPER_AGENT_INSTRUCTIONS}`;
}

/** ADR-400: leave out the exact standing block, on lines of its own, that the system channel holds; any other prompt stays as it is. */
function withoutHeldInstructions(prompt: string, standing: string): string {
  const start = prompt.startsWith(`${standing}\n`) ? 0 : prompt.indexOf(`\n${standing}\n`) + 1;
  if (start === 0 && !prompt.startsWith(`${standing}\n`)) return prompt;
  return `${prompt.slice(0, start)}${prompt.slice(start + standing.length).replace(/^\n+/u, "")}`;
}

/** Owns one lazy local ACP host and optional credential adapter, with separate execution and retained-conversation bindings. */
class ManagedAcpAttemptSession implements PersistentCodingAgentSession {
  readonly runtimeKind: PersistentCodingAgentSessionConfig["profile"]["runtimeKind"];
  readonly #options: ManagedInstalledAcpAgentRuntimeOptions;
  readonly #ollamaModels: OllamaLocalModelCatalog;
  readonly #config: PersistentCodingAgentSessionConfig;
  readonly #onClose: () => void;
  #initializing: Promise<PersistentCodingAgentSession> | undefined;
  #delegate: PersistentCodingAgentSession | undefined;
  /** ADR-400: the standing block the host confirmed its runtime holds in the system channel; turns leave it out. */
  #heldInstructions: string | undefined;
  #lease: ManagedAcpRuntimeHostLease | undefined;
  #providerAdapterLease: ProviderAdapterLease | undefined;
  #closed = false;

  /** Retain the exact profile, workspace, authority and model catalog for this session. */
  constructor(
    options: ManagedInstalledAcpAgentRuntimeOptions,
    ollamaModels: OllamaLocalModelCatalog,
    config: PersistentCodingAgentSessionConfig,
    onClose: () => void,
  ) {
    this.#options = options;
    this.#ollamaModels = ollamaModels;
    this.#config = config;
    this.#onClose = onClose;
    this.runtimeKind = config.profile.runtimeKind;
  }

  /** Read the persistent delegate’s session ID when available. */
  get sessionId(): string | undefined {
    return this.#delegate?.sessionId;
  }

  /** ADR-394: the native conversation the delegate's last turn ran in, when its backend names it. */
  get conversationIdentity(): string | undefined {
    return this.#delegate?.conversationIdentity;
  }

  /** Initialize and prepare the selected local runtime before a turn is sent. */
  async prepare(): Promise<void> {
    await this.#session();
  }

  /** Reuse the initialized persistent delegate for the next turn; ADR-400: without the standing block its system channel holds. */
  async runTurn(
    turn: PersistentCodingAgentTurn,
  ): Promise<CodingAgentTurnCompletion> {
    const session = await this.#session();
    const held = this.#heldInstructions;
    return session.runTurn(held === undefined ? turn : {
      ...turn,
      prompt: withoutHeldInstructions(turn.prompt, held),
      ...(turn.freshPrompt === undefined ? {} : { freshPrompt: withoutHeldInstructions(turn.freshPrompt, held) }),
    });
  }

  /** Send the addressed prompt and client message ID through the same persistent delegate. */
  /** Attempt native steering only on the already-addressed delegate. */
  async trySteer(prompt: string, clientMessageId: string): Promise<boolean> {
    return await (await this.#session()).trySteer?.(prompt, clientMessageId) ?? false;
  }

  /** Send the addressed prompt and client message ID through the same persistent delegate. */
  async steer(prompt: string, clientMessageId: string): Promise<void> {
    await (await this.#session()).steer(prompt, clientMessageId);
  }

  /** Forward the explicit continuity checkpoint reason to the persistent delegate. */
  async requestWorkingSetCheckpoint(
    reason:
      | "providerSessionReplacement"
      | "projectLeadHandover"
      | "agentRequested",
  ): Promise<"requested" | "deferred" | "notNeeded" | "alreadyPending"> {
    return (await this.#session()).requestWorkingSetCheckpoint(reason);
  }

  /** Forward interruption to the bound persistent delegate. */
  async interrupt(): Promise<void> {
    await (await this.#session()).interrupt();
  }

  /** Wait for initialization, close the delegate, then release runtime and credential leases while retaining the primary error. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    let primaryError: unknown;
    try {
      await this.#initializing?.catch(() => undefined);
      await this.#delegate?.close();
    } catch (error) {
      primaryError = error;
    } finally {
      const runtimeCleanup = await Promise.allSettled([
        this.#lease?.close(),
      ]);
      const providerCleanup = await Promise.allSettled([
        this.#providerAdapterLease?.close(),
      ]);
      const cleanup = [...runtimeCleanup, ...providerCleanup];
      this.#onClose();
      primaryError ??= cleanup.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      )?.reason;
    }
    if (primaryError !== undefined) throw primaryError;
  }

  /** Share a single initialization promise; a failed initialization is retained rather than silently retried inside this layer. */
  #session(): Promise<PersistentCodingAgentSession> {
    if (this.#closed) throw new Error("Managed ACP session is closed");
    this.#initializing ??= this.#initialize();
    return this.#initializing;
  }

  /** Resolve exact model/credential bindings, start a scoped ACP host, await selected-runtime readiness and prepare the persistent session. */
  async #initialize(): Promise<PersistentCodingAgentSession> {
    const authority = this.#config.authority;
    if (authority === undefined) {
      throw new Error("Managed ACP session authority is missing");
    }
    if (this.#config.readinessProbe === true &&
        (this.#config.role !== "consultant" || this.#config.sandbox !== "read-only" ||
         this.#config.includeAttemptBridgeAuthority !== false || this.#config.providerConversation !== undefined ||
         authority.logicalAgentId === undefined || authority.taskId !== `readiness:${authority.logicalAgentId}`)) {
      throw new PersistentCodingAgentSessionError("PERSISTENT_READINESS_BINDING_INVALID");
    }
    const agent = runtimeAgent(this.runtimeKind);
    const storageIdentity = (identity: { attemptId: string; workReceiptId: string }) => createHash("sha256")
      .update(
        JSON.stringify({
          projectId: authority.projectId,
          taskId: authority.taskId,
          attemptId: identity.attemptId,
          workReceiptId: identity.workReceiptId,
          agent,
          // Keep legacy/default-off storage identities stable for every provider.
          ...(this.#config.experimentalContextManagement === true
            ? { experimentalContextManagement: true }
            : {}),
          // ADR-496: another billing account keeps its conversations elsewhere, so it starts its own; the usual sign-in keeps its identity.
          ...(agent === "claude" && projectAgentBillingIdentity(this.#config.billing) !== projectAgentBillingIdentity(undefined)
            ? { billing: projectAgentBillingIdentity(this.#config.billing) }
            : {}),
        }),
        "utf8",
      )
      .digest("hex")
      .slice(0, 32);
    const instance = storageIdentity(authority);
    // Recovery may reuse the provider conversation’s storage while the host receives the current execution authority.
    const conversation = this.#config.providerConversation;
    const conversationInstance = storageIdentity(conversation ?? authority);
    const conversationBinding = conversationInstance === instance ? undefined : {
      tenantId: authority.tenantId, projectId: authority.projectId, taskId: authority.taskId,
      attemptId: conversation!.attemptId, workReceiptId: conversation!.workReceiptId,
    };
    const configuredModel =
      this.#config.profile.target.configuredModel === "user-configured"
        ? undefined
        : this.#config.profile.target.configuredModel;
    let localModel = configuredModel === undefined
      ? undefined
      : agent === "ollama"
        ? this.#ollamaModels.admitted(configuredModel)
          : undefined;
    const configuredSpeed = agent === "copilot"
      ? undefined
      : this.#config.speed;
    if (
      agent === "ollama" &&
      localModel === undefined
    ) {
      throw new PersistentCodingAgentSessionError(
        "PERSISTENT_OLLAMA_MODEL_NOT_DISCOVERED",
      );
    }
    const now = this.#options.now ?? Date.now;
    const started = now();
    let stage = "localModelPreparation";
    const record = async (code: string, outcome: "started" | "succeeded" | "failed", reasonCode?: string,
      counters?: Readonly<Record<string, number>>) => {
      try {
        await this.#options.diagnostics?.record({ severity: outcome === "failed" ? "warning" : "info",
          code, outcome, stage, subsystem: "runtime", projectId: authority.projectId,
          workItemId: authority.taskId, attemptId: authority.attemptId,
          operationId: `acp-runtime:${authority.attemptId}`, correlationId: authority.correlationId,
          ...(counters === undefined ? {} : { counters }),
          durationMs: Math.max(0, now() - started), ...(reasonCode === undefined ? {} : { reasonCode }) });
      } catch { /* Diagnostics never replace the original startup result. */ }
    };
    const enterStage = async (next: string) => { stage = next; await record("PERSISTENT_BACKEND_START_STAGE", "started"); };
    try {
      const {
        claudeCodeExecutable: _claudeCodeExecutable,
        codexExecutable: _codexExecutable,
        installedVersions: _installedVersions,
        githubCopilotCli,
        externalAcpClis: _externalAcpClis,
        hostedRuntimeObservations: _hostedRuntimeObservations,
        remoteRoutes: _remoteRoutes,
        remoteWorkerEnvironment: _remoteWorkerEnvironment,
        openRouterModels,
        providerAdapterLauncher,
        providerAdapterExecutable,
        providerCredentialBinding,
        ...hostOptions
      } = this.#options;
      await enterStage("modelCatalog");
      const openRouterModel = agent === "openrouter" && configuredModel
        ? await openRouterModels?.model(configuredModel) : undefined;
      const customModel = agent === "custom" && configuredModel && this.#config.providerProfileId
        ? await this.#options.customModelBinding?.(this.#config.providerProfileId, configuredModel) : undefined;
      if (agent === "custom") {
        if (customModel === undefined || configuredModel === undefined) throw new PersistentCodingAgentSessionError("CUSTOM_MODEL_SELECTION_CHANGED");
        const route = { baseUrl: customModel.baseUrl, modelId: configuredModel, upstreamModelId: customModel.model.upstreamId };
        if (customModel.credential === undefined) this.#providerAdapterLease = await startCustomModelAdapter(route);
        else {
          if (providerAdapterLauncher === undefined) throw new PersistentCodingAgentSessionError("CUSTOM_MODEL_CREDENTIAL_BROKER_UNAVAILABLE");
          this.#providerAdapterLease = await providerAdapterLauncher.launch({ ...route, provider: "custom", credential: customModel.credential,
            authority: { tenantId: authority.tenantId, projectId: authority.projectId, runId: authority.taskId, attemptId: authority.attemptId,
              operationId: `provider-${authority.attemptId}`, dispatchFence: authority.workReceiptId } });
        }
      }
      if (agent === "openrouter" && (!configuredModel || openRouterModel?.contextWindowTokens === undefined)) {
        throw new PersistentCodingAgentSessionError("OPENROUTER_MODEL_CONTEXT_UNAVAILABLE");
      }
      if (agent === "nvidia" || agent === "openrouter") {
        if (
          this.#config.providerProfileId === undefined ||
          providerAdapterLauncher === undefined ||
          providerAdapterExecutable === undefined ||
          providerCredentialBinding === undefined
        ) {
          throw new PersistentCodingAgentSessionError(
            "PERSISTENT_PROVIDER_PROFILE_UNAVAILABLE",
          );
        }
        await enterStage("credentialBinding");
        const credential = await providerCredentialBinding(
          this.#config.providerProfileId,
          agent === "openrouter" ? "openrouter-api" : "nvidia-kimi-api",
        );
        if (credential === undefined) {
          throw new PersistentCodingAgentSessionError(
            "PERSISTENT_PROVIDER_PROFILE_UNAVAILABLE",
          );
        }
        await enterStage("providerAdapter");
        this.#providerAdapterLease = await providerAdapterLauncher.launch({
          provider: agent,
          ...(configuredModel === undefined ? {} : { modelId: configuredModel }),
          credential,
          authority: {
            tenantId: authority.tenantId,
            projectId: authority.projectId,
            runId: authority.taskId,
            attemptId: authority.attemptId,
            operationId: `provider-${authority.attemptId}`,
            dispatchFence: authority.workReceiptId,
          },
        });
      }
      await enterStage("runtimeHost");
      const hostDataRoot = join(this.#options.dataRoot, "acp-runtime", "attempts", instance);
      // ADR-400: the standing block goes to the host, which adopts it when its runtime has a system channel. Without the file
      // the prompts keep carrying it, as they always have.
      const systemInstructions = this.#config.systemInstructions === undefined ? undefined
        : systemChannelInstructions(this.#config.systemInstructions);
      let systemInstructionsFile: string | undefined;
      if (systemInstructions !== undefined) {
        try {
          await mkdir(hostDataRoot, { recursive: true });
          await writeFile(join(hostDataRoot, "system-instructions.md"), systemInstructions, { encoding: "utf8", mode: 0o600 });
          systemInstructionsFile = join(hostDataRoot, "system-instructions.md");
        } catch { systemInstructionsFile = undefined; }
      }
      this.#lease = await new ManagedAcpRuntimeHostSupervisor({
        ...hostOptions,
        agent,
        dataRoot: hostDataRoot,
        ...(systemInstructionsFile === undefined ? {} : { systemInstructionsFile }),
        conversationDataRoot: join(this.#options.dataRoot, "acp-runtime", "attempts", conversationInstance),
        cwd: this.#config.cwd,
        parentEnvironment: {
          ...this.#config.env,
          // Native installation coordinates belong to the service, not per-turn bridge grants.
          ...(agent === "muse" ? {
            ORCHESTRA_MUSE_CONFIG_HOME: this.#config.profile.installedMuse === undefined
              ? this.#options.parentEnvironment["ORCHESTRA_MUSE_CONFIG_HOME"] : this.#config.profile.installedMuse.configHome,
            ORCHESTRA_MUSE_CODE_SHA256: this.#config.profile.installedMuse?.sha256 ?? this.#options.parentEnvironment["ORCHESTRA_MUSE_CODE_SHA256"],
          } : {}),
        },
        includeAttemptBridgeAuthority:
          this.#config.includeAttemptBridgeAuthority ??
          this.#config.role === "consultant",
        ...(this.#config.helperOwner === undefined ? {} : { helperOwner: this.#config.helperOwner }),
        workspaceAccess:
          this.#config.sandbox === "workspace-write" ? "readWrite" : "readOnly",
        ...(this.#config.additionalReadableDirectories === undefined ? {} : {
          additionalReadableDirectories: this.#config.additionalReadableDirectories }),
        ...(this.#config.blockedMcpServers === undefined ? {} : { blockedMcpServers: this.#config.blockedMcpServers }),
        ...(this.#config.additionalWritableDirectories === undefined
          ? {}
          : {
              additionalWritableDirectories:
                this.#config.additionalWritableDirectories,
            }),
        // ADR-416: Codex and Claude run the installed executable their admitted profile names, with strict path validation.
        ...(["codex", "claude", "copilot", "muse"].includes(agent) ? { installedVersion: this.#config.profile.target.packageOrBinaryVersion } : {}),
        ...(agent === "codex" ? { codexExecutable: this.#config.profile.program } : {}),
        ...(agent === "claude" ? { claudeCodeExecutable: this.#config.profile.program } : {}),
        // ADR-496: the account a Claude Code profile bills; Claude Code reads its own sign-in or cloud credentials, never a key from here.
        ...(agent === "claude" && this.#config.billing !== undefined ? {
          claudeBilling: this.#config.billing,
          claudeApiConfigDirectory: claudeApiConfigDirectory(this.#options.dataRoot),
        } : {}),
        ...(agent === "copilot"
          ? {
              githubCopilotCli: githubCopilotCli ?? {
                executable: this.#config.profile.program,
                version:
                  this.#config.profile.target.packageOrBinaryVersion,
              },
            }
          : {}),
        ...(agent === "muse"
          ? {
              ...(this.#config.profile.installedMuse === undefined ? {} : {
                installedFingerprint: this.#config.profile.installedMuse.sha256,
                ...(this.#config.profile.installedMuse.configHome === undefined ? {} : { installedConfigHome: this.#config.profile.installedMuse.configHome }),
              }),
              externalAcpCli: {
                executable: this.#config.profile.program,
                version: this.#config.profile.target.packageOrBinaryVersion,
                arguments: this.#config.profile.programArguments ?? [],
              },
            }
          : {}),
        ...(localModel === undefined || agent !== "ollama"
          ? {}
          : {
              ollama: {
                modelId: localModel.modelId,
                baseUrl: localModel.baseUrl,
                contextWindowTokens: localModel.contextWindowTokens,
                imageInput: localModel.imageInput,
              },
            }),
        ...(agent !== "nvidia" || this.#providerAdapterLease === undefined
          ? {}
          : {
              nvidiaKimi: {
                modelId: NVIDIA_KIMI_MODEL,
                baseUrl: this.#providerAdapterLease.baseUrl,
                contextWindowTokens: NVIDIA_KIMI_CONTEXT_TOKENS,
                routeToken: this.#providerAdapterLease.routeToken,
              },
            }),
        ...(agent !== "openrouter" || this.#providerAdapterLease === undefined ? {} : {
          openRouter: { modelId: configuredModel!, baseUrl: this.#providerAdapterLease.baseUrl,
            routeToken: this.#providerAdapterLease.routeToken, contextWindowTokens: openRouterModel!.contextWindowTokens!,
            imageInput: openRouterModel!.imageInput,
            ...(openRouterModel!.maxOutputTokens === undefined ? {} : { maxOutputTokens: openRouterModel!.maxOutputTokens }) },
        }),
        ...(agent !== "custom" || this.#providerAdapterLease === undefined ? {} : {
          customModel: { modelId: configuredModel!, baseUrl: this.#providerAdapterLease.baseUrl,
            routeToken: this.#providerAdapterLease.routeToken, contextWindowTokens: customModel!.model.contextWindowTokens ?? null,
            imageInput: customModel!.model.vision === true,
            ...(customModel!.model.upstreamId === "Beam-1.0-501B-A23B" ? { reasoningField: "reasoning_content" as const } : {}) },
        }),
        ...(configuredModel === undefined ? {} : { configuredModel }),
        ...(this.#config.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: this.#config.reasoningEffort }),
        ...(configuredSpeed === undefined
          ? {}
          : { speed: configuredSpeed }),
        diagnosticCoordinates: {
          projectId: authority.projectId,
          workItemId: authority.taskId,
          attemptId: authority.attemptId,
          operationId: `acp-runtime:${authority.attemptId}`,
          correlationId: authority.correlationId,
        },
        ...(authority.logicalAgentId === undefined || this.#config.readinessProbe === true ? {} : {
          nativePermissionAgentId: authority.logicalAgentId,
        }),
        executionBinding: {
          tenantId: authority.tenantId, projectId: authority.projectId,
          taskId: authority.taskId, attemptId: authority.attemptId,
          workReceiptId: authority.workReceiptId,
        },
      }).start();
      // ADR-400: leave the block out of prompts only when the host reports holding exactly what was written.
      if (systemInstructionsFile !== undefined &&
          this.#lease.systemInstructionsDigest === createHash("sha256").update(systemInstructions!, "utf8").digest("hex")) {
        this.#heldInstructions = this.#config.systemInstructions;
      }
      const backend = createRoute(
        this.#lease.client,
        agent,
        this.#config.sandbox === "workspace-write" ? "readWrite" : "readOnly",
        configuredModel,
        this.#config.reasoningEffort,
        configuredSpeed,
        localModel,
        this.#config.experimentalContextManagement === true,
        conversationBinding,
        this.#options.onUsage,
        this.#options.providerRequestLimit,
        this.#options.providerRequestLimitScope,
        this.#options.assertProjectBudget,
        this.#options.limits,
        agent === "openrouter" ? openRouterModel?.contextWindowTokens
          : agent === "custom" ? customModel?.model.contextWindowTokens ?? this.#options.limits?.value("assumedContextWindowTokens") ?? ADJUSTABLE_LIMITS.assumedContextWindowTokens.default
            : agent === "nvidia" ? NVIDIA_KIMI_CONTEXT_TOKENS : localModel?.contextWindowTokens,
        this.#config.readinessProbe,
        // ADR-496: only Claude Code's own sign-in reports a Claude plan's windows; the meters belong to that account.
        agent === "claude" && this.#options.onPlanUsage !== undefined &&
          (this.#config.billing === undefined || this.#config.billing.kind === "subscription")
          ? (report) => this.#options.onPlanUsage?.("claude-code-cli", report) : undefined,
      );
      // Startup already discovered local models; a Task host on another runtime
      // must not repeat Ollama and cloud catalog reads on every readiness poll.
      const readiness = new AcpCodingAgentReadiness(
        backend,
        "backendNotConfigured",
        this.#ollamaModels,
        [this.runtimeKind],
        [],
        undefined,
        this.runtimeKind === "ollama-local",
      );
      await enterStage("runtimeReadiness");
      await waitForManagedAcpReadiness(readiness, {
        requiredRuntimeKind: this.runtimeKind,
      });
      await enterStage("sessionPreparation");
      const preparationTiming = await backend.prepareSession({
        binding: {
          tenantId: authority.tenantId,
          projectId: authority.projectId,
          taskId: authority.taskId,
          attemptId: authority.attemptId,
          workReceiptId: authority.workReceiptId,
        },
        cwd: this.#config.cwd,
      });
      await enterStage("sessionDelegate");
      this.#delegate = new AgentBackendPersistentSessionFactory({
        backendId: ACP_RUNTIME_BACKEND_ID,
        acceptedBackendIds: [LEGACY_OPENCLAW_BACKEND_ID],
        backend,
        workingSetPolicy:
          this.#options.taskWorkingSetRuntimePolicy ??
          workingSetRuntimePolicy(this.#options.limits),
        ...(this.#options.publicActivity === undefined
          ? {}
          : { publicActivity: this.#options.publicActivity }),
      }).open(this.#config);
      await record("PERSISTENT_BACKEND_START_FINISHED", "succeeded", undefined, preparationTiming);
      return this.#delegate;
    } catch (error) {
      await record("PERSISTENT_BACKEND_START_FAILED", "failed", persistentStartupDiagnosticReason(error));
      await this.#lease?.close().catch(() => undefined);
      await this.#providerAdapterLease?.close().catch(() => undefined);
      throw error instanceof PersistentCodingAgentSessionError
        ? error
        : new PersistentCodingAgentSessionError(
            persistentBackendFailureReason(error),
            error,
          );
    }
  }
}

/** Preserve typed native-adapter and bounded ACP-host reason codes, using a generic startup cause for unrecognized errors. */
function persistentBackendFailureReason(error: unknown): string {
  if (error instanceof NativeProviderAdapterError) {
    return `PERSISTENT_BACKEND_${error.code}`;
  }
  if (error instanceof Error && error.message === "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN") {
    return "PERSISTENT_BACKEND_ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN";
  }
  return error instanceof Error &&
      error.name === "AcpRuntimeHostClientError" &&
      "reasonCode" in error &&
      typeof error.reasonCode === "string" &&
      /^[A-Z][A-Z0-9_]{0,96}$/u.test(error.reasonCode)
    ? `PERSISTENT_BACKEND_${error.reasonCode}`
    : "PERSISTENT_BACKEND_START_FAILED";
}

/** Closed failure categories only: never persist exception text, paths or response bodies. */
function persistentStartupDiagnosticReason(error: unknown): string {
  if (error instanceof Error && error.name === "AcpRuntimeHostClientError" &&
      "preparationReasonCode" in error && typeof error.preparationReasonCode === "string" &&
      /^ACP_SESSION_(?:ENSURE|PREFERENCES)_(?:FAILED|RESUME_REQUIRED|MODEL_IDENTITY_MISMATCH|EFFORT_CONTROL_UNAVAILABLE|SPEED_CONTROL_UNAVAILABLE|MISSING_ROLLOUT(?:_(?:INELIGIBLE|ACTIVE_TURN|RECORD_NOT_UNSUBMITTED|RECORD_CHANGED|RESET_MARKED))?)$/u.test(error.preparationReasonCode)) {
    return error.preparationReasonCode;
  }
  const typed = persistentBackendFailureReason(error);
  if (typed !== "PERSISTENT_BACKEND_START_FAILED") return typed;
  if (!(error instanceof Error)) return typed;
  // These are fixed internal preflight codes, not arbitrary exception text.
  if ([
    "ACP_PACKAGED_RUNTIME_INTEGRITY_FAILED", "ACP_PACKAGED_RUNTIME_MANIFEST_INVALID",
    "ACP_RUNTIME_ATTEMPT_BRIDGE_AUTHORITY_MISSING", "ACP_PROCESS_SUPERVISION_CONFIGURATION_INVALID",
    "ACP_RUNTIME_AGENT_UNSUPPORTED", "AGENT_BRIDGE_LISTENER_NOT_READY",
  ].includes(error.message)) return error.message;
  if (/^OPENROUTER_MODEL_DISCOVERY_HTTP_[1-5][0-9]{2}$/u.test(error.message) ||
      ["OPENROUTER_MODEL_CATALOG_INVALID", "OPENROUTER_RESPONSE_TOO_LARGE"].includes(error.message)) return error.message;
  const cause = error.cause as { code?: unknown } | undefined;
  const code = (error as { code?: unknown }).code ?? cause?.code;
  const codes: Readonly<Record<string, string>> = {
    ENOENT: "RUNTIME_FILE_MISSING", EACCES: "RUNTIME_ACCESS_DENIED", EPERM: "RUNTIME_ACCESS_DENIED",
    ECONNREFUSED: "RUNTIME_CONNECTION_REFUSED", ECONNRESET: "RUNTIME_CONNECTION_RESET",
    ENOTFOUND: "RUNTIME_DNS_FAILED", EAI_AGAIN: "RUNTIME_DNS_FAILED",
    ETIMEDOUT: "RUNTIME_NETWORK_TIMEOUT", UND_ERR_CONNECT_TIMEOUT: "RUNTIME_CONNECT_TIMEOUT",
    UND_ERR_HEADERS_TIMEOUT: "RUNTIME_RESPONSE_TIMEOUT", UND_ERR_BODY_TIMEOUT: "RUNTIME_RESPONSE_TIMEOUT",
  };
  if (typeof code === "string" && codes[code] !== undefined) return codes[code];
  if (error.name === "TimeoutError") return "RUNTIME_OPERATION_TIMEOUT";
  if (error.name === "AbortError") return "RUNTIME_OPERATION_ABORTED";
  if (error instanceof SyntaxError) return "RUNTIME_RESPONSE_INVALID";
  if (error instanceof TypeError) return "RUNTIME_TYPE_ERROR";
  return typed;
}

interface CreateManagedWorkerRouteInput {
  readonly discovery: AgentBackend;
  readonly options: ManagedInstalledAcpAgentRuntimeOptions;
  readonly agent: AcpRuntimeHostAgent;
  readonly configuredModel?: string;
  readonly githubCopilotCli?: NonNullable<
    ManagedInstalledAcpAgentRuntimeOptions["githubCopilotCli"]
  >;
  readonly externalAcpCli?: NonNullable<
    ManagedInstalledAcpAgentRuntimeOptions["externalAcpClis"]
  >[number];
  readonly localModel?: AdmittedLocalModel;
}

/** Keep discovery separate from per-request worker host creation and capability verification. */
function createManagedWorkerRoute(
  input: CreateManagedWorkerRouteInput,
): ManagedRemoteWorkerRoute {
  return {
    discovery: input.discovery,

    /** Start a host with the supplied worker manifest’s grants and require the exact requested capability to remain advertised. */
    async open(request: AgentTaskRequest) {
      // Qualification has no Task bridge authority; ordinary worker execution receives only its signed-provisioning environment.
      const qualification =
        request.binding.projectId === REMOTE_SHARING_QUALIFICATION_PROJECT_ID;
      const instance = createHash("sha256")
        .update(
          JSON.stringify({
            binding: request.binding,
            capabilityId: request.capabilityId,
          }),
          "utf8",
        )
        .digest("hex")
        .slice(0, 32);
      const workspaceAccess = request.manifest.allowedActions.includes(
        "workspaceWrite",
      )
        ? "readWrite" as const
        : "readOnly" as const;
      const additionalWritableDirectories = workspaceAccess === "readWrite"
        ? request.manifest.workspace.writePaths.filter(
            (path) => path !== request.manifest.workspace.worktreePath,
          )
        : [];
      let hostLease: ManagedAcpRuntimeHostLease | undefined;
      let localModel = input.localModel;
      try {
        const {
          claudeCodeExecutable,
          codexExecutable,
          installedVersions,
          githubCopilotCli: _githubCopilotCli,
          externalAcpClis: _externalAcpClis,
          hostedRuntimeObservations: _hostedRuntimeObservations,
          remoteRoutes: _remoteRoutes,
          remoteWorkerEnvironment: _remoteWorkerEnvironment,
          publicActivity: _publicActivity,
          ...hostOptions
        } = input.options;
        hostLease = await new ManagedAcpRuntimeHostSupervisor({
          ...hostOptions,
          agent: input.agent,
          ...(input.agent === "claude" && claudeCodeExecutable !== undefined
            ? { claudeCodeExecutable }
            : {}),
          ...(input.agent === "codex" && codexExecutable !== undefined
            ? { codexExecutable }
            : {}),
          ...((input.agent === "codex" || input.agent === "claude") && installedVersions?.[input.agent === "codex" ? "codex-cli" : "claude-code-cli"] !== undefined
            ? { installedVersion: installedVersions[input.agent === "codex" ? "codex-cli" : "claude-code-cli"] } : {}),
          dataRoot: join(
            input.options.dataRoot,
            "acp-runtime",
            "remote-worker",
            instance,
          ),
          cwd: request.manifest.workspace.worktreePath,
          parentEnvironment: {
            ...input.options.parentEnvironment,
            ...(qualification
              ? {}
              : input.options.remoteWorkerEnvironment?.(
                  request.binding.attemptId,
                ) ?? {}),
          },
          workspaceAccess,
          additionalReadableDirectories: request.manifest.workspace.readPaths.filter(path => path !== request.manifest.workspace.worktreePath),
          ...(additionalWritableDirectories.length === 0
            ? {}
            : { additionalWritableDirectories }),
          includeAttemptBridgeAuthority: !qualification,
          ...(input.agent === "copilot"
            ? { githubCopilotCli: input.githubCopilotCli! }
            : {}),
          ...(input.agent === "muse"
            ? { externalAcpCli: input.externalAcpCli!,
                ...(input.externalAcpCli?.installedMuse === undefined ? {} : {
                  installedFingerprint: input.externalAcpCli.installedMuse.sha256,
                  ...(input.externalAcpCli.installedMuse.configHome === undefined ? {} : { installedConfigHome: input.externalAcpCli.installedMuse.configHome }),
                }) }
            : {}),
          ...(input.agent === "ollama" && localModel !== undefined
            ? {
                configuredModel: input.configuredModel,
                ollama: {
                  modelId: localModel.modelId,
                  baseUrl: localModel.baseUrl,
                  contextWindowTokens: localModel.contextWindowTokens,
                  imageInput: localModel.imageInput,
                },
              }
            : {}),
          diagnosticCoordinates: {
            projectId: request.binding.projectId,
            workItemId: request.binding.taskId,
            attemptId: request.binding.attemptId,
            operationId: `remote-worker:${request.binding.attemptId}`,
            correlationId: request.receipt.correlationId,
          },
        }).start();
        const backend = createRoute(
          hostLease.client,
          input.agent,
          workspaceAccess,
          input.configuredModel,
          undefined,
          undefined,
          localModel,
          false,
          undefined,
          input.options.onUsage,
          input.options.providerRequestLimit,
          input.options.providerRequestLimitScope,
          input.options.assertProjectBudget,
          input.options.limits,
        );

        const exactCapability = (await backend.capabilities()).find(
          ({ capabilityId, readiness }) =>
            capabilityId === request.capabilityId &&
            readiness !== "unavailable",
        );
        if (exactCapability === undefined) {
          throw new Error("REMOTE_WORKER_CAPABILITY_CHANGED");
        }
        return {
          backend,

          /** Release the worker host lease, tolerating an already-failed host. */
          async close() {
            await hostLease?.close().catch(() => undefined);
          },
        };
      } catch (error) {
        await hostLease?.close().catch(() => undefined);
        throw error;
      }
    },
  };
}

/** Compose discovery policy, conversational evidence and the ACP backend for one agent/model and workspace access mode. */
function createRoute(
  client: AcpRuntimeHostClientPort,
  agent: AcpRuntimeHostAgent,
  workspaceAccess: "readOnly" | "readWrite",
  configuredModel?: string,
  reasoningEffort?: string,
  speed?: string,
  localModel?: AdmittedLocalModel,
  experimentalContextManagement = false,
  conversationBinding?: AgentTaskBinding,
  onUsage?: ManagedInstalledAcpAgentRuntimeOptions["onUsage"],
  providerRequestLimit?: ManagedInstalledAcpAgentRuntimeOptions["providerRequestLimit"],
  providerRequestLimitScope?: ManagedInstalledAcpAgentRuntimeOptions["providerRequestLimitScope"],
  assertProjectBudget?: ManagedInstalledAcpAgentRuntimeOptions["assertProjectBudget"],
  limits?: ManagedInstalledAcpAgentRuntimeOptions["limits"],
  contextWindowTokens?: number | null,
  readinessProbe?: true,
  onPlanUsage?: (report: import("../../domain/index.js").PlanUsageReport) => void,
): AcpAgentBackend {
  const canWrite = workspaceAccess === "readWrite";
  const evidenceCollector = new ConversationalTurnEvidenceCollector();
  const discovery = new AcpRuntimeHostDiscovery({
    client,
    policy: {
      version: INSTALLED_ACP_RUNTIME_POLICY_VERSION,
      agent,
      ...(configuredModel === undefined ? {} : { configuredModel }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(speed === undefined ? {} : { speed }),
      quality: localModel?.quality ?? "experimental",
      tools:
        localModel === undefined
          ? canWrite ? ["workspace", "process"] : []
          : ["workspace", "process"],
      permissions: canWrite
        ? ["workspaceRead", "workspaceWrite", "processExecute"]
        : ["workspaceRead"],
      approvalModes: ["never"],
      workspace: {
        access: canWrite ? "readWrite" : "readOnly",
        isolatedWorktree: true,
      },
      ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
      ...(localModel === undefined
        ? {}
        : {
            localModel: {
              contextWindowTokens: localModel.contextWindowTokens,
              ...(localModel.admission === undefined ? {} : { admission: localModel.admission }),
            },
          }),
    },
  });
  return new AcpAgentBackend({
    client,
    discovery,
    agent,
    experimentalContextManagement,
    ...(readinessProbe === true ? { readinessProbe } : {}),
    ...(conversationBinding === undefined ? {} : { conversationBinding }),
    // OpenCode receives the exact admitted Ollama model in its isolated host
    // configuration. Re-applying that raw ID as an ACP session preference is both
    // redundant and rejected by OpenCode; external adapters still own their normal
    // per-session model preference.
    ...(configuredModel === undefined || localModel !== undefined || agent === "openrouter" || agent === "custom"
      ? {}
      : { sessionModelPreference: configuredModel }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(speed === undefined ? {} : { speed }),
    ...(onUsage === undefined ? {} : { onUsage }),
    ...(onPlanUsage === undefined ? {} : { onPlanUsage }),
    ...(providerRequestLimit === undefined ? {} : { providerRequestLimit }),
    ...(assertProjectBudget === undefined ? {} : { assertProjectBudget }),
    ...(providerRequestLimitScope === undefined ? {} : { providerRequestLimitScope }),
    ...(limits === undefined ? {} : { providerRequestsPerMinute: () => limits.value("executionRequestsPerMinute") }),
    ...(limits === undefined ? {} : { turnLimits: () => acpTurnLimits(limits) }),
    ...(configuredModel === undefined ? {} : { usageModel: configuredModel }),
    evidenceCollector,
  });
}

/** Map configured runtime kinds to host agent identifiers; the remaining local-model kind uses Ollama. */
function runtimeAgent(
  runtimeKind: PersistentCodingAgentSessionConfig["profile"]["runtimeKind"],
): AcpRuntimeHostAgent {
  return runtimeKind === "custom-api" ? "custom" : runtimeKind === "codex-cli"
    ? "codex"
    : runtimeKind === "claude-code-cli"
      ? "claude"
      : runtimeKind === "github-copilot-cli"
        ? "copilot"
        : runtimeKind === "muse-code-cli"
          ? "muse"
          : runtimeKind === "openrouter-api"
            ? "openrouter"
          : runtimeKind === "nvidia-kimi-api"
            ? "nvidia"
          : "ollama";
}

/** Expose explicit unavailable readiness without fabricating an executable session factory or worker backend. */
function unavailableInstalledRuntime(
  reason: "backendNotConfigured" | "backendUnavailable",
  ollamaModels: OllamaLocalModelCatalog,
  hostedRuntimeObservations: readonly CodingAgentReadinessObservation[] = [],
  refreshLocalModels = true,
): InstalledAcpAgentRuntime {
  return {
    backendId: ACP_RUNTIME_BACKEND_ID,
    readiness: new AcpCodingAgentReadiness(
      undefined,
      reason,
      ollamaModels,
      [],
      hostedRuntimeObservations,
      undefined,
      refreshLocalModels,
    ),

    /** Retain catalog-backed Ollama profile information even when the runtime could not be admitted. */
    profile(runtimeKind) {
      return runtimeKind === "ollama-local"
        ? ollamaModels.profile()
          : undefined;
    },

    /** Return an explicit failed qualification while the installed runtime is unavailable. */
    async qualifyRemoteSharing(capabilityId) {
      return {
        capabilityId,
        qualified: false,
        reasonCode: "REMOTE_SHARE_RUNTIME_UNAVAILABLE",
      };
    },

    /** Reject worker-backend creation when no runtime is available. */
    remoteWorkerBackend() {
      throw new Error("REMOTE_WORKER_RUNTIME_UNAVAILABLE");
    },

    /** Reject route installation on an unavailable runtime. */
    addRemoteRoute() {
      throw new Error("REMOTE_WORKER_RUNTIME_UNAVAILABLE");
    },

    /** Report runtime unavailability instead of acknowledging an unsupported route mutation. */
    async removeRemoteRoute() {
      throw new Error("REMOTE_WORKER_RUNTIME_UNAVAILABLE");
    },

    /** No resources were acquired by this unavailable-runtime value. */
    async close() {},
  };
}

/** Require one unambiguous capability and derive its agent profile from the observed version, model and capability identity. */
async function managedHostedProfile(
  route: AgentBackend,
  agent: "codex" | "claude" | "copilot" | "muse",
  program: string,
  programArguments: readonly string[] = [],
  installedVersion?: string,
  installedMuse?: CodingAgentProfile["installedMuse"],
): Promise<CodingAgentProfile> {
  const capabilities = await route.capabilities();
  if (capabilities.length !== 1) {
    throw new Error("MANAGED_ACP_PROFILE_CAPABILITY_AMBIGUOUS");
  }
  const capability = capabilities[0]!;
  // Native Copilot versions are also adapter versions. Keep that observation in
  // the capability ID, while session cache authority follows the reviewed policy.
  const installedInvocationPolicyDigest = `sha256:${createHash("sha256").update(JSON.stringify({
    policyVersion: INSTALLED_ACP_RUNTIME_POLICY_VERSION, agent, backendId: capability.backendId,
    runtimeFamily: capability.runtime.family, runtimeId: capability.runtime.runtimeId,
    tools: capability.tools, permissions: capability.permissions, approvalModes: capability.approvalModes,
    workspace: capability.workspace,
  }), "utf8").digest("hex")}`;
  const options = {
    program,
    ...(programArguments.length === 0 ? {} : { programArguments }),
    packageOrBinaryVersion: installedVersion ?? capability.runtime.version,
    configurationDigest: capability.capabilityId,
    installedInvocationPolicyDigest,
    ...(installedMuse === undefined ? {} : { installedMuse }),
    ...(capability.modelId === null ? {} : { configuredModel: capability.modelId }),
  };
  switch (agent) {
    case "codex":
      return createCodexProfile(options);
    case "claude":
      return createClaudeCodeProfile(options);
    case "copilot":
      return createGitHubCopilotProfile(options);
    case "muse":
      return createMuseCodeProfile(options);
  }
}

/** Projects backend capabilities alongside local-model catalog and installed-agent preflight evidence. */
class AcpCodingAgentReadiness implements CodingAgentReadinessPort {
  readonly #backend: AgentBackend | undefined;
  readonly #ollamaModels: OllamaLocalModelCatalog;
  readonly #installedHostedRuntimes: ReadonlySet<
    CodingAgentReadinessObservation["runtimeKind"]
  >;
  readonly #hostedRuntimePreflight: ReadonlyMap<
    CodingAgentReadinessObservation["runtimeKind"],
    CodingAgentReadinessObservation
  >;
  readonly #discoverModels: ((runtimeKind: CodingAgentModelDiscoveryKind) => Promise<readonly CodingAgentAdvertisedModel[]>) | undefined;
  /** False for a Task host on another runtime: its readiness polls never repeat Ollama discovery. */
  readonly #refreshLocalModels: boolean;
  #observations: readonly CodingAgentReadinessObservation[];

  /** Require the local-model catalog and seed unavailable observations from installed-runtime/preflight facts. */
  constructor(
    backend?: AgentBackend,
    initialReason: "backendNotConfigured" | "backendUnavailable" =
      "backendNotConfigured",
    ollamaModels?: OllamaLocalModelCatalog,
    installedHostedRuntimes: readonly CodingAgentReadinessObservation["runtimeKind"][] = [],
    hostedRuntimeObservations: readonly CodingAgentReadinessObservation[] = [],
    discoverModels?: (runtimeKind: CodingAgentModelDiscoveryKind) => Promise<readonly CodingAgentAdvertisedModel[]>,
    refreshLocalModels = true,
  ) {
    if (ollamaModels === undefined) {
      throw new Error("LOCAL_MODEL_CATALOGS_REQUIRED");
    }
    this.#refreshLocalModels = refreshLocalModels;
    this.#backend = backend;
    this.#ollamaModels = ollamaModels;
    this.#discoverModels = discoverModels;
    // ADR-416: Codex and Claude are installed only when discovery admitted their programs; nothing is bundled.
    this.#installedHostedRuntimes = new Set(installedHostedRuntimes);
    this.#hostedRuntimePreflight = new Map(
      hostedRuntimeObservations.map((observation) => [
        observation.runtimeKind,
        observation,
      ]),
    );
    this.#observations = unavailableAcp(
      initialReason,
      ollamaModels.snapshot(),
      this.#installedHostedRuntimes,
      this.#hostedRuntimePreflight,
    );
  }

  /** Return a detached copy of the latest readiness projection. */
  snapshot(): readonly CodingAgentReadinessObservation[] {
    return structuredClone(this.#observations);
  }

  /** Invoke the injected provider catalog callback or report unsupported discovery. */
  async refreshModels(runtimeKind: CodingAgentModelDiscoveryKind): Promise<readonly CodingAgentAdvertisedModel[]> {
    if (this.#discoverModels === undefined) throw new Error("MODEL_DISCOVERY_UNAVAILABLE");
    return this.#discoverModels(runtimeKind);
  }

  /** Refresh the local catalog and backend observations, preserving preflight failures and publishing unavailable state when backend reads fail. */
  async refresh(): Promise<readonly CodingAgentReadinessObservation[]> {
    const ollamaSnapshot = this.#refreshLocalModels ? await this.#ollamaModels.refresh() : this.#ollamaModels.snapshot();
    if (this.#backend === undefined) {
      this.#observations = unavailableAcp(
        "backendUnavailable",
        ollamaSnapshot,
        this.#installedHostedRuntimes,
        this.#hostedRuntimePreflight,
      );
      return this.snapshot();
    }
    try {
      const [health, capabilities] = await Promise.all([
        this.#backend.health(),
        this.#backend.capabilities(),
      ]);
      if (health.status === "unavailable") {
        this.#observations = unavailableAcp(
          "backendUnavailable",
          ollamaSnapshot,
          this.#installedHostedRuntimes,
          this.#hostedRuntimePreflight,
        );
        return this.snapshot();
      }

      const hosted = ([
        ["codex-cli", "Codex", "codex"],
        ["claude-code-cli", "Claude", "claude"],
        ["github-copilot-cli", "GitHub Copilot", "copilot"],
        ["muse-code-cli", "Muse Code", "muse"],
        ["nvidia-kimi-api", "NVIDIA Kimi K3 API", "nvidia"],
        ["openrouter-api", "OpenRouter", "openrouter"],
        ["custom-api", "OpenAI-compatible", "custom"],
      ] as const).map(([runtimeKind, label, runtimeId]) => {
        if (
          !this.#installedHostedRuntimes.has(runtimeKind)
        ) {
          return preflightHosted(
            runtimeKind,
            label,
            this.#hostedRuntimePreflight.get(runtimeKind),
          );
        }
        const capability = capabilities.find(
          (candidate) =>
            candidate.runtime.family === "externalHarness" &&
            candidate.runtime.runtimeId === runtimeId &&
            candidate.readiness !== "unavailable",
        );
        return capability === undefined
          ? unavailable(runtimeKind, label, "backendUnavailable")
          : {
              runtimeKind,
              executionBackendId: ACP_RUNTIME_BACKEND_ID,
              connectionMode: "managedRuntime" as const,
              displayName: `ACP · ${label}`,
              state: "available" as const,
              reason: "authenticated" as const,
              version: capability.runtime.version,
              ...(capability.modelId === null
                ? {}
                : { configuredModel: capability.modelId }),
            };
      });
      this.#observations = [
        ...hosted,
        ollamaObservation(ollamaSnapshot),
      ];
      return this.snapshot();
    } catch {
      this.#observations = unavailableAcp(
        "backendUnavailable",
        ollamaSnapshot,
        this.#installedHostedRuntimes,
        this.#hostedRuntimePreflight,
      );
      return this.snapshot();
    }
  }
}

/** Construct unavailable observations while retaining catalog detail and preflight causes for unadmitted hosted routes. */
function unavailableAcp(
  reason: "backendNotConfigured" | "backendUnavailable",
  ollamaModels: ReturnType<OllamaLocalModelCatalog["snapshot"]>,
  installedHostedRuntimes: ReadonlySet<
    CodingAgentReadinessObservation["runtimeKind"]
  > = new Set(),
  hostedRuntimePreflight: ReadonlyMap<
    CodingAgentReadinessObservation["runtimeKind"],
    CodingAgentReadinessObservation
  > = new Map(),
): readonly CodingAgentReadinessObservation[] {
  return [
    ...([["codex-cli", "Codex"], ["claude-code-cli", "Claude"]] as const).map(([kind, label]) => {
      const observed = hostedRuntimePreflight.get(kind);
      if (observed !== undefined && observed.state !== "available") return preflightHosted(kind, label, observed);
      // ADR-416: an installed, signed-in agent waits on the runtime; without one there is no copy to wait for.
      return observed !== undefined || installedHostedRuntimes.has(kind)
        ? unavailable(kind, label, reason) : notInstalledHosted(kind, label);
    }),
    installedHostedRuntimes.has("github-copilot-cli")
      ? unavailable("github-copilot-cli", "GitHub Copilot", reason)
      : preflightHosted(
          "github-copilot-cli",
          "GitHub Copilot",
          hostedRuntimePreflight.get("github-copilot-cli"),
        ),
    ...([
      ["muse-code-cli", "Muse Code"],
      ["nvidia-kimi-api", "NVIDIA Kimi K3 API"],
      ["openrouter-api", "OpenRouter"],
      ["custom-api", "OpenAI-compatible"],
    ] as const).map(([runtimeKind, label]) =>
      installedHostedRuntimes.has(runtimeKind)
        ? unavailable(runtimeKind, label, reason)
        : preflightHosted(
            runtimeKind,
            label,
            hostedRuntimePreflight.get(runtimeKind),
          )
    ),
    {
      ...ollamaObservation(ollamaModels),
      state: "unavailable",
      reason,
      statusDetail: reason === "backendNotConfigured"
        ? "This build does not include the OpenCode agent runtime."
        : "The OpenCode agent runtime could not start.",
    },
  ];
}

/** Retain a recorded non-ready preflight result; an available preflight alone does not prove ACP route admission. */
function preflightHosted(
  runtimeKind:
    | "codex-cli"
    | "claude-code-cli"
    | "github-copilot-cli"
    | "muse-code-cli"
    | "openrouter-api" | "custom-api"
    | "nvidia-kimi-api",
  label: string,
  observation: CodingAgentReadinessObservation | undefined,
): CodingAgentReadinessObservation {
  if (observation === undefined || observation.state === "available") {
    return notInstalledHosted(runtimeKind, label);
  }
  return {
    ...observation,
    runtimeKind,
    executionBackendId: ACP_RUNTIME_BACKEND_ID,
    connectionMode: "managedRuntime",
    displayName: `ACP \u00b7 ${label}`,
  };
}

/** Build the not-installed placeholder for a hosted runtime lacking an admitted route. */
function notInstalledHosted(
  runtimeKind:
    | "codex-cli"
    | "claude-code-cli"
    | "github-copilot-cli"
    | "muse-code-cli"
    | "openrouter-api" | "custom-api"
    | "nvidia-kimi-api",
  label: string,
): CodingAgentReadinessObservation {
  return {
    runtimeKind,
    executionBackendId: ACP_RUNTIME_BACKEND_ID,
    connectionMode: "managedRuntime",
    displayName: `ACP \u00b7 ${label}`,
    state: "notInstalled",
    reason: "notInstalled",
  };
}

/** Build a hosted runtime observation with the supplied backend-unavailable reason. */
function unavailable(
  runtimeKind:
    | "codex-cli"
    | "claude-code-cli"
    | "github-copilot-cli"
    | "muse-code-cli"
    | "openrouter-api" | "custom-api"
    | "nvidia-kimi-api",
  label: string,
  reason: "backendNotConfigured" | "backendUnavailable",
): CodingAgentReadinessObservation {
  return {
    runtimeKind,
    executionBackendId: ACP_RUNTIME_BACKEND_ID,
    connectionMode: "managedRuntime",
    displayName: `ACP · ${label}`,
    state: "unavailable",
    reason,
  };
}

/** Project catalog state, model inventory and provider version into the shared readiness shape. */
function ollamaObservation(snapshot: ReturnType<OllamaLocalModelCatalog["snapshot"]>): CodingAgentReadinessObservation {
  return {
    runtimeKind: "ollama-local", executionBackendId: ACP_RUNTIME_BACKEND_ID,
    connectionMode: "managedRuntime", displayName: "ACP · Ollama",
    state: snapshot.state, reason: snapshot.reason,
    ...(snapshot.providerVersion === undefined ? {} : { version: snapshot.providerVersion }),
    ...(snapshot.admitted[0] === undefined ? {} : { configuredModel: snapshot.admitted[0].modelId }),
    models: snapshot.models,
    ...(snapshot.statusDetail === undefined ? {} : { statusDetail: snapshot.statusDetail }),
  };
}

/** Collects Git Task evidence and explicit qualification snapshots; conversations carry binding coordinates only. */
export class ConversationalTurnEvidenceCollector
  implements AgentTaskEvidenceCollectorPort
{
  /** Compare the current workspace with its manifest baseline without inventing commits, checks or artifacts for conversational turns. */
  async collect(
    input: Parameters<AgentTaskEvidenceCollectorPort["collect"]>[0],
  ): Promise<AgentTaskResultEvidence> {
    const workspace = input.manifest.workspace;
    if (workspace.repository !== "orchestra-managed-runtime" &&
      workspace.repository !== "orchestra-remote-sharing-qualification") {
      return captureTaskGitEvidence(input.manifest);
    }
    if (workspace.repository === "orchestra-managed-runtime") {
      // ADR-322: Task MCP reports already capture the files their owner cites.
      // A conversational envelope submits no implicit patch or filesystem claim.
      return {
        manifestId: input.manifest.manifestId,
        manifestDigest: input.manifest.manifestDigest,
        workspace: {
          worktreePath: workspace.worktreePath,
          branch: workspace.branch,
          baseSha: workspace.baseSha,
          initialHead: workspace.initialHead,
          headSha: workspace.initialHead,
          statusPorcelainV2Digest: `sha256:${createHash("sha256").update("").digest("hex")}`,
        },
        commitSha: null,
        patch: null,
        checks: [],
        artifacts: [],
      };
    }
    const current = await captureWorkspaceSnapshotEvidence(
      workspace.worktreePath,
    );
    const changed = current.digest !== workspace.initialHead;
    return {
      manifestId: input.manifest.manifestId,
      manifestDigest: input.manifest.manifestDigest,
      workspace: {
        worktreePath: workspace.worktreePath,
        branch: workspace.branch,
        baseSha: workspace.baseSha,
        initialHead: workspace.initialHead,
        headSha: current.digest,
        statusPorcelainV2Digest: current.digest,
      },
      commitSha: null,
      patch: changed
        ? { digest: current.digest, sizeBytes: current.sizeBytes }
        : null,
      checks: [],
      artifacts: [],
    };
  }
}
