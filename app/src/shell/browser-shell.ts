/** Provide injected development connection metadata while refusing native effects in the browser renderer. */

import type { ConnectionBootstrap, ShellPorts } from "./ports.js";

export interface BrowserShellOptions {
  readonly bootstrap: ConnectionBootstrap;
}

/** Browser development implements the exact shell contract and denies native effects. */
export function createBrowserShell(options: BrowserShellOptions): ShellPorts {

  /** Reject native operations explicitly instead of simulating a successful desktop effect. */
  const unavailable = async (): Promise<never> => {
    throw new Error("NATIVE_CAPABILITY_UNAVAILABLE");
  };
  return {
    connection: {

      /** Return a detached copy of injected connection metadata unless the request was already cancelled. */
      async bootstrap(signal) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        return structuredClone(options.bootstrap);
      },
    },
    serviceLifecycle: {
      observe: unavailable,
      request: unavailable,
    },
    diagnostics: {
      record: unavailable,
      reveal: unavailable,
      saveSupportBundle: unavailable,
    },
    keychain: {
      beginSecureEntry: unavailable,
      rotateSecureEntry: unavailable,
      delete: unavailable,
      metadata: unavailable,
    },
    notifications: { presentAttention: unavailable },
    deepLinks: {

      /** Return no native deep links in browser development. */
      async takePending() {
        return [];
      },

      /** Provide an inert unsubscribe callback because browser mode has no native link event source. */
      subscribe() {

        return () => undefined;
      },
    },
    fileReveal: { revealAuthorizedExport: unavailable },
    updates: {
      observe: unavailable,
      requestCheck: unavailable,
      requestInstall: unavailable,
    },
    deliveryPreview: {
      open: unavailable,
      layout: unavailable,
      setShellObscured: unavailable,
      close: unavailable,
      probeReadiness: unavailable,
    },
    browserTabs: {
      open: unavailable,
      layout: unavailable,
      navigate: unavailable,
      back: unavailable,
      forward: unavailable,
      reload: unavailable,
      close: unavailable,
    },
  };
}
