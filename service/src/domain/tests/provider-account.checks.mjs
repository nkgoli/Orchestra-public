/** Checks versioned provider profile transitions and model preferences without retaining credential bytes. */

import assert from "node:assert/strict";
import {
  ProviderAccountInvariantError,
  applyProviderAccountTransition,
  attachProviderCredential,
  cancelProviderLogin,
  createProviderProfile,
  finishProviderVerification,
  markProviderLoginAwaitingHuman,
  removeProviderProfile,
  startProviderLogin,
  startProviderVerification,
  validateProviderModelPreferences,
  validateProviderModelCatalogs,
} from "../../../dist/domain/index.js";
import { FakeProviderAccountFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies login/session fences, credential references, preference replay, and removal tombstones. */
export async function verifyContract() {
  const identity = {
    registryId: "provider-accounts:user:owner",
    tenantId: "tenant-1",
    subjectId: "user:owner",
  };
  const factory = new FakeProviderAccountFactory();

  await assertContractCase("P10PA-05/NFR-REL-001: model preferences replay before profiles and survive profile creation/removal", () => {
    validateProviderModelPreferences({ runtimeKind: "muse-code-cli", enabledModelIds: ["announced-fixture-model"], defaultModelId: "announced-fixture-model" });
    validateProviderModelPreferences({ runtimeKind: "openrouter-api", enabledModelIds: [""], defaultModelId: "" }); // Legacy records still replay.
    const imagePreference = { runtimeKind: "openrouter-api", enabledModelIds: [], defaultModelId: "",
      imageModelId: "google/gemini-3.1-flash-image-preview", imageProviderProfileId: "provider-profile:1" };
    validateProviderModelPreferences(imagePreference);
    assert.throws(() => validateProviderModelPreferences({ ...imagePreference, imageProviderProfileId: "" }), /PROVIDER_IMAGE_MODEL_INVALID/u);
    assert.throws(() => validateProviderModelPreferences({ ...imagePreference, imageModelId: "" }), /PROVIDER_IMAGE_MODEL_INVALID/u);
    assert.throws(() => validateProviderModelPreferences({ ...imagePreference, runtimeKind: "ollama-local" }), /PROVIDER_IMAGE_MODEL_INVALID/u);
    for (const runtimeKind of ["openrouter-api", "ollama-local"]) {
      const choices = Array.from({ length: 300 }, (_, i) => `maker/model-${i}`);
      validateProviderModelPreferences({ runtimeKind, enabledModelIds: choices, defaultModelId: "" });
      validateProviderModelPreferences({ runtimeKind, enabledModelIds: [], defaultModelId: "" });
      assert.throws(() => validateProviderModelPreferences({ runtimeKind, enabledModelIds: choices, defaultModelId: "not-selected" }), /PREFERENCES_INVALID/);
      assert.throws(() => validateProviderModelPreferences({ runtimeKind, enabledModelIds: ["same", "same"], defaultModelId: "" }), /PREFERENCES_INVALID/);
    }
    assert.throws(() => validateProviderModelPreferences({ runtimeKind: "codex-cli", enabledModelIds: [], defaultModelId: "" }), /PREFERENCES_INVALID/);
    const preferences = factory.modelPreferences();
    const one = applyProviderAccountTransition(undefined, {
      type: "orchestra.providerAccount.event.v1", action: "modelPreferencesChanged", previousVersion: 0, modelPreferences: preferences,
    }, identity);
    const two = applyProviderAccountTransition(one, createProviderProfile(one, factory.profile()), identity);
    const three = applyProviderAccountTransition(two, removeProviderProfile(two, {
      providerProfileId: two.profiles[0].id, expectedProfileRevision: 1,
      occurredAt: "2026-09-05T00:00:00.000Z", auditHash: "a".repeat(64),
    }), identity);
    assert.deepEqual(three.modelPreferences, [preferences]);
    assert.equal(three.profiles.length, 0);
    assert.equal(three.version, 3);
    assert.throws(() => applyProviderAccountTransition(three, {
      type: "orchestra.providerAccount.event.v1", action: "modelPreferencesChanged", previousVersion: 0, modelPreferences: preferences,
    }, identity), /not contiguous/);
  });

  await assertContractCase("P10MODELREFRESH-01/FR-RUNTIME-006: refreshed catalogs replay beside preferences without changing selections", () => {
    const preferences = factory.modelPreferences();
    const selected = applyProviderAccountTransition(undefined, {
      type: "orchestra.providerAccount.event.v1", action: "modelPreferencesChanged", previousVersion: 0, modelPreferences: preferences,
    }, identity);
    const catalogs = [{ runtimeKind: "codex-cli", observedAt: "2026-09-23T00:00:00.000Z", models: [
      { id: "gpt-6-sol", label: "GPT-6 Sol", description: "Newly discovered" },
    ] }];
    const restored = applyProviderAccountTransition(selected, {
      type: "orchestra.providerAccount.event.v1", action: "modelCatalogsRefreshed", previousVersion: 1, catalogs,
    }, identity);
    assert.deepEqual(restored.modelPreferences, [preferences]);
    assert.deepEqual(restored.modelCatalogs, catalogs);
    assert.equal(restored.version, 2);
    assert.throws(() => validateProviderModelCatalogs([
      ...catalogs,
      { ...catalogs[0], observedAt: "2026-09-23T00:00:01.000Z" },
    ]), /provider model catalog/u);
    assert.throws(() => validateProviderModelCatalogs([{ ...catalogs[0], models: [{ id: "bad id", label: "Bad" }] }]), /provider model entry/u);
    assert.throws(() => validateProviderModelCatalogs([{ ...catalogs[0], models: [{ id: "gpt-6-sol", label: "Sol", apiKey: "forbidden" }] }]), /provider model entry/u);
  });

  await assertContractCase("ADR-119/FR-EXT-001: an explicit profile login replays through bounded typed states", () => {
    const created = createProviderProfile(undefined, factory.profile());
    const one = applyProviderAccountTransition(undefined, created, identity);
    const started = startProviderLogin(one, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 1,
      sessionId: "provider-auth-session:1",
      occurredAt: "2026-08-30T00:01:00.000Z",
      expiresAt: "2026-08-30T00:16:00.000Z",
    });
    const two = applyProviderAccountTransition(one, started, identity);
    const awaiting = markProviderLoginAwaitingHuman(two, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 2,
      sessionId: "provider-auth-session:1",
      occurredAt: "2026-08-30T00:02:00.000Z",
    });
    const three = applyProviderAccountTransition(two, awaiting, identity);
    const verifying = startProviderVerification(three, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 3,
      sessionId: "provider-auth-session:1",
      occurredAt: "2026-08-30T00:03:00.000Z",
    });
    const four = applyProviderAccountTransition(three, verifying, identity);
    const verified = finishProviderVerification(four, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 4,
      ready: true,
      reason: "authenticated",
      runtimeVersion: "1.2.3",
      occurredAt: "2026-08-30T00:04:00.000Z",
    });
    const five = applyProviderAccountTransition(four, verified, identity);

    assert.deepEqual(
      [one, two, three, four, five].map(({ profiles }) => profiles[0].state),
      ["signedOut", "starting", "awaitingHuman", "verifying", "ready"],
    );
    assert.equal(five.profiles[0].activeSession, undefined);
    assert.equal(five.profiles[0].lastVerifiedAt, "2026-08-30T00:04:00.000Z");
    assert.equal(five.version, 5);
  });

  await assertContractCase("ADR-119/NFR-SEC-001: stale versions, wrong sessions, and concurrent starts fail closed", () => {
    const one = applyProviderAccountTransition(
      undefined,
      createProviderProfile(undefined, factory.profile()),
      identity,
    );
    const started = startProviderLogin(one, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 1,
      sessionId: "provider-auth-session:1",
      occurredAt: "2026-08-30T00:01:00.000Z",
      expiresAt: "2026-08-30T00:16:00.000Z",
    });
    const two = applyProviderAccountTransition(one, started, identity);

    assert.throws(() => startProviderLogin(two, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 2,
      sessionId: "provider-auth-session:2",
      occurredAt: "2026-08-30T00:02:00.000Z",
      expiresAt: "2026-08-30T00:17:00.000Z",
    }), ProviderAccountInvariantError);
    assert.throws(() => markProviderLoginAwaitingHuman(two, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 2,
      sessionId: "provider-auth-session:wrong",
      occurredAt: "2026-08-30T00:02:00.000Z",
    }), ProviderAccountInvariantError);
    assert.throws(() => cancelProviderLogin(two, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 1,
      sessionId: "provider-auth-session:1",
      occurredAt: "2026-08-30T00:02:00.000Z",
    }), ProviderAccountInvariantError);
    assert.throws(() => startProviderVerification(two, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 2,
      sessionId: "provider-auth-session:1",
      occurredAt: "2026-08-30T00:16:00.001Z",
    }), ProviderAccountInvariantError);
  });

  await assertContractCase("ADR-024/119: API-key metadata is an opaque reference plus exact vault version", () => {
    const one = applyProviderAccountTransition(
      undefined,
      createProviderProfile(undefined, factory.profile({
        id: "provider-profile:key",
        authenticationMethod: "apiKey",
        observedState: "signedOut",
        observedReason: "loginRequired",
      })),
      identity,
    );
    const attached = attachProviderCredential(one, {
      providerProfileId: "provider-profile:key",
      expectedProfileRevision: 1,
      credentialRef: "credential:opaque",
      vaultVersion: 7,
      occurredAt: "2026-08-30T00:01:00.000Z",
    });
    const two = applyProviderAccountTransition(one, attached, identity);
    const serialized = JSON.stringify(two);

    assert.equal(two.profiles[0].credentialRef, "credential:opaque");
    assert.equal(two.profiles[0].vaultVersion, 7);
    assert.equal(two.profiles[0].state, "verifying");
    for (const forbidden of ["\"apiKey\":", "token", "authorizationCode", "cookie", "providerOutput"]) {
      assert.equal(serialized.includes(forbidden), false, forbidden);
    }
  });

  await assertContractCase("ADR-119/NFR-PRV-001: removal keeps a content-free audit tombstone", () => {
    const one = applyProviderAccountTransition(
      undefined,
      createProviderProfile(undefined, factory.profile()),
      identity,
    );
    const transition = removeProviderProfile(one, {
      providerProfileId: "provider-profile:1",
      expectedProfileRevision: 1,
      occurredAt: "2026-08-30T00:05:00.000Z",
      auditHash: "a".repeat(64),
    });
    const removed = applyProviderAccountTransition(one, transition, identity);

    assert.deepEqual(removed.profiles, []);
    assert.equal(removed.removals[0].providerProfileId, "provider-profile:1");
    assert.equal("profile" in transition, false);
  });
}
