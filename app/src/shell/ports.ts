/** Browser-safe contracts for native capabilities; project state and commands remain on the authenticated service transport. */

/** Ephemeral native bootstrap for the authenticated loopback service connection; not persisted project state. */
export interface ConnectionBootstrap {
  readonly serviceBaseUrl: string;
  readonly sessionAuthorization: string;
  readonly contractVersion: string;
  readonly serviceVersion: string;
  readonly instanceId: string;
  /** Native document policy must be rebound to this verified exact origin before HTTP/SSE. */
  readonly requiresPolicyReload?: boolean;
}

/** Supply the connection metadata required before the renderer can use HTTP/SSE. */
export interface ConnectionPort {
  /** Obtain session bootstrap with caller cancellation support defined by the adapter. */
  bootstrap(signal: AbortSignal): Promise<ConnectionBootstrap>;
}

/** Observe or explicitly request native service lifecycle changes using opaque operation identities. */
export interface ServiceLifecyclePort {

  /** Read native lifecycle state, generation and optional operation/reason metadata. */
  observe(): Promise<{
    readonly state: string;
    readonly generation: number;
    readonly operationId?: string;
    readonly reason?: string;
  }>;
  /** Request the exact lifecycle operation with its explicit confirmation identity. */
  request(
    operation: "install" | "start" | "repair" | "stop" | "upgrade",
    confirmationId: string,
  ): Promise<{ readonly operationId: string }>;
  /** Native child supervision signal; no project or process data crosses this seam. */
  subscribeDisconnected?(listener: () => void): () => void;
}

/** Bounded installation metadata for packaged runtime dependencies, without host paths or file contents. */
export interface RuntimeDependencyObservation {
  readonly state: "notInstalled" | "installing" | "installed";
  readonly packCount: number;
  readonly downloadBytes: number;
  readonly installedBytes: number;
  readonly restartRequired: boolean;
}

/** ADR-329: what the window shows while the app installs its agent tools; a state, byte counts and closed codes only. */
export type RuntimeSetupStatus =
  | { readonly state: "idle" | "installed" }
  | {
    readonly state: "running";
    readonly stage: "downloading" | "verifying";
    readonly completedBytes: number;
    readonly totalBytes: number;
  }
  | { readonly state: "failed"; readonly code: string };

/** Observe installed runtime dependency state; ADR-329 adds the native first-launch setup's status and its human actions. */
export interface RuntimeDependenciesPort {
  /** Read packaged dependency installation metadata. */
  observe(): Promise<RuntimeDependencyObservation>;
  /** The latest setup status, for a window that opens after work began. */
  status?(): Promise<RuntimeSetupStatus>;
  /** Each later setup status change. */
  subscribe?(listener: (status: RuntimeSetupStatus) => void): () => void;
  /** Try again or Repair: re-verify every file and replace what is missing or damaged. No argument crosses. */
  install?(): Promise<void>;
  /** Install from a folder the human picks in the native dialog; false when the picker is cancelled. */
  installFromFolder?(): Promise<boolean>;
}

/** Record bounded operational facts and request native reveal/export flows; raw content is outside this port. */
export interface DiagnosticsPort {
  /** Persist only the listed diagnostic fields and return a correlatable diagnostic identifier. */
  record(request: {
    readonly code:
      | "APP_CONNECTION_BOOTSTRAP_FAILED"
      | "APP_SERVICE_START_FAILED"
      | "APP_SERVICE_RECONNECT_STARTED"
      | "APP_SERVICE_RECONNECT_COMPLETED"
      | "APP_SERVICE_RECONNECT_FAILED"
      | "APP_SERVICE_RECONNECT_CANCELLED"
      | "APP_SERVICE_READ_TIMEOUT"
      | "APP_LIVE_UPDATES_CATCHUP"
      | "APP_PROJECT_LOAD_FAILED"
      | "APP_AUTONOMOUS_STATE_LOAD_FAILED"
      | "APP_LIVE_UPDATES_DISCONNECTED"
      | "APP_CREDENTIAL_ACTION_FAILED"
      | "APP_STAFFING_LOAD_FAILED"
      | "APP_STAFFING_COMMAND_FAILED"
      | "APP_REQUIREMENT_REVIEW_FAILED"
      | "APP_PLAN_REVIEW_FAILED"
      | "APP_PROJECT_COMMAND_STARTED"
      | "APP_PROJECT_COMMAND_COMPLETED"
      | "APP_PROJECT_COMMAND_FAILED"
      | "APP_LIVE_UPDATES_CONNECTED"
      | "APP_LIVE_UPDATES_RESUMED"
      | "APP_LIVE_UPDATES_RECONNECTED"
      | "APP_PROJECT_CREATE_FAILED"
      | "APP_PROJECT_DELETE_FAILED"
      | "APP_PROJECT_IMPORT_FAILED"
      | "APP_PROJECT_TEAM_FAILED"
      | "APP_MESSAGE_SEND_FAILED"
      | "APP_ATTACHMENT_UPLOAD_FAILED"
      | "APP_AUTONOMOUS_COMMAND_FAILED"
      | "APP_PROJECT_PROJECTION_MEASURED"
      | "APP_PROJECT_OPENING_CHAT_MEASURED"
      | "APP_PROJECT_INVALIDATION_BATCH_MEASURED"
      | "APP_CODING_AGENT_READINESS_FAILED"
      | "APP_DELIVERY_PREVIEW_FAILED"
      | "APP_WINDOW_CHROME_FAILED"
      | "APP_DELIVERY_PREVIEW_WEBVIEW_READY"
      | "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERY_STARTED"
      | "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERED"
      | "APP_UNHANDLED_ERROR"
      | "APP_UNHANDLED_REJECTION";
    readonly severity: "info" | "warning" | "error";
    readonly reasonCode?: string;
    readonly requestId?: string;
    readonly correlationId?: string;
    readonly operationId?: string;
    readonly durationMs?: number;
    readonly responseBytes?: number;
    readonly invalidationCount?: number;
    readonly reloadCount?: number;
  }): Promise<{ readonly diagnosticId: string }>;
  /** Ask native code to reveal its diagnostic location. */
  reveal(): Promise<void>;
  /** Save the explicitly confirmed support-export scope through native UI. */
  saveSupportBundle?(request: {
    readonly scope: import("../core/support-bundle.js").SupportBundleScope;
    readonly confirmed: import("../core/support-bundle.js").SupportBundlePreview;
  }): Promise<import("../core/support-bundle.js").SupportBundleSaveOutcome>;
}

/** Request native credential entry and version-fenced mutations while keeping secret bytes outside the renderer. */
export interface KeychainPort {
  /** Prompt for a new credential in native UI and return its opaque vault reference. */
  beginSecureEntry(request: {
    readonly provider: string;
    readonly connectionLabel: string;
    readonly confirmationId: string;
  }): Promise<{ readonly credentialRef: string; readonly vaultVersion: number }>;
  /** Replace a credential only against the supplied expected vault version. */
  rotateSecureEntry(request: {
    readonly credentialRef: string;
    readonly expectedVaultVersion: number;
    readonly provider: string;
    readonly connectionLabel: string;
    readonly confirmationId: string;
  }): Promise<{ readonly vaultVersion: number }>;
  /** Delete the referenced credential under its expected version and confirmation. */
  delete(request: {
    readonly credentialRef: string;
    readonly expectedVaultVersion: number;
    readonly connectionLabel: string;
    readonly confirmationId: string;
  }): Promise<void>;
  /** Read vault reference/version metadata without returning credential bytes. */
  metadata(
    credentialRef: string,
  ): Promise<{ readonly credentialRef: string; readonly vaultVersion: number }>;
}

/** Choose between binding the selected folder and importing it into managed project storage. */
export type ProjectWorkspaceSelectionMode = "useFolder" | "importFolder";
/** Opaque native folder-selection identity plus a display label and optional bounded inspection. */
export interface ProjectWorkspaceSelection {
  readonly inspection?: ProjectWorkspaceInspection;
  readonly selectionId: string;
  readonly label: string;
  readonly mode: ProjectWorkspaceSelectionMode;
}
/** Reuse the core’s validated folder-inspection shape at the shell boundary. */
export type ProjectWorkspaceInspection = import("../core/project-workspace-inspection.js").ProjectWorkspaceInspection;
/** Distinguish cancellation from a selected folder without returning its host path. */
export type ProjectWorkspaceSelectionOutcome =
  | { readonly status: "cancelled" }
  | ({ readonly status: "selected" } & ProjectWorkspaceSelection);

/** Native picker; host paths remain in the authenticated native/service boundary. */
export interface ProjectWorkspaceSelectionPort {
  /** Open the native picker and return cancellation or an opaque selection for the chosen mode. */
  select(mode: ProjectWorkspaceSelectionMode): Promise<ProjectWorkspaceSelectionOutcome>;
}

/** ADR-353: pick where an exported project is saved, or which project file to import. */
export type ProjectArchiveSelectionMode = "exportArchive" | "importArchive";
/** Distinguish cancellation from a picked file without returning its host path; the label is the file's name. */
export type ProjectArchiveSelectionOutcome =
  | { readonly status: "cancelled" }
  | { readonly status: "selected"; readonly selectionId: string; readonly label: string; readonly mode: ProjectArchiveSelectionMode };

/** Native save and open dialogs for project files; host paths stay in the authenticated native/service boundary. */
export interface ProjectArchiveSelectionPort {
  /** Open the dialog for the mode; an export suggests the project's name as the file name. */
  select(mode: ProjectArchiveSelectionMode, suggestedName?: string): Promise<ProjectArchiveSelectionOutcome>;
}

/** Present service-authored attention and report native delivery or suppression without deriving attention state. */
export interface NotificationPort {
  /** Present the exact attention generation and route, preserving native deduplication and permission outcomes. */
  presentAttention(request: {
    readonly attentionId: string;
    readonly generation: number;
    readonly deliveryClass: "desktop";
    readonly subject: string;
    readonly category:
      | "approval"
      | "approvalExpiring"
      | "budgetHardStop"
      | "emergencyStop"
      | "runFailed"
      | "runDegraded"
      | "runRecovered"
      | "policyDenied"
      | "finalError";
    readonly severity: "info" | "warning" | "urgent";
    readonly route: string;
  }): Promise<{
    readonly status: "presented" | "deduplicated" | "permissionDenied";
  }>;
}

/** Drain retained native activations and subscribe to subsequent route strings. */
export interface DeepLinkPort {
  /** Consume routes queued before the renderer subscription existed. */
  takePending(): Promise<readonly string[]>;

  /** Observe subsequent native activations and return the listener disposer. */
  subscribe(listener: (route: string) => void): () => void;
}

/** Reveal only an export authorized by an opaque token. */
export interface FileRevealPort {
  /** Request native reveal using an already-authorized export token. */
  revealAuthorizedExport(exportToken: string): Promise<void>;
}

/** Observe updates and request explicit check/install operations; the concrete shell may reject unsupported operations. */
export interface UpdatePort {

  /** Read native update availability and optional version. */
  observe(): Promise<{ readonly state: string; readonly version?: string }>;
  /** Request a fresh native update check. */
  requestCheck(): Promise<void>;
  /** Request installation using the explicit confirmation identifier. */
  requestInstall(confirmationId: string): Promise<void>;
}

/** Shell coordinates and dimensions for positioning a native child surface over its renderer slot. */
export interface DeliveryPreviewWebviewBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Control project-generation-bound native Preview surfaces and their bounded readiness observations. */
export interface DeliveryPreviewWebviewPort {
  /** Create the Preview surface at the supplied project generation, URL and bounds. */
  open(request: {
    readonly projectId: string;
    readonly sessionGeneration: number;
    readonly url: string;
    readonly bounds: DeliveryPreviewWebviewBounds;
  }): Promise<void>;
  /** Update geometry and visibility only for the specified project generation. */
  layout(request: {
    readonly projectId: string;
    readonly sessionGeneration: number;
    readonly bounds: DeliveryPreviewWebviewBounds;
    readonly visible: boolean;
  }): Promise<void>;
  /**
   * Hides every native Preview surface while the privileged shell owns a modal or
   * setup screen. This is deliberately project-independent so a stale Preview from
   * the previously selected project cannot paint above the current DOM.
   */
  setShellObscured(obscured: boolean): Promise<void>;
  /** Close the native surface associated with a project. */
  close(projectId: string): Promise<void>;
  /** On explicit review only. The visible child surface, never a new navigation or desktop capture. */
  capture?(request: { readonly projectId: string; readonly sessionGeneration: number }): Promise<ArrayBuffer>;
  /** Read document loading facts for the exact surface generation. */
  probeReadiness(request: {
    readonly projectId: string;
    readonly sessionGeneration: number;
  }): Promise<DeliveryPreviewDocumentReadiness>;
}

/** Document loading facts used for Preview recovery, not a claim that the delivered app is correct. */
export interface DeliveryPreviewDocumentReadiness {
  readonly readyState: "loading" | "interactive" | "complete";
  readonly path: string;
  readonly bodyChildElementCount: number;
}

/**
 * ADR-404: the native design view, a separate WebView that shows an HTML design from its loopback design view link, fenced by
 * project and view session. The design is laid out at its device's width and drawn smaller to fit by zoom.
 */
export interface DesignViewWebviewPort {
  /** Show a design view link at these bounds; a later link of the same session moves the same view to it. */
  open(request: {
    readonly projectId: string;
    readonly sessionGeneration: number;
    readonly url: string;
    readonly bounds: DeliveryPreviewWebviewBounds;
    readonly zoom: number;
  }): Promise<void>;
  /** Update geometry, zoom and visibility only for the specified project session. */
  layout(request: {
    readonly projectId: string;
    readonly sessionGeneration: number;
    readonly bounds: DeliveryPreviewWebviewBounds;
    readonly zoom: number;
    readonly visible: boolean;
  }): Promise<void>;
  /** Hides the design view while the privileged shell owns a modal or setup screen, project-independently as the Preview's gate. */
  setShellObscured(obscured: boolean): Promise<void>;
  /** Close the design view associated with a project. */
  close(projectId: string): Promise<void>;
  /** The screen each page the view loads shows, as the human clicks through; resolves to the unsubscribe. */
  subscribeScreens(listener: (event: DesignViewScreenEvent) => void): () => void;
}

/** A page the design view loaded: the screen id it shows, or none for the design's first, for the session that opened it. */
export interface DesignViewScreenEvent {
  readonly projectId: string;
  readonly sessionGeneration: number;
  readonly screen?: string;
}

/** Manage native browser surfaces by tab identity, leaving destination policy to native code. */
export interface BrowserTabWebviewPort {
  /** Create a tab surface for the supplied tab identity and requested destination. */
  open(request: {
    readonly tabId: string;
    readonly url: string;
    readonly bounds: DeliveryPreviewWebviewBounds;
  }): Promise<void>;
  /** Update a tab surface’s bounds and visibility. */
  layout(request: {
    readonly tabId: string;
    readonly bounds: DeliveryPreviewWebviewBounds;
    readonly visible: boolean;
  }): Promise<void>;
  /** Request a destination change subject to native URL policy. */
  navigate(tabId: string, url: string): Promise<void>;
  /** Navigate to the tab’s prior history entry. */
  back(tabId: string): Promise<void>;
  /** Navigate to the tab’s next history entry. */
  forward(tabId: string): Promise<void>;
  /** Reload the selected tab’s current document. */
  reload(tabId: string): Promise<void>;
  /** Release the selected native tab surface. */
  close(tabId: string): Promise<void>;
}

/** Bounded native frame capabilities and current maximized state. */
export interface WindowChromeState {
  readonly supported: boolean;
  readonly development: boolean;
  readonly decorated: boolean;
  readonly maximized: boolean;
}

/** Actions restricted to the invoking application window. */
export type WindowChromeAction = "activate" | "restore" | "drag" | "minimize" | "toggleMaximize" | "close";

/** UI-106/157: controls only the invoking desktop window, never project or service state. */
export interface WindowChromePort {
  /** Read frame capabilities and state for the invoking window. */
  observe(): Promise<WindowChromeState>;
  /** Apply an explicit action to the invoking window. */
  request(action: WindowChromeAction): Promise<void>;
}

/** Backup of a navigation coordinate only; the authenticated registry must validate it before use. */
export interface ProjectNavigationPort {
  read(): Promise<string | undefined>;
  write(projectId: string): Promise<void>;
}

/** Open an agent's official download page in the system browser. The shell holds the addresses. */
export interface AgentDownloadsPort {
  /** Rejects when the agent isn't listed or the browser can't be opened. */
  open(agent: import("../core/agent-downloads.js").AgentDownloadId): Promise<void>;
}

/** Inject desktop capabilities into browser-runnable client code; optional ports represent capabilities a shell may omit. */
export interface ShellPorts {
  readonly mcpBrowser?: { openAuthorization(url: string): Promise<void> };
  /** Absent outside the desktop shell, where first start links to the same pages. */
  readonly agentDownloads?: AgentDownloadsPort;
  readonly projectNavigation?: ProjectNavigationPort;
  readonly windowChrome?: WindowChromePort;
  readonly connection: ConnectionPort;
  readonly serviceLifecycle: ServiceLifecyclePort;
  readonly runtimeDependencies?: RuntimeDependenciesPort;
  readonly diagnostics: DiagnosticsPort;
  readonly keychain: KeychainPort;
  readonly projectWorkspaceSelection?: ProjectWorkspaceSelectionPort;
  readonly projectArchiveSelection?: ProjectArchiveSelectionPort;
  readonly notifications: NotificationPort;
  readonly deepLinks: DeepLinkPort;
  readonly fileReveal: FileRevealPort;
  readonly updates: UpdatePort;
  readonly deliveryPreview: DeliveryPreviewWebviewPort;
  /** ADR-404: absent outside the desktop shell, where Design mode shows HTML designs as pictures. */
  readonly designView?: DesignViewWebviewPort;
  readonly browserTabs?: BrowserTabWebviewPort;
}
