/** Select the browser or desktop shell and defer loading Tauri code until a native operation is requested. */

import type { ShellPorts } from "./ports.js";
import { createBrowserShell } from "./browser-shell.js";

declare global {
  interface Window {
    /** Tauri injects this only into its privileged packaged WebView. */
    __TAURI_INTERNALS__?: unknown;
    __ORCHESTRA_DEV_BOOTSTRAP__?: {
      readonly serviceBaseUrl: string;
      readonly sessionAuthorization: string;
      readonly contractVersion: string;
      readonly serviceVersion: string;
      readonly instanceId: string;
    };
  }
}

/** Choose lazy native capabilities when Tauri is present, otherwise use injected development bootstrap or a deliberately unavailable connection. */
export function resolveShellPorts(): ShellPorts {
  if (isTauriRuntime()) {
    return lazyTauriShell();
  }
  const bootstrap = window.__ORCHESTRA_DEV_BOOTSTRAP__;
  if (bootstrap === undefined) {
    return unavailableBrowserShell();
  }
  return createBrowserShell({ bootstrap });
}

/** Detect the privileged Tauri injection without importing its native adapter. */
export function isTauriRuntime(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

/** Keep native chrome aligned without exposing a Tauri dependency to the UI. */
export function synchronizeNativeAppearance(
  appearance: "light" | "dark",
): void {
  if (!isTauriRuntime()) return;
  void import("./tauri-bridge.js")
    .then(({ setNativeAppearance }) => setNativeAppearance(appearance))
    .catch(() => {
      // The renderer remains usable if the desktop frame update is unavailable.
    });
}

/** Proxy shell operations through a lazily imported adapter so browser bundles do not eagerly load Tauri APIs. */
function lazyTauriShell(): ShellPorts {

  /** Import caching belongs to the module loader; each proxy call creates a fresh adapter object. */
  const load = async () =>
    (await import("./tauri-bridge.js")).createTauriShell();
  return {
    mcpBrowser: {
      /** Open consent in the system browser through the same guarded native command as the eager adapter. */
      async openAuthorization(url) {
        const browser = (await load()).mcpBrowser;
        if (browser === undefined) throw new Error("SHELL_MCP_BROWSER_UNAVAILABLE");
        await browser.openAuthorization(url);
      },
    },
    agentDownloads: {
      /** Name the agent to the native shell, which opens its own copy of the official address. */
      async open(agent) { await (await load()).agentDownloads!.open(agent); },
    },
    projectNavigation: {
      async read() { return (await load()).projectNavigation!.read(); },
      async write(projectId) { await (await load()).projectNavigation!.write(projectId); },
    },
    windowChrome: {

      /** Load the native adapter before reading this window’s chrome state. */
      async observe() { return (await load()).windowChrome!.observe(); },

      /** Forward the explicit window action through the native shell. */
      async request(action) { return (await load()).windowChrome!.request(action); },
    },
    connection: {

      /** Resolve native connection metadata using the caller’s cancellation signal. */
      async bootstrap(signal) {
        return (await load()).connection.bootstrap(signal);
      },
    },
    serviceLifecycle: {

      /** Read native service lifecycle state after loading the adapter. */
      async observe() {
        return (await load()).serviceLifecycle.observe();
      },

      /** Forward the requested lifecycle operation and its confirmation identity unchanged. */
      async request(operation, confirmationId) {
        return (await load()).serviceLifecycle.request(
          operation,
          confirmationId,
        );
      },

      /** Delay subscription until native loading finishes and suppress registration after disposal. */
      subscribeDisconnected(listener) {
        let active = true;
        let unsubscribe: (() => void) | undefined;
        void load().then((shell) => {
          if (!active) return;
          unsubscribe = shell.serviceLifecycle.subscribeDisconnected?.(listener);
        });

        return () => {
          active = false;
          unsubscribe?.();
        };
      },
    },
    runtimeDependencies: {

      /** Read native runtime dependency metadata without starting installation. */
      async observe() {
        return (await load()).runtimeDependencies!.observe();
      },
      // ADR-329: first-launch setup status and the human's actions, forwarded once the adapter loads.
      async status() {
        return (await load()).runtimeDependencies!.status!();
      },
      async install() {
        await (await load()).runtimeDependencies!.install!();
      },
      async installFromFolder() {
        return (await load()).runtimeDependencies!.installFromFolder!();
      },
      subscribe(listener) {
        let active = true;
        let unsubscribe: (() => void) | undefined;
        void load().then((shell) => { if (active) unsubscribe = shell.runtimeDependencies?.subscribe?.(listener); });
        return () => { active = false; unsubscribe?.(); };
      },
    },
    projectWorkspaceSelection: {

      /** Require the optional native picker before requesting a folder selection. */
      async select(mode) {

        const selection = (await load()).projectWorkspaceSelection;
        if (selection === undefined) {
          throw new Error("SHELL_PROJECT_WORKSPACE_SELECTION_UNAVAILABLE");
        }
        return selection.select(mode);
      },
    },
    projectArchiveSelection: {

      /** Require the optional native dialogs before picking a project file. */
      async select(mode, suggestedName) {
        const selection = (await load()).projectArchiveSelection;
        if (selection === undefined) throw new Error("SHELL_PROJECT_ARCHIVE_SELECTION_UNAVAILABLE");
        return selection.select(mode, suggestedName);
      },
    },
    diagnostics: {

      /** Forward the bounded diagnostic request to native persistence. */
      async record(request) {
        return (await load()).diagnostics.record(request);
      },

      /** Ask the native shell to reveal its diagnostic location. */
      async reveal() {
        return (await load()).diagnostics.reveal();
      },

      /** Forward the confirmed support-export request to the native save flow. */
      async saveSupportBundle(request) {
        return (await load()).diagnostics.saveSupportBundle!(request);
      },
    },
    keychain: {

      /** Open native secure entry without bringing credential bytes into this proxy. */
      async beginSecureEntry(request) {
        return (await load()).keychain.beginSecureEntry(request);
      },

      /** Forward the selected credential reference and expected vault version for native rotation. */
      async rotateSecureEntry(request) {
        return (await load()).keychain.rotateSecureEntry(request);
      },

      /** Forward the explicit credential deletion request unchanged. */
      async delete(request) {
        return (await load()).keychain.delete(request);
      },

      /** Read metadata for an opaque credential reference through the native vault. */
      async metadata(credentialRef) {
        return (await load()).keychain.metadata(credentialRef);
      },
    },
    notifications: {

      /** Pass a service-authored attention request to native notification presentation. */
      async presentAttention(request) {
        return (await load()).notifications.presentAttention(request);
      },
    },
    deepLinks: {

      /** Drain native routes retained before the renderer subscribed. */
      async takePending() {
        return (await load()).deepLinks.takePending();
      },

      /** Register after native loading resolves; the returned disposer calls the unsubscribe function currently installed. */
      subscribe(listener) {
        let unsubscribe: () => void = () => {};
        void load().then((shell) => {
          unsubscribe = shell.deepLinks.subscribe(listener);
        });

        return () => unsubscribe();
      },
    },
    fileReveal: {

      /** Forward the export capability token to the native reveal port. */
      async revealAuthorizedExport(token) {
        return (await load()).fileReveal.revealAuthorizedExport(token);
      },
    },
    updates: {

      /** Ask the native adapter for update availability. */
      async observe() {
        return (await load()).updates.observe();
      },

      /** Forward an explicit update check request. */
      async requestCheck() {
        return (await load()).updates.requestCheck();
      },

      /** Forward the confirmed update installation request. */
      async requestInstall(confirmationId) {
        return (await load()).updates.requestInstall(confirmationId);
      },
    },
    deliveryPreview: {

      /** Open the requested native Preview surface after loading the shell. */
      async open(request) {
        return (await load()).deliveryPreview.open(request);
      },

      /** Forward Preview geometry and visibility with the original project generation. */
      async layout(request) {
        return (await load()).deliveryPreview.layout(request);
      },

      /** Forward the shell-wide overlay state to hide or restore native Preview surfaces. */
      async setShellObscured(obscured) {
        return (await load()).deliveryPreview.setShellObscured(obscured);
      },

      /** Close the native Preview associated with the specified project. */
      async close(projectId) {
        return (await load()).deliveryPreview.close(projectId);
      },

      /** Ask native Preview for bounded document readiness rather than inferring render success. */
      async probeReadiness(request) {
        return (await load()).deliveryPreview.probeReadiness(request);
      },
    },
    designView: {

      /** ADR-404: open the isolated design view after loading the shell. */
      async open(request) {
        return requiredDesignView(await load()).open(request);
      },

      /** Forward the design view's geometry, zoom and visibility with its project session. */
      async layout(request) {
        return requiredDesignView(await load()).layout(request);
      },

      /** Forward the shell-wide overlay state to hide or restore the design view. */
      async setShellObscured(obscured) {
        return requiredDesignView(await load()).setShellObscured(obscured);
      },

      /** Close the design view of the specified project. */
      async close(projectId) {
        return requiredDesignView(await load()).close(projectId);
      },

      /** Subscribe once the shell loads; an unsubscribe before then stops the subscription from starting. */
      subscribeScreens(listener) {
        let active = true;
        let unsubscribe: (() => void) | undefined;
        void load().then((shell) => {
          if (active) unsubscribe = requiredDesignView(shell).subscribeScreens(listener);
        }).catch(() => undefined);
        return () => {
          active = false;
          unsubscribe?.();
        };
      },
    },
    browserTabs: {

      /** Require the browser-tab capability before creating a native surface. */
      async open(request) {
        return requiredBrowserTabs(await load()).open(request);
      },

      /** Forward the selected browser tab’s geometry and visibility. */
      async layout(request) {
        return requiredBrowserTabs(await load()).layout(request);
      },

      /** Submit the requested destination to the native browser tab policy. */
      async navigate(tabId, url) {
        return requiredBrowserTabs(await load()).navigate(tabId, url);
      },

      /** Request backward navigation in the selected native tab. */
      async back(tabId) {
        return requiredBrowserTabs(await load()).back(tabId);
      },

      /** Request forward navigation in the selected native tab. */
      async forward(tabId) {
        return requiredBrowserTabs(await load()).forward(tabId);
      },

      /** Reload the selected native tab through its shell capability. */
      async reload(tabId) {
        return requiredBrowserTabs(await load()).reload(tabId);
      },

      /** Close the selected native tab through its shell capability. */
      async close(tabId) {
        return requiredBrowserTabs(await load()).close(tabId);
      },
    },
  };
}

/** Reject design view operations when the loaded shell does not expose that optional capability. */
function requiredDesignView(shell: ShellPorts): NonNullable<ShellPorts["designView"]> {
  if (shell.designView === undefined) {
    throw new Error("SHELL_DESIGN_VIEW_UNAVAILABLE");
  }
  return shell.designView;
}

/** Reject browser-tab operations when the loaded shell does not expose that optional capability. */
function requiredBrowserTabs(shell: ShellPorts): NonNullable<ShellPorts["browserTabs"]> {
  if (shell.browserTabs === undefined) {
    throw new Error("SHELL_BROWSER_TABS_UNAVAILABLE");
  }
  return shell.browserTabs;
}

/** Supply an intentionally unusable development endpoint so missing bootstrap follows normal connection-failure handling. */
function unavailableBrowserShell(): ShellPorts {
  return createBrowserShell({
    bootstrap: {
      serviceBaseUrl: "http://127.0.0.1:1/",
      sessionAuthorization: "development-bootstrap-unavailable",
      contractVersion: "unavailable",
      serviceVersion: "unavailable",
      instanceId: "unavailable",
    },
  });
}
