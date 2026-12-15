// Verifies provider profiles, model catalogs, readiness, credentials, and reconnect behavior.
import { parseModelControls } from "../../../../schemas/wire/index.mjs";
import { validateProviderModelControls } from "../../../dist/domain/index.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ProviderAccountConflictError,
  ProviderAccountDriverError,
  ProviderAccountService,
} from "../../../dist/application/index.js";
import { createDeferredInstalledAcpAgentRuntime } from "../../../dist/composition/sidecar/installed-acp-agent-runtime.js";
import {
  FakeEventStore,
  FakeProviderAuthDriverRegistry,
  fakeProviderAuthDrivers,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import claudeCatalog from "../../../../testkit/fixtures/claude-model-catalog.json" with { type: "json" };

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run provider-account persistence, discovery, preference, and credential contracts. */
export async function verifyContract() {
  const authority = {
    tenantId: "tenant-1",
    subjectId: "user:owner",
    actorId: "user:owner",
    correlationId: "correlation-1",
    classification: ["internal"],
  };

  /** Supplies scoped deterministic IDs for profiles, sessions, and events. */
  class SequentialIds {
    value = 0;

    /** Bind the sequence to one identifier prefix. */
    constructor(prefix) { this.prefix = prefix; }

    /** Return the next scoped identifier. */
    nextId() { return `${this.prefix}:${++this.value}`; }
  }

  /** Simulates installed runtime readiness and model discovery notifications. */
  class FakeReadiness {
    refreshCalls = 0;
    listeners = new Set();
    /** Seed the runtime observations exposed by passive reads. */
    constructor(observations = [{
      runtimeKind: "codex-cli",
      displayName: "Codex",
      state: "available",
      reason: "authenticated",
      version: "1.2.3",
    }, {
      runtimeKind: "claude-code-cli",
      displayName: "Claude Code",
      state: "loginRequired",
      reason: "loginRequired",
      version: "2.3.4",
    }]) {
      this.observations = structuredClone(observations);
    }

    /** Return an immutable readiness snapshot. */
    snapshot() { return structuredClone(this.observations); }

    /** Count and return an explicit readiness refresh. */
    async refresh() {
      this.refreshCalls += 1;
      return this.snapshot();
    }

    /** Return the provider-specific model IDs discovered for a runtime. */
    async refreshModels(runtimeKind) {
      const ids = {
        "openrouter-api": ["maker/model:free", "~maker/moving-latest"],
        "codex-cli": ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex-spark"],
        "claude-code-cli": ["default"],
        "muse-code-cli": ["muse-fixture-model"],
        "github-copilot-cli": ["auto", "claude-sonnet-5", "claude-haiku-4.5", "gpt-5.6-terra", "gpt-5.6-luna",
          "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex", "gpt-5-mini", "mai-code-1.1-flash",
          "mai-code-1-flash-picker", "grok-4.5", "kimi-k3", "kimi-k2.7-code", "grok-4.6", "claude-sonnet-4.6", "mai-code-1-flash"],
      }[runtimeKind];
      return ids.map((id) => ({ id, label: id === "kimi-k2.7-code" ? "Kimi K2.7 Code" : id }));
    }

    /** Register a readiness listener and return its unsubscribe function. */
    subscribe(listener) {
      this.listeners.add(listener);

      return () => this.listeners.delete(listener);
    }

    /** Replace readiness and notify every subscriber. */
    publish(observations) {
      this.observations = structuredClone(observations);
      for (const listener of this.listeners) listener(this.snapshot());
    }
  }

  /** Build a provider-account service over caller-selected fakes and durable events. */
  function createHarness({
    events = new FakeEventStore(),
    referenceCount = 0,
    drivers = new FakeProviderAuthDriverRegistry(),
    readiness = new FakeReadiness(),
    diagnostics,
    modelBrowser,
  } = {}) {
    let now = "2026-08-30T00:00:00.000Z";
    const service = new ProviderAccountService({
      events,
      drivers,
      readiness,
      clock: { now: () => now },
      eventIds: new SequentialIds("event"),
      digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
      profileIds: new SequentialIds("provider-profile"),
      sessionIds: new SequentialIds("provider-auth-session"),
      referenceCount: async () => referenceCount,
      ...(modelBrowser === undefined ? {} : { modelBrowser }),
      ...(diagnostics === undefined ? {} : { diagnostics }),
    });
    return {
      service,
      events,
      drivers,
      readiness,

      /** Move the deterministic clock used by readiness observations. */
      setNow(value) { now = value; },
    };
  }

  /** Build the shared optimistic-concurrency and idempotency fields. */
  function common(expectedVersion, idempotencyKey) {
    return {
      expectedVersion,
      idempotencyKey,
      idempotencyFingerprint: `${idempotencyKey}-fingerprint`.padEnd(64, "0").slice(0, 64),
    };
  }

  await assertContractCase("P10MUSE-03/FR-RUNTIME-002/006/UI-157: Muse models are announced, selected exactly and retained after failed refresh", async () => {
    const readiness = new FakeReadiness([{ runtimeKind: "muse-code-cli", displayName: "Muse Code",
      state: "available", reason: "authenticated", version: "1.4.6" }]);
    const controls = { reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" };
    const announced = [{ id: "muse-fixture-model", label: "Announced Muse model", controls }];
    readiness.refreshModels = async kind => kind === "muse-code-cli" ? structuredClone(announced) : new FakeReadiness().refreshModels(kind);
    const drivers = new FakeProviderAuthDriverRegistry({ drivers: [fakeProviderAuthDrivers.muse], observations: {
      "muse.subscription": { installationState: "installed", authenticationState: "ready", reason: "authenticated", runtimeVersion: "1.4.6" },
    } });
    const harness = createHarness({ readiness, drivers });
    const initial = await harness.service.projection(authority);
    const muse = initial.runtimes.find(({ runtimeKind }) => runtimeKind === "muse-code-cli");
    assert.equal(muse.displayName, "Muse Code");
    assert.equal(muse.state, "ready");
    assert.deepEqual(muse.models.find(({ id }) => id === announced[0].id).controls, controls);
    assert.equal(muse.models.find(({ id }) => id === announced[0].id).enabled, false, "discovery never selects a model");
    assert.equal(initial.launchability[0].profileRequired, false, "Muse owns the signed-in local session");
    await assert.rejects(harness.service.setModelPreferences({ ...common(0, "unannounced-muse"), runtimeKind: "muse-code-cli",
      enabledModelIds: ["made-up-model"], defaultModelId: "made-up-model" }, authority), /PROVIDER_MODEL_NOT_ADVERTISED/);
    await harness.service.setModelPreferences({ ...common(0, "selected-muse"), runtimeKind: "muse-code-cli",
      enabledModelIds: [announced[0].id], defaultModelId: announced[0].id }, authority);
    await harness.service.refreshProjection(authority);
    const saved = await harness.service.load(authority);
    const restarted = createHarness({ readiness, drivers, events: harness.events });
    const restored = (await restarted.service.projection(authority, { cachedOnly: true })).runtimes.find(({ runtimeKind }) => runtimeKind === "muse-code-cli");
    assert.deepEqual(restored.models.find(({ id }) => id === announced[0].id).controls, controls);
    assert.equal(restored.preferences.defaultModelId, announced[0].id);
    readiness.refreshModels = async () => { throw new Error("fixture provider unavailable"); };
    const failed = (await harness.service.refreshProjection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "muse-code-cli");
    assert.equal(failed.modelCatalog.state, "failed");
    assert.equal(failed.preferences.defaultModelId, announced[0].id);
    assert.deepEqual(failed.models.find(({ id }) => id === announced[0].id).controls, controls);
    assert.deepEqual((await harness.service.load(authority)).modelCatalogs, saved.modelCatalogs);
  });

  await assertContractCase("FR-RUNTIME-002/006/UI-157: one Settings refresh adopts the Store CLI and saves its models while an existing session keeps running", async () => {
    const kind = "codex-cli";
    const old = { runtimeKind: kind, program: "fixture/desktop/codex.exe", target: { packageOrBinaryVersion: "codex-cli 0.167.0" } };
    const store = { runtimeKind: kind, program: "fixture/Store/app/resources/codex.exe", target: { packageOrBinaryVersion: "codex-cli 0.177.4" } };
    const ready = { runtimeKind: kind, displayName: "Codex", state: "available", reason: "authenticated", version: "1.13.1" };
    const entered = Promise.withResolvers(), admit = Promise.withResolvers();
    const probes = [], closed = [];
    let observed = old;
    const deferred = createDeferredInstalledAcpAgentRuntime([ready], {
      installedUpdates: { observe: async () => observed },
      async selectedRuntime(selectedKind, profile = observed) {
        if (selectedKind !== kind) throw new Error("PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
        if (profile === store) { entered.resolve(); await admit.promise; }
        const readiness = new FakeReadiness([ready]);
        readiness.refreshModels = async () => {
          probes.push(profile.program);
          const id = profile === old ? "gpt-6.2-astra" : "gpt-6.3-astra";
          return [{ id, label: id }];
        };
        return { readiness, profile: () => profile, sessions: { open: () => ({ program: profile.program }) },
          async close() { closed.push(profile.program); } };
      },
    });
    const { service, events } = createHarness({ readiness: deferred.runtime.readiness });
    const codex = projection => projection.runtimes.find(runtime => runtime.runtimeKind === kind);
    try {
      await service.refreshProjection(authority);
      const held = deferred.runtime.sessions.open({ profile: old });
      observed = store;
      const refresh = service.refreshProjection(authority);
      await entered.promise;
      // Let any racing model lookup run while the replacement is still being checked.
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(probes, [old.program], "the prior CLI must not answer the new Settings refresh");
      assert.equal(deferred.runtime.profile(kind), old);
      assert.equal(held.program, old.program);
      assert.deepEqual(closed, []);
      admit.resolve();
      const fresh = codex(await refresh);
      assert.deepEqual(probes, [old.program, store.program], "discovery waits for the admitted CLI once");
      assert.equal(fresh.models.find(model => model.id === "gpt-6.3-astra")?.available, true);
      assert.equal(fresh.models.find(model => model.id === "gpt-6.3-astra")?.enabled, false);
      assert.equal(deferred.runtime.sessions.open({ profile: store }).program, store.program);
      assert.equal(held.program, old.program);
      assert.deepEqual(closed, []);
      const saved = codex(await createHarness({ events }).service.projection(authority, { cachedOnly: true }));
      assert.equal(saved.models.find(model => model.id === "gpt-6.3-astra")?.available, true);
      await deferred.runtime.readiness.refreshKind(kind);
      assert.equal(probes.length, 2, "an unchanged install never triggers another automatic model probe");
      observed = old;
      await deferred.runtime.readiness.refreshKind(kind);
      await new Promise(resolve => setImmediate(resolve));
      const resumed = codex(await service.projection(authority, { cachedOnly: true }));
      assert.equal(resumed.models.find(model => model.id === "gpt-6.2-astra")?.available, true);
      assert.deepEqual(probes, [old.program, store.program, old.program], "a replacement outside Settings updates the loaded catalog");
      assert.deepEqual(closed, []);
    } finally { admit.resolve(); await deferred.runtime.close(); }
  });

  await assertContractCase("FR-RUNTIME-006: a Codex catalog read in flight before replacement cannot overwrite the new list", async () => {
    const kind = "codex-cli";
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const ready = { runtimeKind: kind, displayName: "Codex", state: "available", reason: "authenticated" };
    const profile = version => ({ runtimeKind: kind, program: "fixture/codex.exe", target: { packageOrBinaryVersion: version } });
    let observed = profile("codex-cli 0.167.0");
    const old = observed;
    const deferred = createDeferredInstalledAcpAgentRuntime([ready], {
      installedUpdates: { observe: async () => observed },
      async selectedRuntime(selectedKind, selected = observed) {
        if (selectedKind !== kind) throw new Error("PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
        const readiness = new FakeReadiness([ready]);
        readiness.refreshModels = async () => {
          if (selected === old) { entered.resolve(); await release.promise; }
          const id = selected === old ? "old-model" : "new-model";
          return [{ id, label: id }];
        };
        return { readiness, profile: () => selected, sessions: {}, async close() {} };
      },
    });
    try {
      const { service } = createHarness({ readiness: deferred.runtime.readiness });
      const refreshing = service.refreshProjection(authority);
      await entered.promise;
      observed = profile("codex-cli 0.177.4");
      await deferred.runtime.readiness.refreshKind(kind);
      release.resolve();
      const codex = (await refreshing).runtimes.find(runtime => runtime.runtimeKind === kind);
      assert.ok(codex.models.some(model => model.id === "new-model" && model.available));
      assert.ok(!codex.models.some(model => model.id === "old-model"));
    } finally { release.resolve(); await deferred.runtime.close(); }
  });

  await assertContractCase("P10LAZYSTART-05/UI-157: one Settings refresh admits each provider once and publishes partial readiness", async () => {
    const kinds = ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli", "openrouter-api", "ollama-local"];
    const calls = [];
    const slow = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const initial = kinds.map(runtimeKind => ({ runtimeKind, displayName: runtimeKind, state: "notInstalled", reason: "notInstalled" }));
    const deferred = createDeferredInstalledAcpAgentRuntime(initial, {
      async selectedRuntime(kind) {
        calls.push(kind);
        if (kind === "ollama-local") { entered.resolve(); await slow.promise; }
        return { backendId: "acp-runtime", readiness: new FakeReadiness([{ runtimeKind: kind, displayName: kind, state: "available", reason: "authenticated" }]),
          sessions: {}, profile: () => undefined, async close() {} };
      },
    });
    const drivers = new FakeProviderAuthDriverRegistry();
    const observedProfiles = [];
    const observe = drivers.observe.bind(drivers);
    drivers.observe = async (...args) => { observedProfiles.push(args[0]); return observe(...args); };
    const harness = createHarness({ readiness: deferred.runtime.readiness, drivers });
    try {
      const cold = await harness.service.projection(authority, { cachedOnly: true });
      assert.ok(cold.runtimes.filter(runtime => kinds.includes(runtime.runtimeKind)).every(runtime => runtime.discoveryState === "notChecked"));
      assert.equal(calls.length, 0, "saved reads never start providers");
      const refreshing = harness.service.refreshProjection(authority);
      await entered.promise;
      assert.ok(observedProfiles.includes("codex.subscription"), "account checks progress while runtime discovery is pending");
      await deferred.runtime.readiness.ensureReady("codex-cli");
      const partial = await harness.service.projection(authority, { cachedOnly: true });
      assert.equal(partial.runtimes.find(runtime => runtime.runtimeKind === "codex-cli").discoveryState, "checked");
      assert.equal(partial.runtimes.find(runtime => runtime.runtimeKind === "ollama-local").discoveryState, "checking");
      slow.resolve();
      const completed = await refreshing;
      assert.deepEqual(calls.sort(), [...kinds].sort(), "model lists join readiness instead of preparing providers twice");
      assert.ok(completed.runtimes.filter(runtime => kinds.includes(runtime.runtimeKind)).every(runtime => runtime.discoveryState === "checked"));
    } finally { slow.resolve(); await deferred.runtime.close(); }
  });

  await assertContractCase("UI-157/FR-RUNTIME-002/006/009: saved picker reads never discover and retain enabled IDs after restart", async () => {
    const readiness = new FakeReadiness([{ runtimeKind: "ollama-local", displayName: "Ollama", state: "available", reason: "authenticated",
      models: [{ id: "selected:cloud", label: "Selected", availability: "admitted", hosting: "cloud" },
        { id: "unchecked:local", label: "Unchecked", availability: "admitted", hosting: "local" }] }]);
    const seed = createHarness({ readiness });
    await seed.service.projection(authority);
    await seed.service.setModelPreferences({ ...common(0, "saved-router"), runtimeKind: "openrouter-api", enabledModelIds: ["~maker/moving-latest"], defaultModelId: "" }, authority);
    await seed.service.setModelPreferences({ ...common(1, "saved-ollama"), runtimeKind: "ollama-local", enabledModelIds: ["selected:cloud"], defaultModelId: "selected:cloud" }, authority);
    const coldReadiness = new FakeReadiness(readiness.snapshot());
    let modelChecks = 0, accountChecks = 0;
    const originalModels = coldReadiness.refreshModels.bind(coldReadiness);
    coldReadiness.refreshModels = async (kind) => { modelChecks++; return originalModels(kind); };
    const drivers = new FakeProviderAuthDriverRegistry();
    const originalObserve = drivers.observe.bind(drivers);
    drivers.observe = async (...args) => { accountChecks++; return originalObserve(...args); };
    const cold = createHarness({ events: seed.events, readiness: coldReadiness, drivers });
    const saved = await cold.service.projection(authority, { cachedOnly: true });
    for (const [kind, id] of [["openrouter-api", "~maker/moving-latest"], ["ollama-local", "selected:cloud"]]) {
      assert.deepEqual(saved.runtimes.find(({ runtimeKind }) => runtimeKind === kind).models.map(({ id }) => id), [id]);
      assert.equal(await cold.service.modelSelectionAllowed(kind, id, authority), true);
    }
    await cold.service.projection(authority, { cachedOnly: true });
    assert.equal(modelChecks, 0);
    assert.equal(accountChecks, 0);
    assert.equal(coldReadiness.refreshCalls, 0);
    cold.service.recordExecutionFailure({ runtimeKind: "openrouter-api", reasonCode: "BACKEND_UNAVAILABLE" });
    const failed = await cold.service.projection(authority, { cachedOnly: true });
    assert.equal(failed.runtimes.find(({ runtimeKind }) => runtimeKind === "openrouter-api").reason, "providerUnavailable", "passive reads do not clear actual execution failures");
    await cold.service.refreshProjection(authority);
    assert.ok(modelChecks > 0);
    assert.equal(coldReadiness.refreshCalls, 1);
    const refreshed = await cold.service.projection(authority, { cachedOnly: true });
    assert.deepEqual(refreshed.runtimes.find(({ runtimeKind }) => runtimeKind === "openrouter-api").models.filter(({ enabled }) => enabled).map(({ id }) => id), ["~maker/moving-latest"]);
    const fresh = createHarness({ readiness });
    const unselected = await fresh.service.projection(authority, { cachedOnly: true });
    assert.deepEqual(unselected.runtimes.find(({ runtimeKind }) => runtimeKind === "ollama-local").models, []);
    const discovered = await fresh.service.refreshProjection(authority);
    for (const kind of ["ollama-local", "openrouter-api"]) {
      assert.ok(discovered.runtimes.find(({ runtimeKind }) => runtimeKind === kind).models.every(({ enabled }) => !enabled), "discovery does not select models on the user's behalf");
    }
    coldReadiness.publish([]);
    assert.equal(await cold.service.modelSelectionAllowed("ollama-local", "selected:cloud", authority), true);
    assert.equal(await cold.service.modelSelectionAllowed("ollama-local", "unchecked:local", authority), false);
    // ADR-238: saved native llama.cpp cannot regain admission through the legacy fallback.
    assert.equal(await cold.service.modelSelectionAllowed("llamacpp-local", "selected:cloud", authority), false);
    assert.equal(await cold.service.modelSelectionAllowed("llamacpp-local", undefined, authority), false);
  });

  await assertContractCase("FR-RUNTIME-002/009: OpenRouter discovery lists models without implicitly selecting them", async () => {
    const { service } = createHarness();
    const projected = (await service.projection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "openrouter-api");
    assert.deepEqual(projected.models.map(({ id }) => id), ["maker/model:free", "~maker/moving-latest"]);
    assert.ok(projected.models.every(({ enabled }) => !enabled));
    assert.deepEqual(projected.preferences, { runtimeKind: "openrouter-api", enabledModelIds: [], defaultModelId: "" });
    assert.equal(await service.modelSelectionAllowed("openrouter-api", "~maker/moving-latest", authority), true);
    assert.equal(await service.modelSelectionAllowed("openrouter-api", undefined, authority), false);
    assert.equal(await service.modelSelectionAllowed("openrouter-api", "maker/absent", authority), false);
    await service.setModelPreferences({ ...common(0, "router-shortlist"), runtimeKind: "openrouter-api", enabledModelIds: ["maker/model:free"], defaultModelId: "maker/model:free" }, authority);
    assert.equal(await service.modelSelectionAllowed("openrouter-api", "maker/model:free", authority), true);
    assert.equal(await service.modelSelectionAllowed("openrouter-api", "~maker/moving-latest", authority), false);
    await service.setModelPreferences({ ...common(1, "router-empty"), runtimeKind: "openrouter-api", enabledModelIds: [], defaultModelId: "" }, authority);
    assert.ok((await service.projection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "openrouter-api").models.every(({ enabled }) => !enabled));
  });

  await assertContractCase("UI-157/FR-RUNTIME-009: failed API verification can be tested again with the same saved key", async () => {
    let ready = false;
    let holdDiscovery = false;
    const discoveryEntered = Promise.withResolvers();
    const discoveryRelease = Promise.withResolvers();
    const driver = { driverId: "nvidia.kimi-api", providerKind: "nvidia", runtimeKind: "nvidia-kimi-api", displayName: "NVIDIA",
      authenticationMethods: ["apiKey"], nativeDriverId: "nvidia.kimi-api", loginQualified: true, disconnectQualified: true };
    const credentials = [];
    const { service } = createHarness({ readiness: new FakeReadiness([{ runtimeKind: "nvidia-kimi-api", displayName: "NVIDIA",
      state: "available", reason: "authenticated" }]), drivers: { listDrivers: async () => [driver], observe: async (_id, binding) => {
      if (binding === undefined) return { installationState: "installed", authenticationState: "signedOut", reason: "loginRequired" };
      credentials.push(binding);
      if (holdDiscovery) {
        holdDiscovery = false;
        discoveryEntered.resolve();
        await discoveryRelease.promise;
        return { installationState: "installed", authenticationState: "unavailable", reason: "backendUnavailable" };
      }
      return ready ? { installationState: "installed", authenticationState: "ready", reason: "authenticated" }
        : { installationState: "installed", authenticationState: "unavailable", reason: "backendUnavailable", verificationCode: "PROVIDER_REQUEST_TIMEOUT" };
    } } });
    const created = await service.create({ ...common(0, "test-key-create"), providerKind: "nvidia", runtimeKind: "nvidia-kimi-api",
      label: "Saved key", authenticationMethod: "apiKey", driverId: driver.driverId }, authority);
    const attached = await service.attachCredential({ ...common(1, "test-key-attach"), providerProfileId: created.profile.id,
      expectedProfileRevision: created.profile.revision, credentialRef: "credential:existing-key", vaultVersion: 1 }, authority);
    const failed = await service.completeVerification({ ...common(2, "test-key-timeout"), providerProfileId: created.profile.id,
      expectedProfileRevision: attached.profile.revision }, authority);
    const projected = (await service.projection(authority)).profiles[0];
    assert.equal(projected.state, "verificationFailed");
    assert.equal(projected.verificationCode, "PROVIDER_REQUEST_TIMEOUT");
    assert.ok(projected.availableActions.includes("verify"));
    assert.equal((await service.load(authority)).profiles[0].verificationCode, "PROVIDER_REQUEST_TIMEOUT");
    ready = true;
    const retry = await service.startVerification({ ...common(3, "test-key-retry"), providerProfileId: created.profile.id,
      expectedProfileRevision: failed.profile.revision }, authority);
    assert.equal(retry.profile.verificationCode, undefined);
    holdDiscovery = true;
    const refresh = service.refreshProjection(authority);
    await discoveryEntered.promise;
    let refreshed;
    try {
      const passed = await service.completeVerification({ ...common(4, "test-key-passed"), providerProfileId: created.profile.id,
        expectedProfileRevision: retry.profile.revision }, authority);
      assert.equal(passed.profile.verificationCode, "PROVIDER_VERIFIED");
      assert.equal(passed.profile.state, "ready");
      const saved = await service.projection(authority, { cachedOnly: true });
      assert.equal(saved.launchability[0].state, "ready");
    } finally { discoveryRelease.resolve(); refreshed = await refresh; }
    // The older background probe must not overwrite explicit verification.
    assert.equal(refreshed.launchability[0].state, "ready");
    assert.ok(credentials.every(binding => binding.credentialRef === "credential:existing-key" && binding.vaultVersion === 1));
  });
  await assertContractCase("P10MODELSET-01/FR-RUNTIME-006/007: Ollama shortlist persists exact local/cloud IDs without qualification and leaves discovery intact", async () => {
    const local = "custom:latest", cloud = "exact:cloud";
    const readiness = new FakeReadiness([{ runtimeKind: "ollama-local", displayName: "Ollama", state: "available", reason: "authenticated",
      models: [{ id: local, label: "Local", hosting: "local", availability: "admitted" }, { id: cloud, label: "Cloud", hosting: "cloud", availability: "admitted" }] }]);
    const { service, events } = createHarness({ readiness });
    await service.projection(authority);
    await service.setModelPreferences({ ...common(0, "ollama-shortlist"), runtimeKind: "ollama-local", enabledModelIds: [cloud], defaultModelId: cloud }, authority);
    assert.equal(await service.modelSelectionAllowed("ollama-local", local, authority), false);
    assert.equal(await service.modelSelectionAllowed("ollama-local", cloud, authority), true);
    const replayed = createHarness({ events, readiness }).service;
    const runtime = (await replayed.projection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "ollama-local");
    assert.equal(runtime.models.length, 2);
    assert.deepEqual(runtime.preferences, { runtimeKind: "ollama-local", enabledModelIds: [cloud], defaultModelId: cloud });
    assert.equal(runtime.models.find(({ id }) => id === cloud).hosting, "cloud");
    await assert.rejects(service.setModelPreferences({ ...common(0, "stale-selection"), runtimeKind: "ollama-local", enabledModelIds: [], defaultModelId: "" }, authority), ProviderAccountConflictError);
    await assert.rejects(service.setModelPreferences({ ...common(1, "unknown-model"), runtimeKind: "ollama-local", enabledModelIds: ["missing:cloud"], defaultModelId: "" }, authority), /PROVIDER_MODEL_NOT_ADVERTISED/);
    readiness.publish([{ ...readiness.snapshot()[0], models: [{ id: local, label: "Local", hosting: "local", availability: "admitted" }] }]);
    const missing = (await service.projection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "ollama-local");
    assert.equal(missing.models.find(({ id }) => id === cloud).available, false);
    assert.equal(missing.preferences.defaultModelId, cloud);
    await service.setModelPreferences({ ...common(1, "empty-selection"), runtimeKind: "ollama-local", enabledModelIds: [], defaultModelId: "" }, authority);
    assert.equal(await service.modelSelectionAllowed("ollama-local", local, authority), false);
    assert.deepEqual((await createHarness({ events, readiness }).service.load(authority)).modelPreferences[0].enabledModelIds, []);
  });
  await assertContractCase("P10IMAGEGEN-01/FR-TOOL-003: image model and exact account save together", async () => {
    const driver = { driverId: "openrouter.api", providerKind: "openrouter", runtimeKind: "openrouter-api",
      displayName: "OpenRouter", authenticationMethods: ["apiKey"], nativeDriverId: "openrouter.api",
      loginQualified: true, disconnectQualified: true };
    const drivers = new FakeProviderAuthDriverRegistry({ drivers: [driver], observations: {
      "openrouter.api": { installationState: "installed", authenticationState: "signedOut", reason: "loginRequired" },
    } });
    const imageModelId = "google/gemini-3.1-flash-image-preview";
    const harness = createHarness({ drivers, modelBrowser: { supportsImageOutput: async (id) => id === imageModelId } });
    const account = await harness.service.create({ ...common(0, "image-account"), providerKind: "openrouter",
      runtimeKind: "openrouter-api", label: "Images", authenticationMethod: "apiKey", driverId: "openrouter.api" }, authority);
    const selected = { runtimeKind: "openrouter-api", enabledModelIds: [], defaultModelId: "",
      imageModelId, imageProviderProfileId: account.profile.id };
    await assert.rejects(harness.service.setModelPreferences({ ...common(1, "image-bad-model"), ...selected,
      imageModelId: "maker/text" }, authority), /PROVIDER_IMAGE_MODEL_NOT_ADVERTISED/u);
    await assert.rejects(harness.service.setModelPreferences({ ...common(1, "image-bad-account"), ...selected,
      imageProviderProfileId: "provider-profile:missing" }, authority), /PROVIDER_IMAGE_PROFILE_NOT_FOUND/u);
    await harness.service.setModelPreferences({ ...common(1, "image-choice"), ...selected }, authority);
    assert.deepEqual((await harness.service.load(authority)).modelPreferences, [selected]);
    assert.equal((await harness.service.projection(authority)).profiles[0].availableActions.includes("remove"), false);
    await assert.rejects(harness.service.remove({ ...common(2, "remove-image-account"),
      providerProfileId: account.profile.id, expectedProfileRevision: 1 }, authority), /PROVIDER_PROFILE_REFERENCED/u);
    await assert.rejects(harness.service.setModelPreferences({ ...common(2, "image-changed-account"), ...selected,
      imageProviderProfileId: "provider-profile:missing" }, authority), /PROVIDER_IMAGE_PROFILE_NOT_FOUND/u);
    await harness.service.setModelPreferences({ ...common(2, "image-disabled"), ...selected,
      imageModelId: "", imageProviderProfileId: "" }, authority);
    assert.equal((await harness.service.projection(authority)).profiles[0].availableActions.includes("remove"), true);
  });
  await assertContractCase("P10CLAUDECAT-01/FR-RUNTIME-006/UI-157: published overflow models save and survive incomplete refresh", async () => {
    const readiness = new FakeReadiness();
    const models = claudeCatalog.surfaces.cc.model_selector_config[0].models
      .filter(({ offered_on }) => offered_on.includes("first_party")).map(({ id, name }) => ({ id, label: name }));
    readiness.refreshModels = async (kind) => kind === "claude-code-cli" ? models : FakeReadiness.prototype.refreshModels.call(readiness, kind);
    const harness = createHarness({ readiness });
    const selected = models.map(({ id }) => id);
    await harness.service.setModelPreferences({ ...common(0, "claude-overflow"), runtimeKind: "claude-code-cli",
      enabledModelIds: selected, defaultModelId: "claude-opus-4-6" }, authority);
    for (const id of selected) assert.equal(await harness.service.modelSelectionAllowed("claude-code-cli", id, authority), true);
    const before = (await harness.service.projection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "claude-code-cli");
    readiness.refreshModels = async () => { throw new Error("MODEL_DISCOVERY_FAILED"); };
    const after = (await harness.service.refreshProjection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "claude-code-cli");
    assert.equal(after.modelCatalog.state, "failed");
    // ADR-294: a failed refresh names its runtime and reason in diagnostics, without model data.
    const recorded = [];
    readiness.refreshModels = async () => { throw new Error("MODEL_DISCOVERY_INVALID"); };
    await createHarness({ events: harness.events, readiness, diagnostics: { record: async (event) => { recorded.push(event); } } })
      .service.refreshProjection(authority);
    const claudeFailure = recorded.find(({ stage }) => stage === "modelDiscovery:claude-code-cli");
    assert.deepEqual({ code: claudeFailure.code, reasonCode: claudeFailure.reasonCode, subsystem: claudeFailure.subsystem },
      { code: "MODEL_DISCOVERY_FAILED", reasonCode: "MODEL_DISCOVERY_INVALID", subsystem: "provider" });
    assert.deepEqual(after.models, before.models);
    assert.deepEqual(after.preferences, before.preferences);
    assert.equal(await harness.service.modelSelectionAllowed("claude-code-cli", "claude-opus-4-6", authority), true);
    const restarted = createHarness({ events: harness.events, readiness }).service;
    const cold = (await restarted.projection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "claude-code-cli");
    assert.equal(cold.modelCatalog.state, "current", "restart restores the last successful snapshot instead of requiring a live provider read");
    assert.deepEqual(cold.preferences, before.preferences);
    for (const id of selected) {
      assert.equal(cold.models.find((model) => model.id === id).available, true);
      assert.equal(await restarted.modelSelectionAllowed("claude-code-cli", id, authority), true);
    }
    const restoredVersion = (await restarted.load(authority)).version;
    await restarted.setModelPreferences({ ...common(restoredVersion, "claude-cold-default"), runtimeKind: "claude-code-cli",
      enabledModelIds: selected, defaultModelId: "claude-opus-4-7" }, authority);
    await assert.rejects(restarted.setModelPreferences({ ...common(restoredVersion + 1, "claude-cold-unknown"), runtimeKind: "claude-code-cli",
      enabledModelIds: ["claude-unknown-99"], defaultModelId: "claude-unknown-99" }, authority), /PROVIDER_MODEL_NOT_ADVERTISED/u);
  });
  await assertContractCase("P10MODELS-01/FR-RUNTIME-006/UI-157: live Claude IDs retain exact benchmarks, preferences and refresh evidence", async () => {
    const readiness = new FakeReadiness();
    let calls = 0;
    let advertised = [
      { id: "default", label: "Default (recommended)" },
      { id: "opus", label: "Opus", description: "Opus 5 · Best for everyday tasks" },
      { id: "sonnet", label: "Sonnet", description: "Sonnet 5 · Efficient for routine tasks" },
      { id: "haiku", label: "Haiku", description: "Haiku 4.5 · Fastest" },
      { id: "claude-fable-5-1[1m]", label: "Fable", description: "Fable 5.1 · Most capable" },
      { id: "claude-opus-4-8", label: "Opus 4.8" },
    ];
    readiness.refreshModels = async (kind) => {
      if (kind !== "claude-code-cli") return FakeReadiness.prototype.refreshModels.call(readiness, kind);
      calls++; return structuredClone(advertised);
    };
    const harness = createHarness({ readiness });
    const claude = (projection) => projection.runtimes.find(({ runtimeKind }) => runtimeKind === "claude-code-cli");
    const initial = claude(await harness.service.projection(authority));
    assert.equal(calls, 1);
    assert.equal(initial.modelCatalog.state, "current");
    assert.equal(initial.models.find(({ id }) => id === "sonnet").benchmark.scorePercent, 85.2);
    assert.equal(initial.models.find(({ id }) => id === "haiku").benchmark.scorePercent, 73.3);
    assert.ok(initial.models.find(({ id }) => id === "opus").metrics);
    assert.equal(initial.models.find(({ id }) => id === "claude-fable-5-1[1m]").benchmark, undefined);
    assert.equal(initial.models.find(({ id }) => id === "claude-fable-5-1[1m]").metrics, undefined);
    assert.equal(initial.models.find(({ id }) => id === "claude-opus-4-8").benchmark.scorePercent, 88.6);
    await harness.service.setModelPreferences({ ...common(0, "claude-live"), runtimeKind: "claude-code-cli",
      enabledModelIds: ["", "claude-opus-4-8", "claude-fable-5-1[1m]"], defaultModelId: "claude-opus-4-8" }, authority);
    assert.equal(await harness.service.modelSelectionAllowed("claude-code-cli", "claude-fable-5-1[1m]", authority), true);
    await harness.service.projection(authority);
    assert.equal(calls, 1, "ordinary reads reuse catalog evidence");
    const previousTime = initial.modelCatalog.observedAt;
    harness.setNow("2026-09-14T19:00:00.000Z");
    advertised = advertised.filter(({ id }) => id !== "claude-opus-4-8")
      .map((model) => model.id === "opus" ? { ...model, description: "Opus 4.8 · Best for everyday tasks" } : model);
    const [refreshed] = await Promise.all([harness.service.refreshProjection(authority), harness.service.refreshProjection(authority)]);
    assert.equal(calls, 2, "simultaneous refreshes share discovery");
    assert.equal(readiness.refreshCalls, 2, "global refresh also refreshes runtime readiness once");
    const current = claude(refreshed);
    assert.equal(current.models.find(({ id }) => id === "opus").benchmark.scorePercent, 88.6, "moving aliases follow the newly advertised version");
    assert.notEqual(current.modelCatalog.observedAt, previousTime);
    assert.equal(current.preferences.defaultModelId, "claude-opus-4-8");
    assert.equal(current.models.find(({ id }) => id === "claude-opus-4-8").available, false);
    assert.equal(await harness.service.modelSelectionAllowed("claude-code-cli", "claude-opus-4-8", authority), false);
    assert.deepEqual((await createHarness({ events: harness.events, readiness }).service.load(authority)).modelPreferences,
      (await harness.service.load(authority)).modelPreferences, "event replay preserves provider-native IDs without a live catalog");
    const currentVersion = (await harness.service.load(authority)).version;
    await assert.rejects(harness.service.setModelPreferences({ ...common(currentVersion, "invented-claude"), runtimeKind: "claude-code-cli",
      enabledModelIds: ["claude-invented-99"], defaultModelId: "claude-invented-99" }, authority), /PROVIDER_MODEL_NOT_ADVERTISED/u);
    readiness.refreshModels = async () => { throw new Error("private provider error that must not be projected"); };
    const failed = claude(await harness.service.refreshProjection(authority));
    assert.deepEqual(failed.models, current.models);
    assert.equal(failed.modelCatalog.observedAt, current.modelCatalog.observedAt);
    assert.equal(failed.modelCatalog.reasonCode, "MODEL_DISCOVERY_FAILED");
    assert.equal(JSON.stringify(failed).includes("private provider"), false);
    readiness.refreshModels = async () => [{ id: "invalid model", label: "Invalid" }];
    assert.equal(claude(await harness.service.refreshProjection(authority)).modelCatalog.state, "failed");
  });

  await assertContractCase("P10MODELS-01/P10MODELREFRESH-01/FR-RUNTIME-006: one global refresh saves successful catalogs, retains partial failures and preserves defaults", async () => {
    const readiness = new FakeReadiness();
    const harness = createHarness({ readiness });
    const initial = await harness.service.projection(authority);
    assert.deepEqual(initial.runtimes.map(({ runtimeKind }) => runtimeKind), [
      "openrouter-api", "codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli", "ollama-local", "custom-api",
    ]);
    const kinds = ["codex-cli", "claude-code-cli", "github-copilot-cli"];
    const defaults = ["gpt-6-astra", "default", "auto"];
    for (const [version, runtimeKind] of kinds.entries()) {
      await harness.service.setModelPreferences({ ...common(version, `saved-model-${version}`), runtimeKind,
        enabledModelIds: [defaults[version]], defaultModelId: defaults[version] }, authority);
    }
    const controls = { reasoningEfforts: ["none", "ultra"], defaultReasoningEffort: "ultra", speeds: ["standard", "fast"] };
    assert.deepEqual(parseModelControls(controls), controls);
    validateProviderModelControls(controls);
    for (const invalid of [{ ...controls, apiKey: "canary" }, { reasoningEfforts: ["low", "low"] },
      { speeds: ["turbo"] }, { reasoningEfforts: ["low"], defaultReasoningEffort: "ultra" }, {},
      { reasoningEfforts: Array.from({ length: 17 }, (_, i) => `effort_${i}`) }]) {
      assert.throws(() => parseModelControls(invalid));
      assert.throws(() => validateProviderModelControls(invalid));
    }
    const calls = [];
    let release;
    const ready = new Promise((resolve) => { release = resolve; });
    const started = Promise.withResolvers();
    readiness.refreshModels = async (kind) => {
      calls.push(kind);
      if (calls.length === kinds.length + 2) started.resolve();
      await ready;
      if (kind === "claude-code-cli") throw new Error("provider unavailable");
      return kind === "codex-cli" ? [{ id: "gpt-future", label: "New Codex model", controls, apiKey: "must-not-persist" }]
        : [{ id: "claude-sonnet-5", label: "Claude Sonnet 5" }];
    };
    const refreshedAt = "2026-09-14T20:00:00.000Z";
    harness.setNow(refreshedAt);
    const first = harness.service.refreshProjection(authority);
    const second = harness.service.refreshProjection(authority);
    await started.promise;
    assert.deepEqual(calls, [...kinds, "muse-code-cli", "openrouter-api"], "all provider discovery calls start together, with one request per provider");
    release();
    const [refreshed] = await Promise.all([first, second]);
    for (const [index, kind] of kinds.entries()) {
      const provider = refreshed.runtimes.find(({ runtimeKind }) => runtimeKind === kind);
      assert.equal(provider.preferences.defaultModelId, defaults[index]);
      if (kind === "claude-code-cli") {
        assert.equal(provider.modelCatalog.state, "failed");
        assert.equal(provider.modelCatalog.observedAt, initial.runtimes.find(({ runtimeKind }) => runtimeKind === kind).modelCatalog.observedAt);
      } else {
        assert.equal(provider.modelCatalog.state, "current");
        assert.equal(provider.modelCatalog.observedAt, refreshedAt);
        assert.equal(provider.models.find(({ id }) => id === defaults[index]).available, false);
      }
    }
    const copilot = refreshed.runtimes.find(({ runtimeKind }) => runtimeKind === "github-copilot-cli");
    assert.equal(copilot.models.find(({ id }) => id === "claude-sonnet-5").benchmark.scorePercent, 85.2);
    const coldReadiness = new FakeReadiness();
    let coldDiscoveryCalls = 0;
    coldReadiness.refreshModels = async () => { coldDiscoveryCalls += 1; throw new Error("saved catalogs should make startup discovery unnecessary"); };
    const restarted = createHarness({ events: harness.events, readiness: coldReadiness });
    const savedProjection = await restarted.service.projection(authority);
    const savedCodex = savedProjection.runtimes.find(({ runtimeKind }) => runtimeKind === "codex-cli");
    const savedClaude = savedProjection.runtimes.find(({ runtimeKind }) => runtimeKind === "claude-code-cli");
    assert.equal(savedCodex.modelCatalog.state, "current");
    assert.deepEqual(savedCodex.models.find(({ id }) => id === "gpt-future").controls, controls,
      "model-announced controls survive refresh, event persistence and a cold restart");
    assert.equal(savedCodex.models.find(({ id }) => id === "gpt-6-astra").controls, undefined,
      "controls are never copied from a different model");
    assert.equal(savedCodex.models.find(({ id }) => id === "gpt-future").available, true);
    assert.equal(savedCodex.models.find(({ id }) => id === "gpt-future").enabled, false, "refresh never auto-enables newly advertised models");
    assert.equal(JSON.stringify(await restarted.service.load(authority)).includes("must-not-persist"), false, "provider extras are stripped before persistence");
    assert.equal(savedClaude.modelCatalog.state, "current", "failed Claude refresh retains the last successful catalog across restart");
    assert.equal(savedClaude.modelCatalog.observedAt, initial.runtimes.find(({ runtimeKind }) => runtimeKind === "claude-code-cli").modelCatalog.observedAt);
    assert.equal(coldDiscoveryCalls, 0, "reloaded settings use the persisted catalog");
    assert.deepEqual(savedProjection.runtimes.find(({ runtimeKind }) => runtimeKind === "codex-cli").preferences,
      refreshed.runtimes.find(({ runtimeKind }) => runtimeKind === "codex-cli").preferences, "catalog persistence preserves the saved default");
    await harness.service.setModelPreferences({ ...common(4, "new-codex-model"), runtimeKind: "codex-cli",
      enabledModelIds: ["gpt-future"], defaultModelId: "gpt-future" }, authority);
    assert.equal(await harness.service.modelSelectionAllowed("codex-cli", "gpt-future", authority), true);
    assert.equal(await harness.service.modelSelectionAllowed("codex-cli", "gpt-6-astra", authority), false);
    const codex = (await harness.service.projection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "codex-cli");
    assert.equal(codex.models[0].benchmark, undefined);
    assert.deepEqual(calls, [...kinds, "muse-code-cli", "openrouter-api"], "ordinary reads and saved preferences reuse catalog observations");
  });

  await assertContractCase("P10MODELCHOICE-01/UI-157: Settings projects unbenchmarked Ollama models and provider detail", async () => {
    const statusDetail = "Ollama HTTP 401: cloud account sign-in required";
    const harness = createHarness({ readiness: new FakeReadiness([{ runtimeKind: "ollama-local", displayName: "Ollama", state: "available", reason: "authenticated", statusDetail,
      models: [{ id: "gpt-oss:120b-cloud", label: "gpt-oss:120b-cloud", hosting: "cloud", availability: "admitted", statusDetail: "Context limit not reported." }] }]) });
    const runtime = (await harness.service.projection(authority)).runtimes.find(({ runtimeKind }) => runtimeKind === "ollama-local");
    assert.equal(runtime.statusDetail, statusDetail);
    assert.equal(runtime.models[0].enabled, false);
    assert.equal(runtime.models[0].hosting, "cloud");
    assert.equal(runtime.models[0].statusDetail, "Context limit not reported.");
    assert.equal(harness.events.events.length, 0);
  });

  await assertContractCase("P10PA-05/FR-RUNTIME-002: API, ACP and Local catalog includes Copilot and Ollama without creating accounts or enabling ACP models", async () => {
    const harness = createHarness();
    const projection = await harness.service.projection(authority);
    const copilot = projection.runtimes.find(({ runtimeKind }) => runtimeKind === "github-copilot-cli");
    assert.equal(copilot.category, "acp");
    assert.equal(copilot.state, "notInstalled");
    assert.deepEqual(copilot.models.filter(({ enabled }) => enabled).map(({ id }) => id), [""]);
    assert.equal(projection.runtimes.find(({ runtimeKind }) => runtimeKind === "ollama-local").category, "local");
    assert.equal(projection.runtimes.find(({ runtimeKind }) => runtimeKind === "openrouter-api").category, "api");
    assert.equal(harness.events.events.length, 0);
    assert.equal(harness.readiness.refreshCalls, 1);
    assert.equal(await harness.service.modelSelectionAllowed("codex-cli", "gpt-6-astra", authority), false);
    assert.equal(await harness.service.modelSelectionAllowed("codex-cli", undefined, authority), true);
    const astra = projection.runtimes.find(({ runtimeKind }) => runtimeKind === "codex-cli").models.find(({ id }) => id === "gpt-6-astra");
    assert.equal(astra.metrics.reasoningIndex, 58.66);
    assert.equal(astra.benchmark, undefined);
    assert.equal(astra.enabled, false);
    const sonnet = copilot.models.find(({ id }) => id === "claude-sonnet-5");
    assert.equal(sonnet.benchmark.scorePercent, 85.2);
    assert.equal(sonnet.enabled, false);
    assert.equal(projection.runtimes.some(({ runtimeKind }) => runtimeKind === "nvidia-kimi-api"), false);
  });

  await assertContractCase("P10COP-03/FR-RUNTIME-006/STAFF-101: queried Copilot choices require explicit enablement and survive replay without changing other providers", async () => {
    const ids = ["", "auto", "claude-sonnet-5", "claude-haiku-4.5", "gpt-5.6-terra", "gpt-5.6-luna",
      "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex", "gpt-5-mini", "mai-code-1.1-flash",
      "mai-code-1-flash-picker", "grok-4.5", "kimi-k3", "kimi-k2.7-code", "grok-4.6"];
    const harness = createHarness();
    const before = await harness.service.projection(authority);
    const copilot = before.runtimes.find(({ runtimeKind }) => runtimeKind === "github-copilot-cli");
    assert.equal(new Set(copilot.models.map(({ id }) => id)).size, copilot.models.length);
    for (const id of ids) {
      assert.ok(copilot.models.some((model) => model.id === id));
      assert.equal(await harness.service.modelSelectionAllowed("github-copilot-cli", id, authority), id === "");
    }
    const command = { ...common(0, "copilot-models"), runtimeKind: "github-copilot-cli", enabledModelIds: ids, defaultModelId: "" };
    await harness.service.setModelPreferences(command, authority);
    await harness.service.setModelPreferences(command, authority);
    const restarted = createHarness({ events: harness.events });
    const after = await restarted.service.projection(authority);
    const selected = after.runtimes.find(({ runtimeKind }) => runtimeKind === "github-copilot-cli");
    assert.deepEqual(selected.models.filter(({ enabled }) => enabled).map(({ id }) => id), ids);
    assert.equal(selected.preferences.defaultModelId, "");
    assert.equal(selected.models.find(({ id }) => id === "kimi-k2.7-code").label, "Kimi K2.7 Code");
    assert.deepEqual(after.runtimes.filter(({ runtimeKind }) => runtimeKind !== "github-copilot-cli"),
      before.runtimes.filter(({ runtimeKind }) => runtimeKind !== "github-copilot-cli"));
    assert.equal(harness.events.events.length, 1);
    assert.deepEqual(after.profiles, []);
    for (const id of ids) assert.equal(await restarted.service.modelSelectionAllowed("github-copilot-cli", id, authority), true);
    // Previous catalog IDs remain replayable, but are not implicitly enabled.
    assert.equal(await restarted.service.modelSelectionAllowed("github-copilot-cli", "claude-sonnet-4.6", authority), false);
    await restarted.service.setModelPreferences({ ...common(1, "legacy-copilot-models"), runtimeKind: "github-copilot-cli",
      enabledModelIds: ["", "claude-sonnet-4.6", "mai-code-1-flash"], defaultModelId: "" }, authority);
    assert.ok(await createHarness({ events: harness.events }).service.load(authority));
  });

  await assertContractCase("P10PA-05/FR-RUNTIME-006: enabled models and default survive restart and exact retry without account creation or observation", async () => {
    const harness = createHarness();
    const command = { ...common(0, "models-one"), runtimeKind: "codex-cli", enabledModelIds: ["", "gpt-6-astra"], defaultModelId: "gpt-6-astra" };
    await harness.service.setModelPreferences(command, authority);
    await harness.service.setModelPreferences(command, authority);
    assert.equal(harness.events.events.length, 1);
    assert.equal(harness.readiness.refreshCalls, 0);
    assert.equal(harness.events.events[0].actor.kind, "human");
    const restarted = createHarness({ events: harness.events });
    const restored = await restarted.service.projection(authority);
    assert.equal(restored.profiles.length, 0);
    assert.equal(restored.version, 1);
    const codex = restored.runtimes.find(({ runtimeKind }) => runtimeKind === "codex-cli");
    assert.equal(codex.models[0].id, "gpt-6-astra");
    assert.equal(codex.models[0].isDefault, true);
    assert.equal(await restarted.service.modelSelectionAllowed("codex-cli", "gpt-6-astra", authority), true);
    assert.equal(await restarted.service.modelSelectionAllowed("claude-code-cli", "claude-sonnet-4-6", authority), false);
    assert.equal(await restarted.service.modelSelectionAllowed("codex-cli", "gpt-6-astra", { ...authority, subjectId: "user:other" }), false);
    await assert.rejects(restarted.service.setModelPreferences({ ...command, idempotencyFingerprint: "different" }, authority), ProviderAccountConflictError);
    await assert.rejects(restarted.service.setModelPreferences({ ...command, ...common(0, "stale") }, authority), ProviderAccountConflictError);
  });

  await assertContractCase("P10PA-05/STAFF-101: empty, duplicate, unknown and disabled defaults fail closed; local preferences cannot bypass admission", async () => {
    const harness = createHarness();
    for (const preferences of [
      { runtimeKind: "codex-cli", enabledModelIds: [], defaultModelId: "" },
      { runtimeKind: "codex-cli", enabledModelIds: ["", ""], defaultModelId: "" },
      { runtimeKind: "codex-cli", enabledModelIds: [""], defaultModelId: "gpt-6-astra" },
      { runtimeKind: "codex-cli", enabledModelIds: ["unlisted-model"], defaultModelId: "unlisted-model" },
      { runtimeKind: "ollama-local", enabledModelIds: [""], defaultModelId: "" },
      { runtimeKind: "toString", enabledModelIds: [""], defaultModelId: "" },
    ]) {
      await assert.rejects(harness.service.setModelPreferences({ ...common(0, "invalid"), ...preferences }, authority),
        preferences.defaultModelId === "unlisted-model" ? /PROVIDER_MODEL_NOT_ADVERTISED/ : /PROVIDER_MODEL_PREFERENCES_INVALID/);
    }
    assert.equal(harness.events.events.length, 0);
  });

  await assertContractCase("P10PA-05/NFR-REL-001: runtime-only Copilot failure invalidates the same catalogue without a sign-in driver", async () => {
    const harness = createHarness({ readiness: new FakeReadiness([{ runtimeKind: "github-copilot-cli", state: "available", reason: "authenticated", displayName: "Copilot" }]) });
    await harness.service.projection(authority);
    harness.service.recordExecutionFailure({ runtimeKind: "github-copilot-cli", reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    const projection = await harness.service.projection(authority);
    assert.equal(projection.runtimes.find(({ runtimeKind }) => runtimeKind === "github-copilot-cli").state, "actionRequired");
    assert.equal(harness.readiness.refreshCalls, 1);
  });

  await assertContractCase("ADR-141/NFR-PERF-001: provider launchability refreshes lazily once and explicit refresh is single-flight", async () => {
    const drivers = new FakeProviderAuthDriverRegistry({
      drivers: [{
        ...fakeProviderAuthDrivers.codex,
        loginQualified: false,
        disconnectQualified: false,
      }],
    });
    const readiness = new FakeReadiness();
    const harness = createHarness({ drivers, readiness });

    const [first, joined] = await Promise.all([
      harness.service.projection(authority),
      harness.service.projection(authority),
    ]);
    const cached = await harness.service.projection(authority);

    assert.equal(readiness.refreshCalls, 1);
    assert.deepEqual(first.launchability, joined.launchability);
    assert.equal(cached.launchability[0].state, "ready");
    assert.equal(cached.launchability[0].reason, "readyForAgents");

    await Promise.all([
      harness.service.refreshProjection(authority),
      harness.service.refreshProjection(authority),
    ]);
    assert.equal(readiness.refreshCalls, 2);

    // P10CREATE-03/FR-RUNTIME-002: the real deferred installed runtime can
    // publish discovery after Settings has already cached its bootstrap facts.
    for (const inFlight of [false, true]) {
      const initial = [{ runtimeKind: "codex-cli", displayName: "Codex",
        state: "notInstalled", reason: "notInstalled", executionBackendId: "acp-runtime",
        connectionMode: "managedRuntime" }];
      const deferred = createDeferredInstalledAcpAgentRuntime(initial);
      let refreshes = 0;
      let captured;
      let release;
      const capture = new Promise((resolve) => { captured = resolve; });
      const held = new Promise((resolve) => { release = resolve; });
      const coldReadiness = {
        snapshot: () => deferred.runtime.readiness.snapshot(),
        subscribe: (listener) => deferred.runtime.readiness.subscribe(listener),

        /** Hold or release the placeholder refresh to reproduce attach races. */
        async refresh() {
          refreshes += 1;
          const older = await deferred.runtime.readiness.refresh();
          captured();
          if (inFlight) await held;
          return older;
        },
      };
      const cold = createHarness({ drivers, readiness: coldReadiness });
      const firstRead = cold.service.projection(authority);
      await capture;
      if (!inFlight) {
        assert.equal((await firstRead).launchability[0].state, "notInstalled");
        assert.equal(await cold.service.executionBindingReady({ runtimeKind: "codex-cli",
          providerProfileId: undefined }, authority), false);
      }
      cold.setNow("2026-08-30T00:01:00.000Z");
      const settled = new FakeReadiness([{ ...initial[0], state: "available",
        reason: "authenticated", version: "installed-acp-test" }]);
      await deferred.attach({
        readiness: settled,
        /** The fixture has no external runtime process to close. */
        async close() {},
      });
      release();
      const firstCompleted = await firstRead;
      const settledProjection = await cold.service.projection(authority);
      if (inFlight) assert.equal(firstCompleted.launchability[0].state, "ready",
        "a late placeholder refresh return cannot overwrite an already-published ready snapshot");
      assert.equal(settledProjection.launchability[0].state, "ready");
      assert.equal(settledProjection.launchability[0].runtimeVersion, "installed-acp-test");
      assert.equal(settledProjection.launchability[0].observedAt, "2026-08-30T00:01:00.000Z");
      assert.deepEqual(settledProjection.profiles, []);
      assert.equal(settledProjection.launchability[0].profileRequired, false);
      assert.equal(await cold.service.executionBindingReady({ runtimeKind: "codex-cli",
        providerProfileId: undefined }, authority), true);
      cold.setNow("2026-08-30T00:02:00.000Z");
      assert.deepEqual((await cold.service.projection(authority)).launchability,
        settledProjection.launchability, "ordinary reads retain the cached observation time");
      assert.equal(refreshes, 1, "published discovery must not launch another readiness probe");
      assert.equal(settled.refreshCalls, 0);
      assert.equal(cold.events.events.length, 0);
      await deferred.runtime.close();
    }
  });

  await assertContractCase("ADR-141/NFR-REL-001: a generic authentication failure invalidates launchability without retry", async () => {
    const drivers = new FakeProviderAuthDriverRegistry({
      drivers: [{
        ...fakeProviderAuthDrivers.codex,
        loginQualified: false,
        disconnectQualified: false,
      }],
    });
    const readiness = new FakeReadiness();
    const harness = createHarness({ drivers, readiness });
    await harness.service.projection(authority);

    harness.service.recordExecutionFailure({
      runtimeKind: "codex-cli",
      reasonCode: "PROVIDER_AUTHENTICATION_REJECTED",
    });
    const failed = await harness.service.projection(authority);

    assert.equal(readiness.refreshCalls, 1);
    assert.equal(failed.launchability[0].state, "actionRequired");
    assert.equal(failed.launchability[0].reason, "authenticationExpired");
    assert.equal(harness.service.signInRequired({ runtimeKind: "codex-cli", providerProfileId: undefined }, authority), true);
    assert.equal(harness.service.signInRequired({ runtimeKind: "codex-cli", providerProfileId: "other" }, authority), false);
    assert.equal(await harness.service.executionBindingReady({
      runtimeKind: "codex-cli",
      providerProfileId: undefined,
    }, authority), false);
    assert.equal(JSON.stringify(failed).includes("PROVIDER_AUTHENTICATION_REJECTED"), false);
    harness.setNow("2026-08-30T00:01:00.000Z");
    readiness.publish(readiness.snapshot());
    const afterPublication = await harness.service.projection(authority);
    assert.deepEqual(afterPublication.launchability, failed.launchability,
      "a passive ready observation cannot clear a real failure or advance its observation time");
    assert.equal(await harness.service.executionBindingReady({ runtimeKind: "codex-cli",
      providerProfileId: undefined }, authority), false);
    assert.equal(readiness.refreshCalls, 1);
    await harness.service.refreshProjection(authority);
    assert.equal(readiness.refreshCalls, 2);
    assert.equal(await harness.service.executionBindingReady({ runtimeKind: "codex-cli",
      providerProfileId: undefined }, authority), true);
  });

  await assertContractCase("P10RETRYAUTHREFRESH-01/FR-RUNTIME-009: explicit retry rechecks only the failed selected native provider and coalesces callers", async () => {
    const drivers = new FakeProviderAuthDriverRegistry({ drivers: [{ ...fakeProviderAuthDrivers.claude,
      loginQualified: false, disconnectQualified: false }] });
    const readiness = new FakeReadiness(); const harness = createHarness({ drivers, readiness });
    await harness.service.projection(authority);
    const selected = { runtimeKind: "claude-code-cli", providerProfileId: undefined };
    const recheck = { recheckFailure: true }; const calls = []; let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    readiness.refreshKind = async kind => { calls.push(kind); enter(); await pending;
      return [{ runtimeKind: kind, displayName: "Claude", state: "available", reason: "authenticated", executionBackendId: "acp-runtime" }]; };
    harness.service.recordExecutionFailure({ ...selected, reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    harness.service.recordExecutionFailure({ runtimeKind: "codex-cli", reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    assert.equal(await harness.service.executionBindingReady(selected, authority), false);
    assert.deepEqual(calls, []);
    const first = harness.service.executionBindingReady(selected, authority, recheck);
    await entered;
    const second = harness.service.executionBindingReady(selected, authority, recheck);
    await new Promise(resolve => setImmediate(resolve)); release();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.deepEqual(calls, ["claude-code-cli"]);
    assert.equal(readiness.refreshCalls, 1, "retry never refreshes unrelated runtimes or model catalogs");
    assert.equal(await harness.service.executionBindingReady(selected, authority), true, "positive observation replaces cached signed-out readiness");
    assert.equal(await harness.service.executionBindingReady({ runtimeKind: "codex-cli", providerProfileId: undefined }, authority), false,
      "another provider's execution failure survives");
    assert.equal(harness.events.events.length, 0, "retry observations do not alter saved account or model choices");
    await harness.service.executionBindingReady(selected, authority, recheck);
    assert.equal(calls.length, 1, "a healthy retry does not run another probe");
  });

  await assertContractCase("P10RETRYAUTHREFRESH-01/FR-RUNTIME-009: unavailable, unknown, remote-only, failed and older native observations retain the failure fence", async () => {
    const drivers = new FakeProviderAuthDriverRegistry({ drivers: [{ ...fakeProviderAuthDrivers.claude, loginQualified: false }] });
    const selected = { runtimeKind: "claude-code-cli", providerProfileId: undefined };
    for (const result of [undefined, [], [{ runtimeKind: "claude-code-cli", state: "loginRequired" }],
      [{ runtimeKind: "claude-code-cli", state: "available", discoveryState: "checking" }],
      [{ runtimeKind: "claude-code-cli", state: "available", executionBackendId: "remote:other" }], "throw", "newer"]) {
      const readiness = new FakeReadiness(); const harness = createHarness({ drivers, readiness });
      harness.service.recordExecutionFailure({ ...selected, reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
      if (result !== undefined) readiness.refreshKind = async () => {
        if (result === "throw") throw new Error("provider secret must not escape");
        if (result === "newer") {
          harness.service.recordExecutionFailure({ ...selected, reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
          return [{ runtimeKind: "claude-code-cli", state: "available" }];
        }
        return result;
      };
      assert.equal(await harness.service.executionBindingReady(selected, authority, { recheckFailure: true }), false);
      assert.equal(await harness.service.executionBindingReady(selected, authority), false);
      assert.equal(readiness.refreshCalls, 0, "unsupported scoped probes never fall back to the full catalog");
    }
    const readiness = new FakeReadiness(); let apiProbes = 0;
    readiness.refreshKind = async kind => { apiProbes += 1; return [{ runtimeKind: kind, state: "available" }]; };
    const harness = createHarness({ drivers, readiness });
    const api = { runtimeKind: "openrouter-api", providerProfileId: undefined };
    harness.service.recordExecutionFailure({ ...api, reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    assert.equal(await harness.service.executionBindingReady(api, authority, { recheckFailure: true }), false,
      "an API route's availability is not proof of an exact account credential");
    assert.equal(apiProbes, 0);
  });

  await assertContractCase("P10RETRYAUTHREFRESH-01/FR-RUNTIME-009: a later subject's retry waits for a fresh probe after a newer native failure", async () => {
    const drivers = new FakeProviderAuthDriverRegistry({ drivers: [{ ...fakeProviderAuthDrivers.claude, loginQualified: false }] });
    const readiness = new FakeReadiness(); const harness = createHarness({ drivers, readiness });
    const selected = { runtimeKind: "claude-code-cli", providerProfileId: undefined };
    const gates = []; readiness.refreshKind = async kind => {
      await new Promise(resolve => { gates.push(resolve); });
      return [{ runtimeKind: kind, displayName: "Claude", state: "available", reason: "authenticated" }];
    };
    harness.service.recordExecutionFailure({ ...selected, reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    const earlier = harness.service.executionBindingReady(selected, authority, { recheckFailure: true });
    await new Promise(resolve => setImmediate(resolve));
    harness.service.recordExecutionFailure({ ...selected, reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    const later = harness.service.executionBindingReady(selected, { ...authority, subjectId: "user:other" }, { recheckFailure: true });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(gates.length, 1);
    gates[0](); assert.equal(await earlier, false);
    await new Promise(resolve => setImmediate(resolve)); assert.equal(gates.length, 2, "new failure requires a probe started after it");
    gates[1](); assert.equal(await later, true);
  });

  await assertContractCase("P10RETRYAUTHREFRESH-01/FR-RUNTIME-009: retry observations cannot clear a changed profile or a newer exact-account failure", async () => {
    for (const mutation of ["newerFailure", "revision", "unknown", "throw"]) {
      const harness = createHarness();
      harness.drivers.setObservation("codex.subscription", {
        installationState: "installed", authenticationState: "ready", reason: "authenticated",
      });
      const created = await harness.service.create({ ...common(0, `retry-profile-${mutation}`), providerKind: "openai",
        runtimeKind: "codex-cli", label: "Same account", authenticationMethod: "oauth", driverId: "codex.subscription" }, authority);
      await harness.service.projection(authority);
      const selected = { runtimeKind: "codex-cli", providerProfileId: created.profile.id };
      harness.service.recordExecutionFailure({ ...selected, reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
      const observe = harness.drivers.observe.bind(harness.drivers); let enter, release;
      const entered = new Promise(resolve => { enter = resolve; }); const pending = new Promise(resolve => { release = resolve; });
      harness.drivers.observe = async (...args) => { enter(); await pending;
        if (mutation === "throw") throw new Error("unavailable");
        if (mutation === "unknown") return { installationState: "unknown", authenticationState: "ready", reason: "statusUnreadable" };
        return observe(...args); };
      const checking = harness.service.executionBindingReady(selected, authority, { recheckFailure: true }); await entered;
      if (mutation === "newerFailure") harness.service.recordExecutionFailure({ ...selected, reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
      if (mutation === "revision") await harness.service.startVerification({ ...common(1, "retry-profile-changed"),
        providerProfileId: created.profile.id, expectedProfileRevision: created.profile.revision }, authority);
      release(); assert.equal(await checking, false);
      assert.equal(await harness.service.executionBindingReady(selected, authority), false);
      assert.equal(harness.readiness.refreshCalls, 1);
    }
  });

  await assertContractCase("FR-RUNTIME-009/UI-157: verified profile repair clears only its own execution failure", async () => {
    const harness = createHarness();
    harness.drivers.setObservation("codex.subscription", {
      installationState: "installed", authenticationState: "ready", reason: "authenticated", runtimeVersion: "1.2.3",
    });
    const create = version => harness.service.create({ ...common(version, `create-repair-${version}`),
      providerKind: "openai", runtimeKind: "codex-cli", label: `Account ${version}`,
      authenticationMethod: "oauth", driverId: "codex.subscription" }, authority);
    const first = await create(0), second = await create(1);
    await harness.service.projection(authority);
    for (const { profile } of [first, second]) {
      harness.service.recordExecutionFailure({ providerProfileId: profile.id,
        runtimeKind: "codex-cli", reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    }
    const failed = await harness.service.projection(authority);
    const launch = failed.launchability.find(value => value.runtimeKind === "codex-cli");
    assert.equal(launch.state, "actionRequired", "a cached ready observation cannot hide exact-account execution failures");
    assert.equal(launch.reason, "authenticationExpired");
    const verifying = await harness.service.startVerification({ ...common(2, "repair-start"),
      providerProfileId: first.profile.id, expectedProfileRevision: first.profile.revision }, authority);
    const verified = await harness.service.completeVerification({ ...common(3, "repair-complete"),
      providerProfileId: first.profile.id, expectedProfileRevision: verifying.profile.revision }, authority);
    assert.equal(await harness.service.executionBindingReady({ providerProfileId: first.profile.id, runtimeKind: "codex-cli" }, authority), true);
    assert.equal(await harness.service.executionBindingReady({ providerProfileId: second.profile.id, runtimeKind: "codex-cli" }, authority), false);
    assert.deepEqual((await harness.service.projection(authority)).launchability.find(value => value.runtimeKind === "codex-cli").readyProfileIds,
      [first.profile.id]);
    assert.equal(harness.readiness.refreshCalls, 1, "profile verification does not require refreshing the whole catalog");
    const rechecking = await harness.service.startVerification({ ...common(4, "repair-recheck"),
      providerProfileId: first.profile.id, expectedProfileRevision: verified.profile.revision }, authority);
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    const observe = harness.drivers.observe.bind(harness.drivers);
    harness.drivers.observe = async (...args) => { entered(); await pending; return observe(...args); };
    const verifyingAgain = harness.service.completeVerification({ ...common(5, "repair-recheck-complete"),
      providerProfileId: first.profile.id, expectedProfileRevision: rechecking.profile.revision }, authority);
    await started;
    harness.service.recordExecutionFailure({ providerProfileId: first.profile.id,
      runtimeKind: "codex-cli", reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    release();
    await verifyingAgain;
    assert.equal(await harness.service.executionBindingReady({ providerProfileId: first.profile.id, runtimeKind: "codex-cli" }, authority), false,
      "verification cannot erase a failure reported after that verification started");
  });

  await assertContractCase("FR-RUNTIME-009/NFR-REL-001: a late refresh cannot erase a newer execution failure", async () => {
    const drivers = new FakeProviderAuthDriverRegistry({ drivers: [{ ...fakeProviderAuthDrivers.codex,
      loginQualified: false, disconnectQualified: false }] });
    const readiness = new FakeReadiness();
    const harness = createHarness({ drivers, readiness });
    await harness.service.projection(authority);
    harness.service.recordExecutionFailure({ runtimeKind: "codex-cli", reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    const refresh = readiness.refresh.bind(readiness);
    readiness.refresh = async () => { entered(); await pending; return refresh(); };
    const refreshing = harness.service.refreshProjection(authority);
    await started;
    harness.setNow("2026-08-30T00:01:00.000Z");
    harness.service.recordExecutionFailure({ runtimeKind: "codex-cli", reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    release();
    const result = await refreshing;
    assert.equal(result.launchability[0].reason, "authenticationExpired");
    assert.equal(await harness.service.executionBindingReady({ runtimeKind: "codex-cli", providerProfileId: undefined }, authority), false);
    await harness.service.refreshProjection(authority);
    assert.equal(await harness.service.executionBindingReady({ runtimeKind: "codex-cli", providerProfileId: undefined }, authority), true,
      "a later explicit refresh can clear the already-observed failure");
  });

  await assertContractCase("ADR-119/NFR-SEC-001: an unqualified global CLI session cannot become an exact ready profile", async () => {
    const drivers = new FakeProviderAuthDriverRegistry({
      drivers: [{
        ...fakeProviderAuthDrivers.codex,
        loginQualified: false,
        disconnectQualified: false,
      }],
      observations: {
        "codex.subscription": {
          installationState: "installed",
          authenticationState: "ready",
          reason: "authenticated",
          runtimeVersion: "1.2.3",
        },
      },
    });
    const harness = createHarness({ drivers });
    const created = await harness.service.create({
      ...common(0, "create-unqualified-profile"),
      providerKind: "openai",
      runtimeKind: "codex-cli",
      label: "Unqualified account",
      authenticationMethod: "oauth",
      driverId: "codex.subscription",
    }, authority);
    const projection = await harness.service.projection(authority);

    assert.equal(created.profile.state, "signedOut");
    assert.equal(created.profile.reason, "statusUnreadable");
    assert.equal(projection.profiles[0].availableActions.includes("verify"), false);
    assert.equal(projection.profiles[0].availableActions.includes("signIn"), false);
    await assert.rejects(harness.service.startVerification({
      ...common(1, "verify-unqualified-profile"),
      providerProfileId: created.profile.id,
      expectedProfileRevision: 1,
    }, authority), ProviderAccountDriverError);
    assert.equal(harness.events.events.length, 1);
    assert.equal(await harness.service.executionBindingReady({
      providerProfileId: created.profile.id,
      runtimeKind: "codex-cli",
    }, authority), false);
    assert.equal(await harness.service.executionBindingReady({
      providerProfileId: undefined,
      runtimeKind: "codex-cli",
    }, authority), true);
  });

  await assertContractCase("ADR-119/FR-EXT-001: profile login is durable, fenced, and verified from readiness", async () => {
    const harness = createHarness();
    const created = await harness.service.create({
      ...common(0, "create-profile-1"),
      providerKind: "openai",
      runtimeKind: "codex-cli",
      label: "Work account",
      accountHint: "work",
      authenticationMethod: "oauth",
      driverId: "codex.subscription",
    }, authority);
    harness.setNow("2026-08-30T00:01:00.000Z");
    const started = await harness.service.beginLogin({
      ...common(1, "begin-login-1"),
      providerProfileId: created.profile.id,
      expectedProfileRevision: 1,
    }, authority);
    const sessionId = started.profile.activeSession.id;
    harness.setNow("2026-08-30T00:02:00.000Z");
    const awaiting = await harness.service.markAwaitingHuman({
      ...common(2, "await-login-1"),
      providerProfileId: created.profile.id,
      expectedProfileRevision: 2,
      sessionId,
    }, authority);
    harness.drivers.setObservation("codex.subscription", {
      installationState: "installed",
      authenticationState: "ready",
      reason: "authenticated",
      runtimeVersion: "1.2.3",
    });
    harness.setNow("2026-08-30T00:03:00.000Z");
    const verifying = await harness.service.startVerification({
      ...common(3, "verify-start-1"),
      providerProfileId: created.profile.id,
      expectedProfileRevision: 3,
      sessionId,
    }, authority);
    harness.setNow("2026-08-30T00:04:00.000Z");
    const verified = await harness.service.completeVerification({
      ...common(4, "verify-complete-1"),
      providerProfileId: created.profile.id,
      expectedProfileRevision: 4,
    }, authority);

    assert.equal(awaiting.profile.state, "awaitingHuman");
    assert.equal(verifying.profile.state, "verifying");
    assert.equal(verified.profile.state, "ready");
    assert.equal(verified.registry.version, 5);
    assert.equal(verified.profile.activeSession, undefined);
    assert.equal(await harness.service.executionBindingReady({
      providerProfileId: verified.profile.id,
      runtimeKind: "codex-cli",
    }, authority), true);
    assert.equal(await harness.service.executionBindingReady({
      providerProfileId: verified.profile.id,
      runtimeKind: "claude-code-cli",
    }, authority), false);
    assert.equal(await harness.service.executionBindingReady({
      providerProfileId: undefined,
      runtimeKind: "codex-cli",
    }, authority), false);
    assert.equal(harness.events.events.every(({ actor }) => actor.kind === "human"), true);
    const persisted = JSON.stringify(harness.events.events);
    for (const forbidden of ["apiKey", "token", "authorizationCode", "cookie", "providerOutput"]) {
      assert.equal(persisted.includes(forbidden), false, forbidden);
    }
  });

  await assertContractCase("ADR-119/NFR-REL-001: exact create retry deduplicates without allocating another profile", async () => {
    const harness = createHarness();
    const command = {
      ...common(0, "create-profile-retry"),
      providerKind: "anthropic",
      runtimeKind: "claude-code-cli",
      label: "Personal",
      authenticationMethod: "oauth",
      driverId: "claude.subscription",
    };
    const first = await harness.service.create(command, authority);
    const duplicate = await harness.service.create(command, authority);

    assert.equal(first.profile.id, duplicate.profile.id);
    assert.equal(duplicate.append.status, "deduplicated");
    assert.equal(harness.events.events.length, 1);
  });

  await assertContractCase("ADR-119/NFR-SEC-001: references prevent disconnect/removal and no replacement is selected", async () => {
    const harness = createHarness({ referenceCount: 2 });
    harness.drivers.setObservation("codex.subscription", {
      installationState: "installed",
      authenticationState: "ready",
      reason: "authenticated",
      runtimeVersion: "1.2.3",
    });
    const created = await harness.service.create({
      ...common(0, "create-referenced"),
      providerKind: "openai",
      runtimeKind: "codex-cli",
      label: "Referenced",
      authenticationMethod: "oauth",
      driverId: "codex.subscription",
    }, authority);
    const projection = await harness.service.projection(authority);
    assert.equal(projection.profiles[0].referenceCount, 2);
    assert.equal(projection.profiles[0].availableActions.includes("disconnect"), false);
    assert.equal(projection.profiles[0].availableActions.includes("remove"), false);
    await assert.rejects(harness.service.remove({
      ...common(1, "remove-referenced"),
      providerProfileId: created.profile.id,
      expectedProfileRevision: 1,
    }, authority), ProviderAccountConflictError);
    assert.equal(harness.events.events.length, 1);
  });

  await assertContractCase("ADR-136/FR-RUNTIME-001: exact NVIDIA API profile exposes only native vault coordinates", async () => {
    const observeCalls = [];
    let credentialReady = true;
    const nvidiaDriver = {
      driverId: "nvidia.kimi-api",
      providerKind: "nvidia",
      runtimeKind: "nvidia-kimi-api",
      displayName: "NVIDIA Kimi K3 API",
      authenticationMethods: ["apiKey"],
      nativeDriverId: "nvidia.kimi-api",
      loginQualified: true,
      disconnectQualified: true,
    };
    const drivers = {

      /** Expose only the NVIDIA driver under test. */
      async listDrivers() { return [structuredClone(nvidiaDriver)]; },

      /** Derive signed-in status from the presence of the native credential binding. */
      async observe(driverId, binding) {
        observeCalls.push({ driverId, binding: structuredClone(binding) });
        return binding === undefined || !credentialReady
          ? {
              installationState: "installed",
              authenticationState: "signedOut",
              reason: "loginRequired",
              runtimeVersion: "nvidia-openai-compatible-v1",
            }
          : {
              installationState: "installed",
              authenticationState: "ready",
              reason: "authenticated",
              runtimeVersion: "nvidia-openai-compatible-v1",
            };
      },
    };
    const harness = createHarness({
      drivers,
      readiness: new FakeReadiness([{
        runtimeKind: "nvidia-kimi-api",
        displayName: "NVIDIA Kimi K3 API",
        state: "available",
        reason: "authenticated",
        version: "nvidia-openai-compatible-v1",
      }]),
    });
    const created = await harness.service.create({
      ...common(0, "create-nvidia-kimi"),
      providerKind: "nvidia",
      runtimeKind: "nvidia-kimi-api",
      label: "NVIDIA Kimi",
      authenticationMethod: "apiKey",
      driverId: "nvidia.kimi-api",
    }, authority);
    const attached = await harness.service.attachCredential({
      ...common(1, "attach-nvidia-key"),
      providerProfileId: created.profile.id,
      expectedProfileRevision: created.profile.revision,
      credentialRef: "credential:opaque-1",
      vaultVersion: 7,
    }, authority);
    const verifying = await harness.service.startVerification({
      ...common(2, "verify-nvidia-key"),
      providerProfileId: created.profile.id,
      expectedProfileRevision: attached.profile.revision,
    }, authority);
    const verified = await harness.service.completeVerification({
      ...common(3, "complete-nvidia-key"),
      providerProfileId: created.profile.id,
      expectedProfileRevision: verifying.profile.revision,
    }, authority);
    const binding = await harness.service.executionCredentialBinding({
      providerProfileId: created.profile.id,
      runtimeKind: "nvidia-kimi-api",
    }, authority);
    const projection = await harness.service.projection(authority);

    assert.equal(verified.profile.state, "ready");
    assert.deepEqual(observeCalls.at(-1), {
      driverId: "nvidia.kimi-api",
      binding: {
        providerProfileId: created.profile.id,
        credentialRef: "credential:opaque-1",
        vaultVersion: 7,
        profileRevision: verified.profile.revision,
      },
    });
    assert.deepEqual(binding, {
      providerProfileId: created.profile.id,
      credentialRef: "credential:opaque-1",
      vaultVersion: 7,
      profileRevision: verified.profile.revision,
    });
    assert.equal(projection.launchability[0].state, "ready");
    assert.deepEqual(projection.launchability[0].readyProfileIds, [created.profile.id]);
    const otherAuthority = { ...authority, subjectId: "user:other" };
    const otherBefore = await harness.service.projection(otherAuthority);
    const observationsBeforePublication = observeCalls.length;
    const refreshesBeforePublication = harness.readiness.refreshCalls;
    harness.setNow("2026-08-30T00:01:00.000Z");
    harness.readiness.publish(harness.readiness.snapshot());
    const readyAfterPublication = await harness.service.projection(authority);
    const otherAfter = await harness.service.projection(otherAuthority);
    assert.deepEqual(readyAfterPublication.profiles, projection.profiles);
    assert.deepEqual(readyAfterPublication.launchability[0].readyProfileIds, [created.profile.id]);
    assert.deepEqual(otherAfter.profiles, otherBefore.profiles);
    assert.deepEqual(otherAfter.launchability[0].readyProfileIds, []);
    assert.equal(otherAfter.launchability[0].state, "actionRequired");
    assert.equal(readyAfterPublication.launchability[0].observedAt, "2026-08-30T00:01:00.000Z");
    assert.equal(otherAfter.launchability[0].observedAt, "2026-08-30T00:01:00.000Z");
    assert.equal(observeCalls.length, observationsBeforePublication,
      "runtime publication retains exact per-authority profile observations without verifying credentials");
    assert.equal(harness.readiness.refreshCalls, refreshesBeforePublication);
    harness.service.recordExecutionFailure({ runtimeKind: "nvidia-kimi-api", providerProfileId: created.profile.id,
      reasonCode: "PROVIDER_AUTHENTICATION_REJECTED" });
    const beforeRetry = observeCalls.length;
    assert.equal(await harness.service.executionBindingReady({ runtimeKind: "nvidia-kimi-api", providerProfileId: created.profile.id },
      authority, { recheckFailure: true }), true);
    assert.equal(observeCalls.length, beforeRetry + 1, "retry probes just the selected native-vault binding");
    assert.deepEqual(observeCalls.at(-1).binding, binding);
    assert.equal(harness.readiness.refreshCalls, refreshesBeforePublication, "exact account retry never refreshes provider catalogs");
    harness.setNow("2026-08-30T00:02:00.000Z");
    credentialReady = false;
    const rejected = await harness.service.refreshProjection(authority);
    assert.equal(rejected.launchability[0].state, "actionRequired");
    assert.equal(rejected.launchability[0].reason, "profileVerificationRequired");
    assert.equal(await harness.service.executionBindingReady({
      providerProfileId: created.profile.id,
      runtimeKind: "nvidia-kimi-api",
    }, authority), false);
    harness.readiness.publish(harness.readiness.snapshot());
    assert.equal((await harness.service.projection(authority)).launchability[0].reason,
      "profileVerificationRequired", "runtime readiness cannot repair a rejected exact profile");
    assert.equal(await harness.service.executionBindingReady({
      providerProfileId: created.profile.id, runtimeKind: "nvidia-kimi-api",
    }, authority), false);
    assert.equal(JSON.stringify(harness.events.events).includes("nvapi-"), false);
  });
}
