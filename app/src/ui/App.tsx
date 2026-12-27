/** Bootstrap the local service and preserve the mounted workspace during supervised reconnection. */

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { diagnosticContext, isRetryableServiceReadFailure, isServiceConnectionFailure } from "../client/service-request-error.js";
import { ServiceReadTimeout } from "../client/service-read.js";
import { observeWorkspaceWake } from "../core/workspace-wake.js";
import {
  abortableSleep,
  AutomaticStartupError,
  reconnectLocalService,
  startupDiagnosticContext,
  startupFailureMessage,
} from "../core/service-startup.js";
import type { ConnectionBootstrap, ShellPorts } from "../shell/ports.js";
import type { ProjectCockpitProps } from "./ProjectCockpit.js";
import { ProjectOpeningShell } from "./ProjectOpeningShell.js";
import { ProjectResumeStore } from "./project-resume-store.js";
import { createHumanChatDraft } from "./human-chat-draft.js";
import { ServiceStartup } from "./ServiceStartup.js";
import { useConnectionRecoveryDelay } from "./use-connection-recovery-delay.js";

// ADR-329: the first-launch agent tools card loads only in the desktop shell.
const AgentToolsSetup = lazy(() => import("./AgentToolsSetup.js"));
const ProjectCockpit = lazy(() => import("./ProjectCockpit.js").then(module => ({ default: module.ProjectCockpit })));
// The HTTP workspace cannot mount until the local service has supplied its authenticated bootstrap.
const LiveProjectCockpit = lazy(() => import("./LiveProjectCockpit.js").then((module) => ({ default: module.LiveProjectCockpit })));

export interface AppProps {
  readonly shell: ShellPorts;
  /**
   * One generation-fenced server projection and its command ports.
   *
   * When omitted, LiveProjectCockpit loads projections over HTTP/SSE; the
   * app never fabricates a placeholder project when that authority is absent.
   */
  readonly cockpit?: ProjectCockpitProps;
}

type BootState =
  | {
      readonly status: "starting";
      readonly message: string;
    }
  | { readonly status: "ready"; readonly bootstrap: ConnectionBootstrap }
  | {
      readonly status: "failed";
      readonly reason: string;
      readonly diagnosticId?: string;
    };

/** Connect shell lifecycle ports to the HTTP workspace, suspending interaction while reconnection is unresolved. */
export function App({ shell, cockpit }: AppProps) {
  const [openingProject] = useState(() => {
    if (cockpit !== undefined) {
      const projectId = cockpit.projection.loadedProjectId;
      const name = cockpit.projection.projects.find(project => project.id === projectId)?.name;
      return { projectId, name, source: cockpit.openingDraft ?? createHumanChatDraft() };
    }
    const store = new ProjectResumeStore(window.localStorage);
    const projectId = store.projectCandidates()[0];
    return projectId === undefined ? undefined : { projectId, name: store.projectName(projectId), source: createHumanChatDraft() };
  });
  const [boot, setBoot] = useState<BootState>({
    status: "starting",
    message: "Checking the local service",
  });
  const liveWorkspace = cockpit === undefined;
  const [bootGeneration, setBootGeneration] = useState(0);
  const activeBootstrap = useRef<ConnectionBootstrap | undefined>(undefined);
  const activeRead = useRef<AbortController | undefined>(undefined);
  const reconnectInFlight = useRef(false);
  const wakeReason = useRef<string | undefined>(undefined);
  const recoveryTrace = useRef<{ operationId: string; startedAt: number } | undefined>(undefined);
  const [serviceRecovering, setServiceRecovering] = useState(false);
  const [recoveryFailure, setRecoveryFailure] = useState<Extract<BootState, { status: "failed" }>>();
  const connectionTimedOut = useConnectionRecoveryDelay(
    recoveryFailure === undefined && (serviceRecovering || boot.status === "starting"), bootGeneration);

  /** Coalesce disconnect events into one new boot generation while retaining any mounted workspace. */
  const reconnectService = useCallback(() => {
    if (reconnectInFlight.current) return;
    activeRead.current?.abort();
    reconnectInFlight.current = true;
    const trace = { operationId: `reconnect-${crypto.randomUUID()}`, startedAt: Date.now() };
    recoveryTrace.current = trace;
    void shell.diagnostics.record({ code: "APP_SERVICE_RECONNECT_STARTED", severity: "info", operationId: trace.operationId,
      reasonCode: wakeReason.current ?? "APP_RECONNECT_DISCONNECTED" }).catch(() => undefined);
    wakeReason.current = undefined;
    setServiceRecovering(true);
    setRecoveryFailure(undefined);
    if (activeBootstrap.current === undefined) {
      setBoot({
        status: "starting",
        message: "Reconnecting to the local service",
      });
    }

    setBootGeneration((generation) => generation + 1);
  }, [shell.diagnostics]);

  /** Replace only pending connection reads, even while automatic recovery is in flight. */
  const retryConnection = useCallback(() => {
    reconnectInFlight.current = false;
    reconnectService();
  }, [reconnectService]);

  useEffect(
    () => shell.serviceLifecycle.subscribeDisconnected?.(reconnectService),
    [reconnectService, shell],
  );

  useEffect(() => observeWorkspaceWake(reason => {
    // A pre-sleep attempt may itself be stalled. Retire that read generation,
    // including its feed and projection reads, and authenticate afresh once.
    wakeReason.current = reason;
    reconnectInFlight.current = false;
    reconnectService();
  }), [reconnectService]);

  useEffect(() => {
    const abort = new AbortController();
    activeRead.current = abort;
    const trace = recoveryTrace.current;
    let finished = false;
    const connect = reconnectLocalService;
    void connect(
      {
        bootstrap: (signal) => shell.connection.bootstrap(signal),
        verifyConnection: async (connection, signal) => {
          // A different origin first needs the existing exact-CSP policy reload.
          if (connection.serviceBaseUrl !== activeBootstrap.current?.serviceBaseUrl) return;
          try {
            const { ProjectRegistryClient } = await import("../client/project-registry.js");
            const registry = new ProjectRegistryClient(connection);
            // A busy service already authenticated us. Retry only the read, never service startup or a write.
            let delayMs = 1_000;
            for (;;) {
              signal.throwIfAborted();
              try {
                await registry.load(signal);
                return;
              } catch (error) {
                if (signal.aborted || !isRetryableServiceReadFailure(error)) throw error;
                await abortableSleep(Math.min(30_000, Math.max(delayMs, error.retryAfterMs ?? 0)), signal);
                delayMs = Math.min(10_000, delayMs * 2);
              }
            }
          } catch (error) {
            if (!signal.aborted && error instanceof ServiceReadTimeout) {
              void shell.diagnostics.record({ code: "APP_SERVICE_READ_TIMEOUT", severity: "warning",
                reasonCode: "APP_READ_REGISTRY_DEADLINE", durationMs: 30_000,
                ...(trace === undefined ? {} : { operationId: trace.operationId }) }).catch(() => undefined);
            }
            if (!signal.aborted && isServiceConnectionFailure(error)) {
              throw new AutomaticStartupError("SERVICE_READINESS_UNAVAILABLE");
            }
            throw error;
          }
        },
        observe: () => shell.serviceLifecycle.observe(),
        request: (operation, confirmationId) =>
          shell.serviceLifecycle.request(operation, confirmationId),
      },
      abort.signal,
      (message) => {
        if (
          !abort.signal.aborted &&
          activeBootstrap.current === undefined
        ) {
          setBoot({ status: "starting", message });
        }
      },
      { initialStartup: activeBootstrap.current === undefined, onReadTimeout: stage => {
        void shell.diagnostics.record({ code: "APP_SERVICE_READ_TIMEOUT", severity: "warning",
          reasonCode: stage === "bootstrap" ? "APP_READ_BOOTSTRAP_DEADLINE" : "APP_READ_LIFECYCLE_DEADLINE",
          durationMs: 30_000, ...(trace === undefined ? {} : { operationId: trace.operationId }) }).catch(() => undefined);
      } },
    )
      .then(({ connection, recovered }) => {
        if (abort.signal.aborted) return;
        finished = true;
        const prior = activeBootstrap.current;
        if (requiresServicePolicyReload(
          prior,
          connection,
          recovered,
          "__TAURI_INTERNALS__" in window,
        )) {
          if (trace !== undefined) void shell.diagnostics.record({ code: "APP_SERVICE_RECONNECT_COMPLETED", severity: "info",
            operationId: trace.operationId, reasonCode: "APP_DOCUMENT_POLICY_RELOAD_REQUIRED",
            durationMs: Math.min(600_000, Math.max(0, Date.now() - trace.startedAt)) }).catch(() => undefined);
          // Initial startup still needs one document whose exact CSP contains the
          // negotiated origin. Supervised replacement reclaims that same origin and
          // therefore updates the mounted workspace without reloading the WebView.
          window.location.reload();
          return;
        }
        activeBootstrap.current = connection;
        if (trace !== undefined) {
          void shell.diagnostics.record({ code: "APP_SERVICE_RECONNECT_COMPLETED", severity: "info", operationId: trace.operationId,
            durationMs: Math.min(600_000, Math.max(0, Date.now() - trace.startedAt)) }).catch(() => undefined);
          recoveryTrace.current = undefined;
        }
        reconnectInFlight.current = false;
        setServiceRecovering(false);
        setRecoveryFailure(undefined);
        setBoot({ status: "ready", bootstrap: connection });
        // The service may outlive this window or a sleep cycle. Signal only the final
        // authenticated connection, without holding the workspace for agent discovery.
        if (liveWorkspace) void import("../client/coding-agent-readiness.js")
          .then(({ CodingAgentReadinessClient }) => {
            if (!abort.signal.aborted) return new CodingAgentReadinessClient(connection).reconnect(abort.signal);
          })
          .catch(error => {
            if (abort.signal.aborted) return;
            void shell.diagnostics.record({ code: "APP_CODING_AGENT_READINESS_FAILED", severity: "warning",
              reasonCode: "CODING_AGENT_RECONNECT_FAILED", ...diagnosticContext(error),
              ...(trace === undefined ? {} : { operationId: trace.operationId }) }).catch(() => undefined);
          });
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        finished = true;
        reconnectInFlight.current = false;
        const failure = { status: "failed" as const, reason: startupFailureMessage(error) };
        const recovering = activeBootstrap.current !== undefined;
        if (recovering) {
          // Diagnostic persistence cannot hold the reconnect controls or discard the workspace.
          setRecoveryFailure(failure);
        } else {
          setServiceRecovering(false);
          setBoot(failure);
        }
        if (trace !== undefined) void shell.diagnostics.record({ code: "APP_SERVICE_RECONNECT_FAILED", severity: "warning",
          ...diagnosticContext(error), ...startupDiagnosticContext(error), operationId: trace.operationId,
          durationMs: Math.min(600_000, Math.max(0, Date.now() - trace.startedAt)) }).catch(() => undefined);
        void recordFailure(shell, "APP_SERVICE_START_FAILED", error).then(diagnosticId => {
          if (abort.signal.aborted || diagnosticId === undefined) return;
          if (recovering) setRecoveryFailure({ ...failure, diagnosticId });
          else setBoot({ ...failure, diagnosticId });
        });
      });

    return () => {
      abort.abort();
      if (activeRead.current === abort) activeRead.current = undefined;
      if (!finished && trace !== undefined) void shell.diagnostics.record({ code: "APP_SERVICE_RECONNECT_CANCELLED",
        severity: "info", operationId: trace.operationId, reasonCode: "APP_READ_GENERATION_RETIRED" }).catch(() => undefined);
    };
  }, [bootGeneration, liveWorkspace, shell]);

  useEffect(() => {

    /** Record a bounded unhandled-error code without including browser error contents. */
    const onError = (): void => {
      void shell.diagnostics
        .record({
          code: "APP_UNHANDLED_ERROR",
          severity: "error",
        })
        .catch(() => undefined);
    };

    /** Record a bounded unhandled-rejection code without including the rejected value. */
    const onUnhandledRejection = (): void => {
      void shell.diagnostics
        .record({
          code: "APP_UNHANDLED_REJECTION",
          severity: "error",
        })
        .catch(() => undefined);
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);

    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    };
  }, [shell]);

  if (boot.status === "ready") {
    return (
      <>
      {serviceRecovering && <aside className={`service-reconnect${recoveryFailure === undefined && !connectionTimedOut ? " service-reconnect--quiet" : ""}`}
        role={recoveryFailure !== undefined || connectionTimedOut ? "alert" : "status"} aria-live="polite">
        <div><strong>{recoveryFailure !== undefined ? "Service needs attention" : connectionTimedOut ? "Connecting is taking longer than usual" : "Reconnecting…"}</strong>
          {(recoveryFailure !== undefined || connectionTimedOut) && <p>{recoveryFailure?.reason ?? "We’ll keep trying automatically."}</p>}
          {recoveryFailure?.diagnosticId !== undefined && <details><summary>Technical details</summary>
            <small>Diagnostic ID: {recoveryFailure.diagnosticId}</small>
            <button type="button" onClick={() => void shell.diagnostics.reveal()}>Open diagnostics</button>
          </details>}
        </div>
        {(recoveryFailure !== undefined || connectionTimedOut) && <div className="service-reconnect__actions">
          <button type="button" onClick={retryConnection}>Retry connection</button>
        </div>}
      </aside>}
      {shell.runtimeDependencies?.subscribe !== undefined && <Suspense fallback={null}>
        <AgentToolsSetup runtimeDependencies={shell.runtimeDependencies} />
      </Suspense>}
      <div className="app-service-workspace" aria-busy={serviceRecovering} inert={serviceRecovering}>
      <Suspense fallback={<ProjectOpeningShell projectName={openingProject?.name} draftSource={openingProject?.source} />}>
      {cockpit !== undefined ? <ProjectCockpit {...cockpit}
        openingDraft={cockpit.openingDraft ?? (cockpit.projection.loadedProjectId === openingProject?.projectId ? openingProject?.source : undefined)} /> :
      <LiveProjectCockpit
        bootstrap={boot.bootstrap}
        {...(openingProject === undefined ? {} : { openingDraft: openingProject })}
        notifications={shell.notifications}
        {...(shell.projectNavigation === undefined ? {} : { projectNavigation: shell.projectNavigation })}
        diagnostics={shell.diagnostics}
        deliveryPreviewWebview={shell.deliveryPreview}
        keychain={shell.keychain}
        {...(shell.mcpBrowser ? { mcpBrowser: shell.mcpBrowser } : {})}
        {...(shell.projectWorkspaceSelection === undefined
          ? {}
          : { projectWorkspaceSelection: shell.projectWorkspaceSelection })}
        {...(shell.projectArchiveSelection === undefined
          ? {}
          : { projectArchiveSelection: shell.projectArchiveSelection })}
        {...(shell.runtimeDependencies === undefined
          ? {}
          : { runtimeDependencies: shell.runtimeDependencies })}
        {...(shell.agentDownloads === undefined ? {} : { agentDownloads: shell.agentDownloads })}
        {...(shell.browserTabs === undefined
          ? {}
          : { browserTabWebview: shell.browserTabs })}
        {...(shell.designView === undefined ? {} : { designViewWebview: shell.designView })}
        onServiceDisconnected={reconnectService}
        serviceRecovering={serviceRecovering}
      />}</Suspense>
      </div>
      </>
    );
  }

  return (
    <ServiceStartup
      state={boot}
      projectName={openingProject?.name}
      draftSource={boot.status === "starting" && !("__TAURI_INTERNALS__" in window) ? openingProject?.source : undefined}
      connectionTimedOut={connectionTimedOut}
      onRetry={retryConnection}
      onRevealDiagnostics={() => void shell.diagnostics.reveal()}
    />
  );
}

/** Require a native document reload for recovered first startup or an origin change so its exact CSP matches the service. */
export function requiresServicePolicyReload(
  prior: ConnectionBootstrap | undefined,
  connection: ConnectionBootstrap,
  recovered: boolean,
  isTauri: boolean,
): boolean {
  if (!isTauri) return false;
  if (connection.requiresPolicyReload === true) return true;
  if (prior === undefined) return recovered;
  return prior.serviceBaseUrl !== connection.serviceBaseUrl;
}

/** Record only admitted connection/startup diagnostic context and return its receipt ID when recording succeeds. */
async function recordFailure(
  shell: ShellPorts,
  code:
    | "APP_CONNECTION_BOOTSTRAP_FAILED"
    | "APP_SERVICE_START_FAILED",
  error: unknown,
): Promise<string | undefined> {
  try {
    const context = diagnosticContext(error);
    const startupContext = startupDiagnosticContext(error);
    const receipt = await shell.diagnostics.record({
      code,
      severity: "error",
      ...context,
      ...startupContext,
    });
    return receipt.diagnosticId;
  } catch {
    return undefined;
  }
}
