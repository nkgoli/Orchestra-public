/** Checks the fixed authentication-driver catalog and readiness projection from exact credential references. */

import assert from "node:assert/strict";
import { ProviderAuthDriverRegistry } from "../../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies public driver metadata, subscription observations, and a scripted API credential observer. */
export async function verifyContract() {
  /** Supplies mutable CLI authentication observations without probing installed runtimes. */
  class FakeReadiness {
    observations = [
      {
        runtimeKind: "codex-cli",
        displayName: "Codex",
        state: "loginRequired",
        reason: "loginRequired",
        version: "1.2.3",
      },
      {
        runtimeKind: "claude-code-cli",
        displayName: "Claude",
        state: "available",
        reason: "authenticated",
        version: "2.3.4",
      },
    ];

    /** Returns a defensive copy of the scripted observations. */
    snapshot() { return structuredClone(this.observations); }

    /** Reuses the scripted snapshot in place of a live readiness probe. */
    async refresh() { return this.snapshot(); }
  }

  await assertContractCase("ADR-119/FR-EXT-001: closed registry exposes fixed identities, never commands or paths", async () => {
    const registry = new ProviderAuthDriverRegistry(new FakeReadiness());
    const drivers = await registry.listDrivers();
    assert.deepEqual(drivers.map(({ driverId }) => driverId), [
      "custom.api",
      "openrouter.api",
      "codex.subscription",
      "claude.subscription",
      "muse.subscription",
      "nvidia.kimi-api",
    ]);
    for (const driver of drivers) {
      assert.equal("command" in driver, false);
      assert.equal("executable" in driver, false);
      assert.equal("arguments" in driver, false);
      assert.equal("environment" in driver, false);
      assert.equal("url" in driver, false);
      assert.equal(driver.loginQualified, ["custom.api", "nvidia.kimi-api", "openrouter.api"].includes(driver.driverId));
      assert.equal(driver.disconnectQualified, ["custom.api", "nvidia.kimi-api", "openrouter.api"].includes(driver.driverId));
    }
  });

  await assertContractCase("ADR-136/FR-EXT-001: NVIDIA verifies only an exact opaque credential binding", async () => {
    const calls = [];
    const registry = new ProviderAuthDriverRegistry(
      new FakeReadiness(),
      ["nvidia.kimi-api"],

      async (credential) => {
        calls.push(structuredClone(credential));
        return {
          installationState: "installed",
          authenticationState: "ready",
          reason: "authenticated",
          runtimeVersion: "nvidia-openai-compatible-v1",
        };
      },
    );
    assert.deepEqual(await registry.observe("nvidia.kimi-api"), {
      installationState: "installed",
      authenticationState: "signedOut",
      reason: "loginRequired",
      runtimeVersion: "nvidia-openai-compatible-v1",
    });
    const credential = {
      providerProfileId: "provider-profile:1",
      credentialRef: "credential:opaque-1",
      vaultVersion: 2,
      profileRevision: 3,
    };
    assert.equal(
      (await registry.observe("nvidia.kimi-api", credential)).authenticationState,
      "ready",
    );
    assert.deepEqual(calls, [credential]);
  });

  await assertContractCase("ADR-119/FR-RUNTIME-005: readiness is observed, not inferred from driver exit", async () => {
    const readiness = new FakeReadiness();
    const registry = new ProviderAuthDriverRegistry(readiness);
    assert.deepEqual(await registry.observe("codex.subscription"), {
      installationState: "installed",
      authenticationState: "signedOut",
      reason: "loginRequired",
      runtimeVersion: "1.2.3",
    });
    assert.deepEqual(await registry.observe("claude.subscription"), {
      installationState: "installed",
      authenticationState: "ready",
      reason: "authenticated",
      runtimeVersion: "2.3.4",
    });
    readiness.observations.push({ runtimeKind: "muse-code-cli", displayName: "Muse Code",
      state: "loginRequired", reason: "loginRequired", version: "1.4.6" });
    const muse = (await registry.listDrivers()).find(({ driverId }) => driverId === "muse.subscription");
    assert.equal(muse.providerKind, "muse");
    assert.equal(muse.runtimeKind, "muse-code-cli");
    assert.equal(muse.loginQualified, false);
    assert.equal(muse.disconnectQualified, false);
    assert.equal((await registry.observe("muse.subscription")).authenticationState, "signedOut");
    readiness.observations.at(-1).state = "available";
    readiness.observations.at(-1).reason = "authenticated";
    assert.deepEqual(await registry.observe("muse.subscription"), {
      installationState: "installed", authenticationState: "ready", reason: "authenticated", runtimeVersion: "1.4.6",
    });
    await assert.rejects(registry.observe("user.supplied"), {
      message: "PROVIDER_AUTH_DRIVER_NOT_FOUND",
    });
  });
}
