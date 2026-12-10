/** Checks the browser shell supplies injected connection data while refusing native side effects and credential readback. */

import { it, expect } from "vitest";
import { createBrowserShell } from "../browser-shell.js";
import { assertUICase } from "../../tests/scenario-case.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:43123/",
  sessionAuthorization: "test-session",
  contractVersion: "1.0.0",
  serviceVersion: "0.1.0",
  instanceId: "instance-1",
};

it("UI-157/NFR-MNT-001: browser-shell scenario", async () => {
  {
    await assertUICase("injects the same ephemeral connection bootstrap without native imports", async () => {
        const shell = createBrowserShell({ bootstrap });
        await expect(
          shell.connection.bootstrap(new AbortController().signal),
        ).resolves.toEqual(bootstrap);
      }, { before: [], after: [] });

    await assertUICase("denies every native side effect by default", async () => {
        const shell = createBrowserShell({ bootstrap });
        await expect(shell.serviceLifecycle.observe()).rejects.toThrow(
          "NATIVE_CAPABILITY_UNAVAILABLE",
        );
        await expect(
          shell.keychain.beginSecureEntry({
            provider: "provider",
            connectionLabel: "connection",
            confirmationId: "confirm-1",
          }),
        ).rejects.toThrow("NATIVE_CAPABILITY_UNAVAILABLE");
        await expect(
          shell.fileReveal.revealAuthorizedExport("token"),
        ).rejects.toThrow("NATIVE_CAPABILITY_UNAVAILABLE");
      }, { before: [], after: [] });

    await assertUICase("has no keychain read-back, list, reveal, or export capability", () => {
        const shell = createBrowserShell({ bootstrap });
        expect(Object.keys(shell.keychain).sort()).toEqual([
          "beginSecureEntry",
          "delete",
          "metadata",
          "rotateSecureEntry",
        ]);
      }, { before: [], after: [] });
  }
}, 120_000);
