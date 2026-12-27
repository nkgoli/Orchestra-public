/** Implement renderer shell ports through the bounded Tauri command/event surface, keeping project data access on HTTP/SSE. */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { setTheme } from "@tauri-apps/api/app";
import type { ShellPorts } from "./ports.js";
import { validateProjectWorkspaceInspection } from "../core/project-workspace-inspection.js";
import { parseProjectArchiveSelection } from "@orchestra/schemas/wire/project-archive";

/** Apply the selected theme to native window chrome. */
export async function setNativeAppearance(
  appearance: "light" | "dark",
): Promise<void> {
  await setTheme(appearance);
}

/** Bind native lifecycle, vault, window and capability operations; project commands and projections use the service transport. */
export function createTauriShell(): ShellPorts {

  /** Fail explicitly for shell ports that do not yet have native implementations. */
  const notImplemented = async (): Promise<never> => {
    throw new Error("NATIVE_CAPABILITY_NOT_IMPLEMENTED");
  };
  return {
    mcpBrowser: { async openAuthorization(url) { await invoke("mcp_oauth_open_browser", { url }); } },
    agentDownloads: { async open(agent) { await invoke("agent_download_open", { agent }); } },
    windowChrome: createWindowChromePort(),
    projectNavigation: createProjectNavigationPort(),
    connection: {

      /** Reject an already-aborted request, then validate the native connection receipt; invoke itself is not cancelled by this signal. */
      async bootstrap(signal) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        const value = await invoke<unknown>("connection_bootstrap");
        return validateBootstrap(value);
      },
    },
    serviceLifecycle: {

      /** Validate the lifecycle state and generation returned by native supervision. */
      async observe() {
        return validateLifecycleObservation(
          await invoke<unknown>("service_lifecycle_observe"),
        );
      },

      /** Submit an explicit lifecycle action and validate its accepted operation identity. */
      async request(operation, confirmationId) {
        return validateOperationAccepted(
          await invoke<unknown>("service_lifecycle_request", {
            operation,
            confirmationId,
          }),
        );
      },

      /** Observe native sidecar exits and clean up even when disposal precedes asynchronous listener registration. */
      subscribeDisconnected(listener) {
        let active = true;
        let unsubscribe: (() => void) | undefined;
        void listen<void>("orchestra-sidecar-exited", () => {
          if (active) listener();
        }).then((unlisten) => {
          if (active) {
            unsubscribe = unlisten;
          } else {
            unlisten();
          }
        });

        return () => {
          active = false;
          unsubscribe?.();
        };
      },
    },
    runtimeDependencies: createRuntimeDependenciesPort(),
    diagnostics: {

      /** Record a bounded diagnostic and validate its returned identifier. */
      async record(request) {
        return validateDiagnosticReceipt(
          await invoke<unknown>("diagnostics_record", { request }),
        );
      },

      /** Request native navigation to the diagnostic location. */
      async reveal() {
        await invoke("diagnostics_reveal");
      },

      /** Open the native save flow for the confirmed export and validate its bounded outcome. */
      async saveSupportBundle(request) {
        return validateSupportBundleSaveOutcome(
          await invoke<unknown>("support_bundle_save", { request }),
        );
      },
    },
    keychain: {

      /** Delegate credential entry to native UI and return only the vault reference and version. */
      async beginSecureEntry(request) {
        return await invoke("credential_begin_secure_entry", { request });
      },

      /** Delegate version-fenced credential rotation to native UI. */
      async rotateSecureEntry(request) {
        return await invoke("credential_rotate_secure_entry", { request });
      },

      /** Request native deletion using the caller’s credential reference and vault fence. */
      async delete(request) {
        await invoke("credential_delete", { request });
      },

      /** Retrieve the native vault reference/version without reading the secret into the renderer. */
      async metadata(credentialRef) {
        return await invoke("credential_metadata", { credentialRef });
      },
    },
    projectWorkspaceSelection: {

      /** Run the validated native folder-selection flow for the requested mode. */
      async select(mode) {
        return selectProjectWorkspace(mode);
      },
    },
    projectArchiveSelection: {

      /** Run the validated native save or open dialog for a project file. */
      async select(mode, suggestedName) {
        return selectProjectArchive(mode, suggestedName);
      },
    },
    notifications: {

      /** Forward service-authored attention to the native notification gate. */
      async presentAttention(request) {
        return await invoke("notification_present_attention", { request });
      },
    },
    deepLinks: {

      /** Drain routes queued by native activation before renderer listeners were ready. */
      async takePending() {
        return await invoke<readonly string[]>("deep_link_take_pending");
      },

      /** Deliver string route events while active and release listeners registered after disposal. */
      subscribe(listener) {
        let active = true;
        let unsubscribe: (() => void) | undefined;
        void listen<string>("orchestra-deep-link", (event) => {
          if (active && typeof event.payload === "string") {
            listener(event.payload);
          }
        }).then((unlisten) => {
          if (active) {
            unsubscribe = unlisten;
          } else {
            unlisten();
          }
        });

        return () => {
          active = false;
          unsubscribe?.();
        };
      },
    },
    fileReveal: { revealAuthorizedExport: notImplemented },
    updates: {
      observe: notImplemented,
      requestCheck: notImplemented,
      requestInstall: notImplemented,
    },
    deliveryPreview: {

      /** Ask native code to create a Preview surface for the supplied project generation and admitted URL. */
      async open(request) {
        await invoke("delivery_preview_webview_open", { request });
      },

      /** Update native Preview geometry and visibility under its project-generation fence. */
      async layout(request) {
        await invoke("delivery_preview_webview_layout", { request });
      },

      /** Tell native Preview whether privileged shell UI currently obscures it. */
      async setShellObscured(obscured) {
        await invoke("delivery_preview_webview_set_shell_obscured", { obscured });
      },

      /** Close a project’s native Preview surface. */
      async close(projectId) {
        await invoke("delivery_preview_webview_close", { projectId });
      },

      /** Capture only the visible generated application's native child. */
      async capture(request) {
        return await invoke<ArrayBuffer>("delivery_preview_webview_capture", { request });
      },
      /** Read bounded native document state for the exact Preview generation. */
      async probeReadiness(request) {
        return await invoke("delivery_preview_webview_probe_readiness", { request });
      },
    },
    designView: {

      /** ADR-404: ask native code to show a design view link in the isolated design view. */
      async open(request) {
        await invoke("design_view_webview_open", { request });
      },

      /** Update the design view's geometry, zoom and visibility under its project-session fence. */
      async layout(request) {
        await invoke("design_view_webview_layout", { request });
      },

      /** Tell the design view whether privileged shell UI currently obscures it. */
      async setShellObscured(obscured) {
        await invoke("design_view_webview_set_shell_obscured", { obscured });
      },

      /** Close a project's design view. */
      async close(projectId) {
        await invoke("design_view_webview_close", { projectId });
      },

      /** Deliver each well-formed screen report; a malformed event is dropped. */
      subscribeScreens(listener) {
        let active = true;
        let unsubscribe: (() => void) | undefined;
        void listen<unknown>("orchestra-design-view-screen", (event) => {
          const screen = validateDesignViewScreen(event.payload);
          if (active && screen !== undefined) listener(screen);
        }).then((unlisten) => {
          if (active) unsubscribe = unlisten;
          else unlisten();
        });
        return () => {
          active = false;
          unsubscribe?.();
        };
      },
    },
    browserTabs: {

      /** Create a native browser tab whose URL is checked by native policy. */
      async open(request) {
        await invoke("browser_tab_webview_open", { request });
      },

      /** Set the native tab’s bounds and visibility. */
      async layout(request) {
        await invoke("browser_tab_webview_layout", { request });
      },

      /** Request navigation through the native tab’s URL guard. */
      async navigate(tabId, url) {
        await invoke("browser_tab_webview_navigate", { tabId, url });
      },

      /** Navigate backward using the native tab’s own history. */
      async back(tabId) {
        await invoke("browser_tab_webview_back", { tabId });
      },

      /** Navigate forward using the native tab’s own history. */
      async forward(tabId) {
        await invoke("browser_tab_webview_forward", { tabId });
      },

      /** Reload the selected native browser surface. */
      async reload(tabId) {
        await invoke("browser_tab_webview_reload", { tabId });
      },

      /** Destroy the selected native browser surface. */
      async close(tabId) {
        await invoke("browser_tab_webview_close", { tabId });
      },
    },
  };
}

/** Wrap native window actions with validated observations and diagnostic references on failure. */
export function createWindowChromePort(
  invokeCommand: (command: string, args?: { readonly request: { readonly action: import("./ports.js").WindowChromeAction } | { readonly code: "APP_WINDOW_CHROME_FAILED"; readonly severity: "error"; readonly reasonCode: string } }) => Promise<unknown> = invoke,
): import("./ports.js").WindowChromePort {

  /** Attempt bounded diagnostic persistence while retaining the original window failure if recording also fails. */
  const report = async (reasonCode: string): Promise<never> => {
    let diagnosticId: string | undefined;
    try {
      const receipt = validateDiagnosticReceipt(await invokeCommand("diagnostics_record", {
        request: { code: "APP_WINDOW_CHROME_FAILED", severity: "error", reasonCode },
      }));
      diagnosticId = receipt.diagnosticId;
    } catch { /* Diagnostic persistence must not replace the original operation failure. */ }
    throw Object.assign(new Error(reasonCode), { diagnosticId });
  };
  return {

    /** Read and validate window chrome, reporting a bounded observation failure if native invocation or validation fails. */
    async observe() {
      try { return validateWindowChromeState(await invokeCommand("window_chrome_observe")); }
      catch { return report("WINDOW_CHROME_OBSERVE_FAILED"); }
    },

    /** Apply one window action and preserve a diagnostic reference if it fails. */
    async request(action) {
      try { await invokeCommand("window_chrome_request", { request: { action } }); }
      catch { return report("WINDOW_CHROME_ACTION_FAILED"); }
    },
  };
}

/** Require exactly four boolean chrome fields before exposing native state to the UI. */
export function validateWindowChromeState(value: unknown): import("./ports.js").WindowChromeState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("WINDOW_CHROME_RESPONSE_INVALID");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 4 || typeof record.supported !== "boolean" || typeof record.development !== "boolean" ||
    typeof record.decorated !== "boolean" || typeof record.maximized !== "boolean") throw new Error("WINDOW_CHROME_RESPONSE_INVALID");
  return { supported: record.supported, development: record.development, decorated: record.decorated, maximized: record.maximized };
}

/** Validate the requested picker mode and require any selected result to echo that mode. */
export async function selectProjectWorkspace(
  mode: import("./ports.js").ProjectWorkspaceSelectionMode,
  invokeCommand: (command: string, args: { readonly mode: import("./ports.js").ProjectWorkspaceSelectionMode }) => Promise<unknown> = invoke,
): Promise<import("./ports.js").ProjectWorkspaceSelectionOutcome> {
  if (mode !== "useFolder" && mode !== "importFolder") throw new Error("PROJECT_WORKSPACE_SELECTION_REQUEST_INVALID");
  const result = validateProjectWorkspaceSelectionOutcome(await invokeCommand("project_workspace_select", { mode }));
  if (result.status === "selected" && result.mode !== mode) throw new Error("PROJECT_WORKSPACE_SELECTION_RESPONSE_INVALID");
  return result;
}

/** Accept cancellation or a bounded opaque selection and optional validated inspection, rejecting extra top-level fields. */
export function validateProjectWorkspaceSelectionOutcome(
  value: unknown,
): import("./ports.js").ProjectWorkspaceSelectionOutcome {

  /** Use one stable error for malformed picker results. */
  const fail = (): never => { throw new Error("PROJECT_WORKSPACE_SELECTION_RESPONSE_INVALID"); };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail();
  const record = value as Record<string, unknown>;
  if (record.status === "cancelled" && Object.keys(record).length === 1) return { status: "cancelled" };
  if (Object.keys(record).some((key) => !["status", "mode", "selectionId", "label", "inspection"].includes(key)) || record.status !== "selected" ||
    (record.mode !== "useFolder" && record.mode !== "importFolder") ||
    typeof record.selectionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(record.selectionId) ||
    typeof record.label !== "string" || record.label.trim().length === 0 || record.label.length > 255 ||
    record.label === "." || record.label === ".." || /[\/\\\x00-\x1f\x7f]/u.test(record.label)) return fail();
  let inspection: import("./ports.js").ProjectWorkspaceInspection | undefined;
  if (record.inspection !== undefined) {
    try { inspection = validateProjectWorkspaceInspection(record.inspection); } catch { return fail(); }
  }
  return { status: "selected", selectionId: record.selectionId, label: record.label, mode: record.mode,
    ...(inspection === undefined ? {} : { inspection }) };
}

/** ADR-353: validate the requested dialog mode and require a picked file to echo it. */
export async function selectProjectArchive(
  mode: import("./ports.js").ProjectArchiveSelectionMode,
  suggestedName?: string,
  invokeCommand: (command: string, args: { readonly mode: import("./ports.js").ProjectArchiveSelectionMode; readonly suggestedName?: string }) =>
    Promise<unknown> = invoke,
): Promise<import("./ports.js").ProjectArchiveSelectionOutcome> {
  if ((mode !== "exportArchive" && mode !== "importArchive") ||
    (suggestedName !== undefined && (typeof suggestedName !== "string" || suggestedName.length > 256))) {
    throw new Error("PROJECT_ARCHIVE_SELECTION_REQUEST_INVALID");
  }
  const result = validateProjectArchiveSelectionOutcome(await invokeCommand("project_archive_select",
    { mode, ...(suggestedName === undefined ? {} : { suggestedName }) }));
  if (result.status === "selected" && result.mode !== mode) throw new Error("PROJECT_ARCHIVE_SELECTION_RESPONSE_INVALID");
  return result;
}

/** Accept cancellation or a grant the shared wire contract admits, rejecting any other field such as a path. */
export function validateProjectArchiveSelectionOutcome(value: unknown): import("./ports.js").ProjectArchiveSelectionOutcome {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("PROJECT_ARCHIVE_SELECTION_RESPONSE_INVALID");
  const { status, ...selection } = value as Record<string, unknown>;
  if (status === "cancelled" && Object.keys(selection).length === 0) return { status: "cancelled" };
  if (status !== "selected") throw new Error("PROJECT_ARCHIVE_SELECTION_RESPONSE_INVALID");
  try {
    return { status: "selected", ...parseProjectArchiveSelection(selection) };
  } catch {
    throw new Error("PROJECT_ARCHIVE_SELECTION_RESPONSE_INVALID");
  }
}

/** Return cancellation or validated export size, digest and record counts without exposing the saved host path. */
function validateSupportBundleSaveOutcome(
  value: unknown,
): import("../core/support-bundle.js").SupportBundleSaveOutcome {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("INVALID_SUPPORT_BUNDLE_SAVE_OUTCOME");
  }
  const record = value as Record<string, unknown>;
  if (record.status === "cancelled") return { status: "cancelled" };
  if (
    record.status !== "created"
    || !Number.isSafeInteger(record.bytes)
    || (record.bytes as number) < 1
    || !Number.isSafeInteger(record.records)
    || (record.records as number) < 0
    || !Number.isSafeInteger(record.omittedRecords)
    || (record.omittedRecords as number) < 0
    || typeof record.sha256 !== "string"
    || !/^[a-f0-9]{64}$/u.test(record.sha256)
  ) {
    throw new Error("INVALID_SUPPORT_BUNDLE_SAVE_OUTCOME");
  }
  return {
    status: "created",
    bytes: record.bytes as number,
    sha256: record.sha256,
    records: record.records as number,
    omittedRecords: record.omittedRecords as number,
  };
}

/** Require a diagnostic-shaped identifier from native persistence. */
function validateDiagnosticReceipt(value: unknown): {
  readonly diagnosticId: string;
} {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !("diagnosticId" in value) ||
    typeof value.diagnosticId !== "string" ||
    !/^diagnostic-[0-9a-f-]{36}$/.test(value.diagnosticId)
  ) {
    throw new Error("INVALID_DIAGNOSTIC_RECEIPT");
  }
  return { diagnosticId: value.diagnosticId };
}

/** Require a credential-free IPv4 loopback HTTP root URL and bounded nonempty connection metadata. */
function validateBootstrap(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("INVALID_CONNECTION_BOOTSTRAP");
  }
  const record = value as Record<string, unknown>;
  const serviceBaseUrl = requiredString(record.serviceBaseUrl);
  const parsedUrl = new URL(serviceBaseUrl);
  if (record.requiresPolicyReload !== undefined && typeof record.requiresPolicyReload !== "boolean") {
    throw new Error("INVALID_CONNECTION_BOOTSTRAP");
  }
  if (
    parsedUrl.protocol !== "http:" ||
    parsedUrl.hostname !== "127.0.0.1" ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    parsedUrl.pathname !== "/" ||
    parsedUrl.search !== "" ||
    parsedUrl.hash !== ""
  ) {
    throw new Error("INVALID_CONNECTION_BOOTSTRAP");
  }
  return {
    serviceBaseUrl,
    sessionAuthorization: requiredString(record.sessionAuthorization),
    contractVersion: requiredString(record.contractVersion),
    serviceVersion: requiredString(record.serviceVersion),
    instanceId: requiredString(record.instanceId),
    ...(record.requiresPolicyReload === undefined ? {} : { requiresPolicyReload: record.requiresPolicyReload }),
  };
}

/** Bound each required bootstrap string before admitting it to the renderer connection. */
function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 8_192) {
    throw new Error("INVALID_CONNECTION_BOOTSTRAP");
  }
  return value;
}

const LIFECYCLE_STATES = new Set([
  "unknown",
  "absent",
  "installing",
  "stopped",
  "starting",
  "ready",
  "incompatible",
  "unhealthy",
  "quiescing",
  "backing_up",
  "upgrading",
  "migrating",
  "recovery_required",
]);

/** Require a known lifecycle state and nonnegative generation, retaining only valid optional operation and reason codes. */
export function validateLifecycleObservation(value: unknown): {
  readonly state: string;
  readonly generation: number;
  readonly operationId?: string;
  readonly reason?: string;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("INVALID_LIFECYCLE_OBSERVATION");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.state !== "string" ||
    !LIFECYCLE_STATES.has(record.state) ||
    !Number.isSafeInteger(record.generation) ||
    (record.generation as number) < 0
  ) {
    throw new Error("INVALID_LIFECYCLE_OBSERVATION");
  }
  const operationId = optionalOperationId(record.operationId);
  const reason = optionalReason(record.reason);
  return {
    state: record.state,
    generation: record.generation as number,
    ...(operationId === undefined ? {} : { operationId }),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** Validate the opaque lifecycle operation identifier returned by native admission. */
export function validateOperationAccepted(value: unknown): {
  readonly operationId: string;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("INVALID_LIFECYCLE_OPERATION");
  }

  const operationId = (value as Record<string, unknown>).operationId;
  if (
    typeof operationId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(operationId)
  ) {
    throw new Error("INVALID_LIFECYCLE_OPERATION");
  }
  return { operationId };
}

/** ADR-404: a design view screen report with exactly its project, session and screen id (or none for the first); otherwise undefined. */
export function validateDesignViewScreen(value: unknown): import("./ports.js").DesignViewScreenEvent | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { projectId, sessionGeneration, screen, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(projectId)
    || typeof sessionGeneration !== "number" || !Number.isSafeInteger(sessionGeneration) || sessionGeneration < 1
    || (screen !== null && screen !== undefined && (typeof screen !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(screen)))) {
    return undefined;
  }
  return { projectId, sessionGeneration, ...(typeof screen === "string" ? { screen } : {}) };
}

/** Constrain the native dependency state after validating pack metadata. */
function validateRuntimeDependencyObservation(
  value: unknown,
): import("./ports.js").RuntimeDependencyObservation {
  const record = runtimeDependencyRecord(value);
  if (!new Set(["notInstalled", "installing", "installed"]).has(record.state as string)) {
    throw new Error("INVALID_RUNTIME_DEPENDENCY_OBSERVATION");
  }
  return record as unknown as import("./ports.js").RuntimeDependencyObservation;
}

/** Keep installation progress current across asynchronous event registration and a missed terminal event. */
export function createRuntimeDependenciesPort(
  invokePort: typeof invoke = invoke,
  listenPort: (listener: (status: unknown) => void) => Promise<() => void> = (listener) =>
    listen<unknown>("orchestra-runtime-dependencies", (event) => listener(event.payload)),
): NonNullable<ShellPorts["runtimeDependencies"]> {
  const status = async () => validateRuntimeSetupStatus(await invokePort<unknown>("runtime_dependencies_status"));
  return {
    async observe() { return validateRuntimeDependencyObservation(await invokePort<unknown>("runtime_dependencies_observe")); },
    status,
    subscribe(listener) {
      let active = true;
      let unsubscribe: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let eventGeneration = 0;
      let latestState: import("./ports.js").RuntimeSetupStatus["state"] | undefined;
      let reading = false;
      const schedule = () => {
        clearTimeout(timer); timer = undefined;
        // The native status is a cheap in-memory snapshot, not a file audit or an installation request.
        if (active && latestState === "running") timer = setTimeout(() => { timer = undefined; void reconcile(); }, 2_000);
      };
      const deliver = (next: import("./ports.js").RuntimeSetupStatus) => {
        if (!active) return;
        latestState = next.state;
        listener(next);
        schedule();
      };
      const reconcile = async () => {
        if (!active || reading) return;
        reading = true;
        const observedGeneration = eventGeneration;
        try {
          const next = await status();
          // An event delivered after this read began is newer than its snapshot.
          if (active && eventGeneration === observedGeneration) deliver(next);
        } catch { /* Preserve observed progress; a later native event or status read can reconcile it. */ }
        finally { reading = false; schedule(); }
      };
      void listenPort((payload) => {
        if (!active) return;
        let next: import("./ports.js").RuntimeSetupStatus;
        try { next = validateRuntimeSetupStatus(payload); } catch { return; }
        eventGeneration += 1;
        deliver(next);
      }).then((unlisten) => {
        if (!active) { unlisten(); return; }
        unsubscribe = unlisten;
        // Read after registration: completion may have happened before this listener existed.
        void reconcile();
      }).catch(() => { if (active) void reconcile(); });
      return () => { if (!active) return; active = false; clearTimeout(timer); unsubscribe?.(); };
    },
    async install() { await invokePort("runtime_dependencies_install"); },
    async installFromFolder() { return (await invokePort<unknown>("runtime_dependencies_install_from_folder")) === true; },
  };
}

/** ADR-329: admit only the closed setup states, safe byte counts and closed reason codes. */
export function validateRuntimeSetupStatus(value: unknown): import("./ports.js").RuntimeSetupStatus {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_RUNTIME_SETUP_STATUS");
  const { state, stage, code, completedBytes, totalBytes } = value as Record<string, unknown>;
  const keys = Object.keys(value).sort().join(",");
  const count = (field: unknown): field is number => typeof field === "number" && Number.isSafeInteger(field) && field >= 0;
  if ((state === "idle" || state === "installed") && keys === "state") return { state };
  if (state === "failed" && keys === "code,state" && typeof code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/u.test(code)) {
    return { state, code };
  }
  if (state === "running" && keys === "completedBytes,stage,state,totalBytes" && (stage === "downloading" || stage === "verifying")
    && count(completedBytes) && count(totalBytes) && completedBytes <= totalBytes) {
    return { state, stage, completedBytes, totalBytes };
  }
  throw new Error("INVALID_RUNTIME_SETUP_STATUS");
}

/** Require positive safe pack/byte counts and a boolean restart flag, projecting only the expected metadata. */
function runtimeDependencyRecord(value: unknown): {
  state: unknown;
  packCount: number;
  downloadBytes: number;
  installedBytes: number;
  restartRequired: boolean;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("INVALID_RUNTIME_DEPENDENCY_OBSERVATION");
  }
  const record = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(record.packCount) || (record.packCount as number) < 1 ||
    !Number.isSafeInteger(record.downloadBytes) || (record.downloadBytes as number) < 1 ||
    !Number.isSafeInteger(record.installedBytes) || (record.installedBytes as number) < 1 ||
    typeof record.restartRequired !== "boolean"
  ) throw new Error("INVALID_RUNTIME_DEPENDENCY_OBSERVATION");
  return {
    state: record.state,
    packCount: record.packCount as number,
    downloadBytes: record.downloadBytes as number,
    installedBytes: record.installedBytes as number,
    restartRequired: record.restartRequired,
  };
}

/** Validate an optional lifecycle operation identifier without inventing one. */
function optionalOperationId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(value)
  ) {
    throw new Error("INVALID_LIFECYCLE_OBSERVATION");
  }
  return value;
}

/** Validate an optional bounded uppercase lifecycle reason code. */
function optionalReason(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !/^[A-Z][A-Z0-9_]{2,63}$/.test(value)
  ) {
    throw new Error("INVALID_LIFECYCLE_OBSERVATION");
  }
  return value;
}

/** Expose only a bounded navigation ID; no project data or path crosses native IPC. */
export function createProjectNavigationPort(invokePort: typeof invoke = invoke): NonNullable<ShellPorts["projectNavigation"]> {
  const valid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
  return {
    async read() {
      const value: unknown = await invokePort("project_navigation_read");
      if (value === null) return undefined;
      if (!valid(value)) throw new Error("PROJECT_NAVIGATION_INVALID");
      return value;
    },
    async write(projectId) {
      if (!valid(projectId)) throw new Error("PROJECT_NAVIGATION_INVALID");
      await invokePort("project_navigation_write", { projectId });
    },
  };
}
