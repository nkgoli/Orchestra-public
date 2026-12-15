// Verifies installed ACP runtime launch, readiness, sessions, and shutdown behavior.
import assert from "node:assert/strict";
import { OpenRouterModelCatalog } from "../../../../dist/infrastructure/runtime/index.js";
import { FakeOpenRouterFetch } from "../../../../../testkit/src/openrouter-fixture.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ConversationalTurnEvidenceCollector,
  createDeferredInstalledAcpAgentRuntime,
  createManagedInstalledAcpAgentRuntime,
  qualifyRemoteSharingCapability,
  waitForManagedAcpReadiness,
} from "../../../../dist/composition/sidecar/installed-acp-agent-runtime.js";
import { ExecutionFailureError } from "../../../../dist/ports/index.js";
import { FakeAcpRuntimeHostClient, FakeAgentBackend } from "../../../../../testkit/src/index.mjs";
import { adjustableLimits, validateAgentTaskResultEvidence } from "../../../../dist/domain/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await assertContractCase("P10MUSE-04/FR-RUNTIME-006/008/009: selected Muse discovery and both session roles retain the exact native host and model", async t => {
    const fixture = await managedLaunchFixture(t, { installedMuse: true, runtimeKinds: ["muse-code-cli"] });
    const runtime = fixture.runtime;
    assert.deepEqual(fixture.launches.map(({ options }) => options.agent), ["muse"]);
    assert.equal(fixture.discoveryFetches, 0);
    const profile = runtime.profile("muse-code-cli");
    assert.equal(profile.program, fixture.museExecutable);
    assert.equal(profile.runtimeKind, "muse-code-cli");
    assert.equal(profile.target.configuredModel, "user-configured", "the sentinel leaves model selection to Muse");
    assert.equal(runtime.profile("codex-cli"), undefined);
    assert.deepEqual(await runtime.readiness.refreshModels("muse-code-cli"), [{ id: "muse-fixture-choice", label: "Muse fixture choice" }]);
    const ready = (await runtime.readiness.refresh()).find(({ runtimeKind }) => runtimeKind === "muse-code-cli");
    assert.equal(ready.state, "available");
    for (const role of ["manager", "consultant"]) {
      const session = runtime.sessions.open({
        ...remoteSessionConfig(),
        profile: { ...profile, target: { ...profile.target, configuredModel: "muse-fixture-choice" } },
        cwd: join(fixture.dataRoot, role),
        env: {ORCHESTRA_AGENT_BRIDGE_URL:"http://127.0.0.1:1",ORCHESTRA_AGENT_BRIDGE_TOKEN:"fake-attempt-authority"},
        executionBackendId: "acp-runtime",
        role,
        sandbox: role === "manager" ? "read-only" : "workspace-write",
        reasoningEffort: "high",
      });
      await session.prepare();
      const launch = fixture.launches.at(-1);
      assert.equal(launch.options.agent, "muse");
      assert.equal(launch.options.environment.MUSE_CLI, fixture.museExecutable);
      assert.equal(launch.options.workspaceAccess, role === "manager" ? "readOnly" : "readWrite");
      const start = launch.client.requests.find(({ method }) => method === "session.start");
      assert.equal(start.params.model, "muse-fixture-choice");
      assert.equal(start.params.reasoningEffort, "high");
      await session.close();
    }
    assert.equal(fixture.launches.some(({ client }) => client.requests.some(({ method }) => method === "turn.start")), false);
    const noHome = runtime.sessions.open({ ...remoteSessionConfig(),
      profile: { ...profile, installedMuse: { sha256: `sha256:${createHash("sha256").update("fixture only: injected client, no process launch").digest("hex")}` } },
      cwd: join(fixture.dataRoot, "no-admitted-home"), executionBackendId: "acp-runtime", role: "manager", sandbox: "read-only",
      env: { ORCHESTRA_MUSE_CONFIG_HOME: join(fixture.dataRoot, "unadmitted-turn-home") },
    });
    const beforeMissingHome = fixture.launches.length;
    try {
      await assert.rejects(noHome.prepare(), error => error.cause?.message === "ACP_RUNTIME_MUSE_CONFIG_HOME_INVALID",
        "known native metadata with no home cannot inherit an unrelated factory or per-turn home");
      assert.equal(fixture.launches.length, beforeMissingHome);
    } finally { await noHome.close(); }
  });
  await assertContractCase("ADR-301/FR-RUNTIME-008: selected CLI discovery never touches other providers or model servers", async t => {
    const cli = await managedLaunchFixture(t, { configuredProvider: true, installedCopilot: true, runtimeKinds: ["codex-cli"] });
    assert.deepEqual(cli.launches.map(launch => launch.options.agent), ["codex"]);
    assert.equal(cli.discoveryFetches, 0);
    assert.ok(cli.runtime.profile("codex-cli"));
    for (const other of ["claude-code-cli", "github-copilot-cli", "openrouter-api", "nvidia-kimi-api", "custom-api"]) assert.equal(cli.runtime.profile(other), undefined);
    const savedFetch = globalThis.fetch;
    let unexpectedFetches = 0;
    globalThis.fetch = async () => { unexpectedFetches += 1; throw new Error("UNRELATED_MODEL_SERVER"); };
    try { await cli.runtime.readiness.refresh(); } finally { globalThis.fetch = savedFetch; }
    assert.equal(unexpectedFetches, 0, "selected readiness does not later refresh Ollama");
    const api = await managedLaunchFixture(t, { openRouter: true, runtimeKinds: ["openrouter-api"] });
    assert.equal(api.launches.length, 0); assert.equal(api.discoveryFetches, 0);
    assert.ok(api.runtime.profile("openrouter-api"));
    assert.equal(api.runtime.profile("nvidia-kimi-api"), undefined);
  });
  await assertContractCase("UI-157/FR-RUNTIME-008: a restart discovers saved local Managers once without delaying the listener", { timeout: 20_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-startup-manager-"));
    const calls = [];
    const kinds = ["codex-cli", "claude-code-cli", "muse-code-cli", "openrouter-api"];
    let complete;
    const deferred = createDeferredInstalledAcpAgentRuntime(kinds.map(kind => observation(kind, kind, "notInstalled")), {
      selectedRuntime: async kind => {
        calls.push(kind);
        if (kind !== "codex-cli") throw new Error("PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
        return new Promise(resolve => { complete = () => resolve({
          readiness: { snapshot: () => [observation(kind, "Codex", "available")] },
          async close() {},
        }); });
      },
    });
    let sidecar;
    t.after(async () => {
      complete?.();
      await sidecar?.close();
      await deferred.runtime.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });
    const { startSidecar } = await import("../../../../dist/composition/sidecar/runtime.js");
    const codingAgentReadiness = deferred.runtime.readiness;
    sidecar = await startSidecar({ dataRoot: root, codingAgentReadiness });
    const api = async (path, body) => {
      const response = await fetch("http://127.0.0.1:" + sidecar.port + path, {
        method: body ? "POST" : "GET", headers: { "x-orchestra-session": sidecar.sessionToken,
          ...(body && { "content-type": "application/json" }) }, ...(body && { body: JSON.stringify(body) }),
      });
      assert.ok(response.ok, path + " status " + response.status);
      return response.json();
    };
    const status = () => api("/runtime/coding-agents");
    assert.equal((await status()).discovering, false, "empty installation stays idle");
    const agent = (id, runtimeKind) => ({ id, name: id, runtimeKind, role: "Designer", color: "#aabbcc" });
    for (const [i, kind] of ["codex-cli", "codex-cli", "claude-code-cli", undefined].entries()) {
      await api("/projects", { expectedVersion: i + 1, idempotencyKey: "add-project-" + i,
        project: { id: "studio-" + i, name: "Studio " + i, organization: "Local", environment: "Development",
          dataClassification: "local", definitionSchemaVersion: 1,
          team: { manager: agent("lead-" + i, kind), consultants: [agent("artist-" + i, "muse-code-cli")] } } });
    }
    assert.deepEqual(calls, [], "saving preferences does not start a provider");
    await sidecar.close();
    sidecar = await startSidecar({ dataRoot: root, codingAgentReadiness });
    const pending = await status();
    assert.equal(pending.discovering, true);
    assert.deepEqual(pending.runtimes.map(row => row.discoveryState), ["checking", "checked", "notChecked", "notChecked"]);
    const activation = codingAgentReadiness.ensureReady("codex-cli");
    assert.deepEqual(calls, ["codex-cli", "claude-code-cli"], "activation shares the pending Manager probe");
    complete();
    await activation;
    const settled = await status();
    assert.equal(settled.discovering, false);
    assert.equal(settled.runtimes[0].state, "available");
    assert.equal(settled.runtimes[1].state, "unavailable", "one failed check cannot suppress the ready Manager");
    assert.equal(calls.length, 2, "status reads do not rediscover providers");
  });

  await assertContractCase("ADR-301/FR-RUNTIME-008/009: lazy provider joins are independent, bounded and preserve selected routes", async () => {
    const kinds = ["codex-cli", "claude-code-cli", "openrouter-api", "github-copilot-cli", "muse-code-cli"];
    const admissions = []; const closes = []; const opens = []; const added = []; let releaseClaude; let expire;
    const installed = (kind, state = "available") => ({
      backendId: "acp-runtime",
      readiness: { snapshot: () => [{ ...observation(kind, kind, state), ...(state === "loginRequired" ? { reason: "loginRequired" } : {}) }], async refresh() { return this.snapshot(); }, async refreshModels() { return [{ id: kind, label: kind }]; } },
      profile: selected => selected === kind ? { runtimeKind: kind } : undefined,
      sessions: { open: config => { opens.push(config.profile.runtimeKind); return { selected: kind }; } },
      addRemoteRoute: route => added.push([kind, route.executionBackendId]), async removeRemoteRoute() {},
      async close() { closes.push(kind); },
    });
    const deferred = createDeferredInstalledAcpAgentRuntime(kinds.map(kind => observation(kind, kind, "notInstalled")), {
      selectedRuntime: async kind => {
        admissions.push(kind);
        if (kind === "claude-code-cli") return new Promise(resolve => { releaseClaude = resolve; });
        if (kind === "github-copilot-cli") throw new Error("ACP_RUNTIME_CONNECTION_FAILED");
        return installed(kind, kind === "muse-code-cli" ? "loginRequired" : "available");
      },
      scheduleTimeout: callback => { expire = callback; return () => {}; },
    });
    const ready = deferred.runtime.readiness;
    assert.equal(ready.discovering(), false); assert.deepEqual(admissions, []);
    assert.equal(ready.snapshot()[0].state, "unavailable", "idle unprobed is not a missing installation");
    assert.equal(ready.snapshot()[0].discoveryState, "notChecked");
    const slow = ready.ensureReady("claude-code-cli");
    assert.equal(slow, ready.ensureReady("claude-code-cli"));
    assert.equal(ready.starting("claude-code-cli"), true); assert.equal(ready.starting("codex-cli"), false);
    const pendingClaude = ready.snapshot().find(value => value.runtimeKind === "claude-code-cli");
    assert.equal(pendingClaude.discoveryState, "checking");
    assert.equal(pendingClaude.statusDetail, "Orchestra is checking this agent runtime.");
    assert.equal(ready.snapshot()[0].discoveryState, "notChecked", "another provider's check does not check Codex");
    const fast = ready.ensureReady("codex-cli");
    assert.equal(fast, ready.ensureReady("codex-cli"));
    await fast;
    assert.equal(ready.snapshot()[0].discoveryState, "checked");
    assert.deepEqual(admissions, ["claude-code-cli", "codex-cli"]);
    assert.equal(ready.discovering(), true, "unrelated pending provider does not withhold the ready provider");
    assert.deepEqual(deferred.runtime.sessions.open({ profile: deferred.runtime.profile("codex-cli") }), { selected: "codex-cli" });
    await ready.ensureReady("openrouter-api");
    assert.deepEqual(await ready.refreshModels("codex-cli"), [{ id: "codex-cli", label: "codex-cli" }]);
    await assert.rejects(ready.ensureReady("github-copilot-cli"), /ACP_RUNTIME_CONNECTION_FAILED/);
    await assert.rejects(ready.ensureReady("github-copilot-cli"), /ACP_RUNTIME_CONNECTION_FAILED/);
    assert.equal(admissions.filter(kind => kind === "github-copilot-cli").length, 2, "failed preparation is retried only on a fresh selected request");
    const failedCopilot = ready.snapshot().find(value => value.runtimeKind === "github-copilot-cli");
    assert.equal(failedCopilot.discoveryState, "checked");
    assert.equal(failedCopilot.state, "unavailable");
    assert.equal(failedCopilot.statusDetail, "Provider availability could not be checked.");
    await assert.rejects(ready.ensureReady("muse-code-cli"), /PROJECT_RUNTIME_NOT_AUTHENTICATED/);
    await assert.rejects(ready.ensureReady("muse-code-cli"), /PROJECT_RUNTIME_NOT_AUTHENTICATED/);
    assert.equal(admissions.filter(kind => kind === "muse-code-cli").length, 2, "an unavailable provider observation can be re-probed");
    await ready.ensureReady("codex-cli");
    assert.equal(admissions.filter(kind => kind === "codex-cli").length, 1);
    const rejectedSlow = assert.rejects(slow, /PROJECT_RUNTIME_CLOSED/);
    await deferred.runtime.close(); await rejectedSlow;
    assert.equal(ready.discovering(), false);
    releaseClaude(installed("claude-code-cli")); await new Promise(resolve => setImmediate(resolve));
    assert.equal(closes.filter(kind => kind === "claude-code-cli").length, 1);
    await assert.rejects(ready.ensureReady("codex-cli"), /PROJECT_RUNTIME_CLOSED/);
    assert.deepEqual(opens, ["codex-cli"]);

    let calls = 0; let late;
    const bounded = createDeferredInstalledAcpAgentRuntime([observation("codex-cli", "Codex", "notInstalled")], {
      selectedRuntime: () => { calls += 1; return new Promise(resolve => { late = resolve; }); },
      scheduleTimeout: callback => { expire = callback; return () => {}; },
    });
    const timed = assert.rejects(bounded.runtime.readiness.ensureReady("codex-cli"), /PROJECT_RUNTIME_STARTUP_TIMEOUT/);
    expire(); await timed;
    const join = bounded.runtime.readiness.ensureReady("codex-cli");
    assert.equal(calls, 1, "a timed-out observer never starts duplicate provider preparation");
    late(installed("codex-cli")); await join; await bounded.runtime.close();

    const refreshed = [];
    const explicit = createDeferredInstalledAcpAgentRuntime(kinds.map(kind => observation(kind, kind, "notInstalled")), {
      selectedRuntime: async kind => { refreshed.push(kind); return installed(kind); },
    });
    explicit.runtime.addRemoteRoute({ executionBackendId: "remote:fixture", readiness: observation("codex-cli", "Worker", "available") });
    await explicit.runtime.readiness.refresh();
    assert.deepEqual(refreshed.sort(), [...kinds].sort(), "explicit Settings refresh admits the full catalog");
    assert.equal(added.length, kinds.length, "enrolled remote routes reach every selected session factory");
    const before = closes.length;
    await explicit.runtime.readiness.refresh();
    assert.equal(refreshed.length, kinds.length * 2, "explicit refresh rechecks admitted providers too");
    assert.equal(closes.length, before, "active session factories survive a catalog refresh");
    await explicit.runtime.close();
    assert.equal(closes.length, before + kinds.length * 2);
  });

  await assertContractCase("FR-RUNTIME-002/008: desktop reconnect and missing Codex files update only the next turn", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-retired-cli-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const kind = "codex-cli";
    const profile = version => ({ runtimeKind: kind, program: join(root, version, "codex.exe"),
      target: { packageOrBinaryVersion: version } });
    const host = version => join(root, version, "codex-code-mode-host.exe");
    for (const version of ["one", "two", "three", "four"]) {
      await mkdir(join(root, version));
      await writeFile(profile(version).program, "fixture");
      if (version !== "four") await writeFile(host(version), "fixture");
    }
    let current = profile("one");
    const reads = [], events = [], builds = [], closed = [];
    const gate = Promise.withResolvers();
    const deferred = createDeferredInstalledAcpAgentRuntime(
      [kind, "claude-code-cli", "custom-api"].map(key => observation(key, key, "unavailable")), {
        installedUpdates: {
          diagnostics: { async record(event) { events.push(event); } },
          async observe(key) { reads.push(key); await gate.promise; return current; },
        },
        async selectedRuntime(key, selected = key === kind ? current : undefined) {
          if (key === kind && !selected) throw new Error("PROJECT_RUNTIME_PROVIDER_UNAVAILABLE");
          builds.push(key);
          return {
            backendId: "acp-runtime",
            profile: () => selected,
            readiness: { snapshot: () => [observation(key, key, "available")] },
            sessions: { open: () => ({ program: selected.program }) },
            async close() { closed.push(selected?.program); },
          };
        },
      });
    t.after(() => deferred.runtime.close());
    const { readiness } = deferred.runtime;
    await readiness.recheckInstalled();
    assert.deepEqual(builds, [], "a fresh service does not warm unused providers");
    await readiness.ensureReady(kind);
    await readiness.ensureReady("custom-api");
    const held = deferred.runtime.sessions.open({ profile: current });
    assert.equal(await deferred.ensureInstalledCurrent(kind), false);
    assert.deepEqual(reads, [], "healthy turns do not discover providers");
    current = profile("two");
    const reconnect = readiness.recheckInstalled();
    const next = deferred.ensureInstalledCurrent(kind);
    gate.resolve();
    assert.equal(await next, true, "a new turn joins discovery for its installation");
    await reconnect;
    assert.equal(deferred.runtime.profile(kind).program, current.program);
    assert.deepEqual(reads, [kind]);
    assert.deepEqual(builds, [kind, "custom-api", kind], "no idle CLI or API discovery");
    assert.equal(held.program, profile("one").program);
    assert.deepEqual(closed, [], "the previous session is still available to active work");

    await rm(host("two"));
    current = profile("three");
    await deferred.ensureInstalledCurrent(kind);
    assert.equal(deferred.runtime.profile(kind).program, current.program, "the host alone can be removed");
    await rm(current.program);
    current = profile("four");
    await deferred.ensureInstalledCurrent(kind);
    assert.equal(deferred.runtime.profile(kind).program, current.program);
    assert.equal(await deferred.ensureInstalledCurrent(kind), false, "no separate host is required for a distribution without one");
    assert.deepEqual(reads, [kind, kind, kind]);
    await rm(current.program);
    await assert.rejects(deferred.ensureInstalledCurrent(kind), /PROJECT_RUNTIME_PROVIDER_UNAVAILABLE/);
    assert.deepEqual(events.map(event => event.code), ["INSTALLED_CLI_RETIRED_RECOVERED", "INSTALLED_CLI_RETIRED_RECOVERED",
      "INSTALLED_CLI_RETIRED_UNAVAILABLE"]);
    assert.ok(!JSON.stringify(events).includes("orchestra-retired-cli-"));

    current = undefined;
    await assert.rejects(readiness.recheckInstalled(), /PROJECT_RUNTIME_PROVIDER_UNAVAILABLE/);
    assert.equal(deferred.runtime.profile(kind), undefined, "no route remains during the installation gap");
    current = profile("one");
    await deferred.ensureInstalledCurrent(kind);
    assert.equal(deferred.runtime.profile(kind).program, current.program, "the next use recovers after installation completes");
  });

  for (const kind of ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli"]) await assertContractCase(`P10CODEXLIVE-01/FR-RUNTIME-002/008: on-demand ${kind} updates coalesce, publish atomically and preserve held sessions`, async () => {
    const closes = [], builds = [], successful = [], states = [];
    const profile = version => ({ runtimeKind: kind, program: `C:/fake/${kind}.exe`, target: { packageOrBinaryVersion: version },
      ...(kind === "muse-code-cli" ? { installedMuse: { sha256: `sha256:${"a".repeat(64)}` } } : {}) });
    let observed = profile("codex-cli 0.163.0"), reads = 0, fail = false, admissionFails = false, holdObservation, releaseObservation, holdAdmission, releaseAdmission;
    const installed = selected => ({ backendId: "acp-runtime",
      readiness: { snapshot: () => [observation(kind, kind, "available")], async refresh() { return this.snapshot(); } },
      profile: selectedKind => selectedKind === kind ? selected : undefined,
      sessions: { open: () => ({ version: selected.target.packageOrBinaryVersion }) },
      addRemoteRoute() {}, async removeRemoteRoute() {}, async close() { closes.push(selected.target.packageOrBinaryVersion); },
    });
    const deferred = createDeferredInstalledAcpAgentRuntime([observation(kind, kind, "notInstalled")], {
      selectedRuntime: async (selectedKind, selected = observed) => {
        assert.equal(selectedKind, kind); builds.push(selected.target.packageOrBinaryVersion);
        if (admissionFails) throw new Error("FIXTURE_CODEX_ADMISSION_FAILED");
        if (holdAdmission) await new Promise(resolve => { releaseAdmission = resolve; });
        successful.push(selected);
        return installed(selected);
      },
      installedUpdates: {
        observe: async selectedKind => {
          assert.equal(selectedKind, kind);
          reads += 1;
          if (holdObservation) await new Promise(resolve => { releaseObservation = resolve; });
          if (fail) throw new Error("FIXTURE_NATIVE_INVENTORY_UNAVAILABLE");
          return observed;
        },
      },
    });
    const readiness = deferred.runtime.readiness;
    readiness.subscribe(values => states.push(values[0].state));
    assert.equal(reads, 0, "construction and snapshots never discover installed updates");
    await readiness.ensureReady(kind);
    const held = deferred.runtime.sessions.open({ profile: deferred.runtime.profile(kind) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 0, "using an installed runtime never creates a polling loop");
    states.length = 0;
    observed = profile("codex-cli 0.167.0"); holdObservation = true; holdAdmission = true;
    const explicit = readiness.recheckInstalled();
    const joined = readiness.refreshKind(kind);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1, "concurrent on-demand refresh joins one observation");
    releaseObservation();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(deferred.runtime.profile(kind).target.packageOrBinaryVersion, "codex-cli 0.163.0");
    assert.equal(readiness.snapshot()[0].state, "available", "admission never exposes an unavailable pulse");
    releaseAdmission(); await Promise.all([explicit, joined]);
    holdObservation = false; holdAdmission = false;
    assert.deepEqual(builds, ["codex-cli 0.163.0", "codex-cli 0.167.0"], "same-path native version changes rebuild once");
    assert.deepEqual(held, { version: "codex-cli 0.163.0" }, "the held session keeps its original runtime");
    assert.deepEqual(deferred.runtime.sessions.open({ profile: deferred.runtime.profile(kind) }), { version: "codex-cli 0.167.0" });
    assert.deepEqual(closes, []);
    assert.ok(states.every(state => state === "available"));
    await readiness.refreshKind(kind);
    assert.equal(builds.length, 2, "an unchanged route/version never rebuilds the runtime");
    fail = true;
    await assert.rejects(readiness.refreshKind(kind), /FIXTURE_NATIVE_INVENTORY_UNAVAILABLE/);
    assert.equal(readiness.snapshot()[0].state, "available");
    assert.equal(deferred.runtime.profile(kind).target.packageOrBinaryVersion, "codex-cli 0.167.0");
    fail = false; admissionFails = true;
    observed = { ...profile("codex-cli 0.168.0"), program: "C:/fake/replacement/codex.exe" };
    await assert.rejects(readiness.refreshKind(kind), /FIXTURE_CODEX_ADMISSION_FAILED/);
    assert.equal(deferred.runtime.profile(kind).target.packageOrBinaryVersion, "codex-cli 0.167.0");
    assert.equal(readiness.snapshot()[0].state, "available", "a failed candidate never withdraws the usable runtime");
    admissionFails = false; await readiness.refreshKind(kind);
    assert.equal(deferred.runtime.profile(kind).program, "C:/fake/replacement/codex.exe");
    assert.deepEqual(closes, [], "successful replacement still leaves existing sessions alive");
    if (kind === "muse-code-cli") {
      observed = { ...observed, installedMuse: { sha256: `sha256:${"b".repeat(64)}` } };
      await readiness.refreshKind(kind);
      assert.equal(deferred.runtime.profile(kind).installedMuse.sha256, observed.installedMuse.sha256,
        "same-path same-version Muse byte updates retain the new native fingerprint");
      assert.equal(builds.length, 5);
      observed = { ...observed, installedMuse: { ...observed.installedMuse, configHome: "C:/fake/muse-home-new" } };
      await readiness.refreshKind(kind);
      assert.equal(deferred.runtime.profile(kind).installedMuse.configHome, observed.installedMuse.configHome,
        "an explicit refresh also adopts a changed admitted native Muse home");
      assert.equal(builds.length, 6);
    }
    const completedBuilds = builds.length;
    holdObservation = true;
    const late = readiness.refreshKind(kind).catch(() => undefined);
    await new Promise(resolve => setImmediate(resolve));
    await deferred.runtime.close();
    assert.equal(builds.length, completedBuilds, "shutdown does not wait for or start another admission");
    observed = profile("codex-cli 0.169.0"); releaseObservation();
    await late;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(builds.length, completedBuilds, "a late observation cannot replace a closed runtime");
    assert.deepEqual(closes.sort(), successful.map(value => value.target.packageOrBinaryVersion).sort());
  });

  for (const kind of ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli"]) await assertContractCase(`P10CODEXLIVE-01/FR-RUNTIME-008: explicit ${kind} refresh retains confirmed sign-out and same-route backend recovery`, async () => {
    const selected = { runtimeKind: kind, program: "C:/fake/codex.exe", target: { packageOrBinaryVersion: "codex-cli 0.167.0" } };
    let available = true, state = "available", builds = 0, closes = 0;
    const runtime = createDeferredInstalledAcpAgentRuntime([observation(kind, kind, "notInstalled")], {
      selectedRuntime: async () => {
        builds += 1;
        state = "available";
        const result = available ? "available" : "loginRequired";
        return { backendId: "acp-runtime", readiness: { snapshot: () => [observation(kind, kind, state === "unavailable" ? state : result)], async refresh() { return this.snapshot(); } },
          profile: () => result === "available" ? selected : undefined,
          sessions: { open: () => ({ held: true }) }, addRemoteRoute() {}, async removeRemoteRoute() {}, async close() { closes += 1; } };
      },
      installedUpdates: { observe: async selectedKind => { assert.equal(selectedKind, kind); return available ? selected : undefined; } },
    });
    const readiness = runtime.runtime.readiness;
    await readiness.ensureReady(kind);
    const held = runtime.runtime.sessions.open({ profile: selected });
    available = false;
    await assert.rejects(readiness.refreshKind(kind), /PROJECT_RUNTIME_NOT_AUTHENTICATED/);
    assert.equal(readiness.snapshot()[0].state, "loginRequired", "a confirmed sign-out is not hidden by transient-failure preservation");
    assert.equal(closes, 0); assert.deepEqual(held, { held: true });
    available = true; await readiness.refreshKind(kind);
    assert.equal(builds, 3);
    state = "unavailable";
    assert.equal(readiness.snapshot()[0].state, "unavailable");
    await readiness.refreshKind(kind);
    assert.equal(builds, 4, "a failed backend may be retried without changing its installed version");
    assert.equal(readiness.snapshot()[0].state, "available");
    assert.equal(closes, 0, "explicit recovery also retains held session factories");
    await runtime.runtime.close(); assert.equal(closes, 4);
  });

  await assertContractCase("P10RETRYAUTHREFRESH-01/FR-RUNTIME-008: a scoped retry reprobes only its selected runtime and retains active session factories", async () => {
    const launches = [], closes = []; let release;
    const kinds = ["claude-code-cli", "codex-cli", "muse-code-cli"];
    const installed = (kind, generation) => ({ backendId: "acp-runtime",
      readiness: { snapshot: () => [observation(kind, kind, "available")], async refresh() { throw new Error("UNRELATED_CATALOG_REFRESH"); } },
      profile: selected => selected === kind ? { runtimeKind: kind, generation } : undefined,
      sessions: { open: config => ({ generation: config.profile.generation }) },
      addRemoteRoute() {}, async removeRemoteRoute() {}, async close() { closes.push([kind, generation]); },
    });
    const deferred = createDeferredInstalledAcpAgentRuntime(kinds.map(kind => observation(kind, kind, "notInstalled")), {
      selectedRuntime: async kind => { launches.push(kind); const generation = launches.length;
        if (kind === "claude-code-cli" && generation > 2) await new Promise(resolve => { release = resolve; });
        return installed(kind, generation); },
    });
    const readiness = deferred.runtime.readiness;
    await readiness.ensureReady("claude-code-cli"); await readiness.ensureReady("codex-cli");
    const prior = deferred.runtime.sessions.open({ profile: deferred.runtime.profile("claude-code-cli") });
    const first = readiness.refreshKind("claude-code-cli"); const second = readiness.refreshKind("claude-code-cli");
    assert.equal(first, second, "concurrent retries share one exact-provider recheck");
    await new Promise(resolve => setImmediate(resolve)); release();
    await first;
    assert.deepEqual(launches, ["claude-code-cli", "codex-cli", "claude-code-cli"]);
    assert.deepEqual(closes, [], "rechecking does not close sessions using the earlier provider factory");
    assert.deepEqual(prior, { generation: 1 });
    assert.deepEqual(deferred.runtime.sessions.open({ profile: deferred.runtime.profile("claude-code-cli") }), { generation: 3 });
    assert.equal(readiness.snapshot().find(value => value.runtimeKind === "muse-code-cli").discoveryState, "notChecked");
    await deferred.runtime.close(); assert.equal(closes.length, 3);
    await assert.rejects(readiness.refreshKind("claude-code-cli"), /PROJECT_RUNTIME_CLOSED/);
    const unsupported = createDeferredInstalledAcpAgentRuntime([observation("claude-code-cli", "Claude", "available")]);
    let globalRefreshes = 0;
    await unsupported.attach({ readiness: { snapshot: () => [observation("claude-code-cli", "Claude", "available")],
      async refresh() { globalRefreshes += 1; return this.snapshot(); } }, async close() {} });
    await assert.rejects(unsupported.runtime.readiness.refreshKind("claude-code-cli"), /PROJECT_RUNTIME_SCOPED_REFRESH_UNAVAILABLE/);
    assert.equal(globalRefreshes, 0); await unsupported.runtime.close();
  });

  await assertContractCase("FR-RUNTIME-008: a timed-out CLI update cannot block a new refresh or publish a late route", async () => {
    for (const slowStep of ["discovery", "admission"]) {
      const kind = "codex-cli";
      const profile = version => ({ runtimeKind: kind, program: "fixture", target: { packageOrBinaryVersion: version } });
      const timers = [], builds = [], closed = [];
      const late = Promise.withResolvers(), started = Promise.withResolvers();
      let probes = 0;
      const deferred = createDeferredInstalledAcpAgentRuntime([observation(kind, kind, "notInstalled")], {
        scheduleTimeout: expire => { timers.push(expire); return () => {}; },
        installedUpdates: { async observe() {
          if (++probes !== 1) return profile("latest");
          if (slowStep === "discovery") { started.resolve(); await late.promise; }
          return profile("expired");
        } },
        async selectedRuntime(key, selected = profile("original")) {
          const version = selected.target.packageOrBinaryVersion;
          builds.push(version);
          if (version === "expired") { started.resolve(); await late.promise; }
          return { backendId: "acp-runtime", readiness: { snapshot: () => [observation(key, key, "available")] },
            profile: () => selected, sessions: { open: () => ({ version }) }, async close() { closed.push(version); } };
        },
      });
      const { runtime } = deferred;
      try {
        await runtime.readiness.ensureReady(kind);
        const held = runtime.sessions.open({ profile: runtime.profile(kind) });
        const timedOut = assert.rejects(runtime.readiness.refreshKind(kind), /PROJECT_RUNTIME_STARTUP_TIMEOUT/);
        await started.promise;
        timers.at(-1)();
        await timedOut;
        const retry = runtime.readiness.refreshKind(kind);
        await new Promise(setImmediate);
        assert.equal(probes, 2, "a retry starts fresh even before the expired probe settles");
        await retry;
        late.resolve();
        await new Promise(setImmediate);
        assert.equal(runtime.profile(kind).target.packageOrBinaryVersion, "latest");
        assert.equal(held.version, "original");
        assert.deepEqual(builds, slowStep === "discovery" ? ["original", "latest"] : ["original", "expired", "latest"]);
        assert.deepEqual(closed, slowStep === "discovery" ? [] : ["expired"], "only the late candidate is disposable");
      } finally {
        late.resolve();
        await runtime.close();
      }
    }
  });

  await assertContractCase("P10RETRYAUTHREFRESH-01/FR-RUNTIME-008: scoped retries bound a previously timed-out startup and never detach or respawn after expiry", async () => {
    for (const stop of ["deadline", "close"]) {
      const timers = []; let finishStartup; let launches = 0; let closes = 0;
      const kind = "claude-code-cli";
      const installed = { backendId: "acp-runtime", readiness: { snapshot: () => [observation(kind, "Claude", "available")],
        async refresh() { return this.snapshot(); } }, profile: selected => selected === kind ? { runtimeKind: kind } : undefined,
        addRemoteRoute() {}, async close() { closes += 1; } };
      const deferred = createDeferredInstalledAcpAgentRuntime([observation(kind, "Claude", "notInstalled")], {
        selectedRuntime: async () => { launches += 1; await new Promise(resolve => { finishStartup = resolve; }); return installed; },
        startupTimeoutMs: () => 321,
        scheduleTimeout: (expire, milliseconds) => { assert.equal(milliseconds, 321); timers.push(expire); return () => {}; },
      });
      const prior = assert.rejects(deferred.runtime.readiness.ensureReady(kind), /PROJECT_RUNTIME_STARTUP_TIMEOUT/);
      timers[0](); await prior;
      const rechecking = assert.rejects(deferred.runtime.readiness.refreshKind(kind),
        stop === "close" ? /PROJECT_RUNTIME_CLOSED/ : /PROJECT_RUNTIME_STARTUP_TIMEOUT/);
      await new Promise(resolve => setImmediate(resolve));
      if (stop === "close") await deferred.runtime.close(); else timers[1]();
      await rechecking;
      finishStartup(); await new Promise(resolve => setImmediate(resolve));
      assert.equal(launches, 1, "expired rechecks cannot start another provider factory when the old startup settles");
      if (stop === "deadline") {
        assert.ok(deferred.runtime.profile(kind), "late original startup remains in its existing custody");
        assert.equal(deferred.runtime.readiness.snapshot()[0].state, "available");
        await deferred.runtime.close();
      }
      assert.equal(closes, 1);
    }
  });

  await assertContractCase("P10RETIRELLAMA-01/FR-RUNTIME-002/008: saved native llama.cpp identities cannot launch or prewarm", async t => {
    const fixture = await managedLaunchFixture(t, { openRouter: true, configuredApiOnly: true });
    assert.equal(fixture.runtime.readiness.snapshot().some(x => x.runtimeKind === "llamacpp-local"), false);
    assert.equal(fixture.runtime.profile("llamacpp-local"), undefined);
    assert.equal(fixture.runtime.readiness.prewarm, undefined);
  });
  await assertContractCase("ADR-236/FR-RUNTIME-008: custom manager and consultant sessions use the selected endpoint without server provisioning", async t => {
    for (const keyed of [false, true]) {
      const modelId = `custom-${"b".repeat(48)}`;
      const upstreamId = keyed ? "Beam-1.0-501B-A23B" : "served-model.gguf";
      const fixture = await managedLaunchFixture(t, { customModel: { modelId, keyed, upstreamId }, configuredApiOnly: true });
      assert.equal(fixture.discoveryFetches, 0);
      for (const role of ["manager", "consultant"]) {
        const session = fixture.runtime.sessions.open({ ...remoteSessionConfig(),
          profile: fixture.runtime.profile("custom-api").withConfiguredModel(modelId),
          providerProfileId: "profile:custom", cwd: join(fixture.dataRoot, role),
          env: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "fixture-authority" },
          executionBackendId: "acp-runtime", role, sandbox: role === "manager" ? "read-only" : "workspace-write" });
        await session.prepare();
        const launch = fixture.launches.at(-1);
        assert.equal(launch.options.agent, "custom"); assert.equal(launch.options.environment.ORCHESTRA_CUSTOM_MODEL, modelId);
        assert.equal(launch.options.environment.ORCHESTRA_CUSTOM_CONTEXT_TOKENS, "196608");
        assert.equal(launch.options.environment.ORCHESTRA_CUSTOM_REASONING_FIELD, keyed ? "reasoning_content" : undefined,
          "Reflection compatibility follows the upstream model despite its hashed selection ID");
        assert.equal(launch.options.environment.ORCHESTRA_LLAMACPP_MODEL, undefined);
        assert.equal(launch.client.requests.find(({ method }) => method === "session.start").params.model, undefined);
        if (keyed) {
          assert.equal(fixture.providerLaunches.at(-1).provider, "custom");
          assert.equal(fixture.providerLaunches.at(-1).baseUrl, "http://127.0.0.1:8080/v1");
          assert.equal(fixture.providerLaunches.at(-1).upstreamModelId, upstreamId);
        } else assert.equal(fixture.providerLaunches.length, 0);
        await session.close();
        assert.equal(launch.closed, true);
      }
    }
  });
  await assertContractCase("NFR-SUP-001: persistent startup failures identify the stage without logging provider data", async (t) => {
    for (const [failure, reason, sinkFails] of [
      [new Error("nvapi-canary https://private.invalid", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }), "RUNTIME_CONNECT_TIMEOUT", false],
      [new SyntaxError("nvapi-canary response body"), "RUNTIME_RESPONSE_INVALID", false],
      [new Error("OPENROUTER_MODEL_DISCOVERY_HTTP_503"), "OPENROUTER_MODEL_DISCOVERY_HTTP_503", false],
      [new Error("nvapi-canary unclassified"), "PERSISTENT_BACKEND_START_FAILED", false],
      [new Error("nvapi-canary sink failure"), undefined, true],
    ]) {
      const records = [];
      const fixture = await managedLaunchFixture(t, { openRouter: true, configuredApiOnly: true,
        openRouterFetch: async () => { throw failure; },
        diagnostics: {
          // Captures bounded diagnostics or simulates an unavailable sink.
          async record(event) { if (sinkFails) throw new Error("sink unavailable"); records.push(event); return { diagnosticId: "diagnostic-test" }; },
        },
      });
      const session = fixture.runtime.sessions.open({ ...remoteSessionConfig(),
        profile: fixture.runtime.profile("openrouter-api").withConfiguredModel("maker/model:free"),
        providerProfileId: "profile:openrouter", cwd: join(fixture.dataRoot, "manager"),
        executionBackendId: "acp-runtime", role: "manager", sandbox: "read-only" });
      await assert.rejects(session.prepare(), /PERSISTENT_BACKEND_START_FAILED/u);
      assert.equal(fixture.providerLaunches.length, 0);
      if (!sinkFails) {
        const failed = records.find(event => event.code === "PERSISTENT_BACKEND_START_FAILED");
        assert.equal(failed.stage, "modelCatalog"); assert.equal(failed.reasonCode, reason);
        assert.equal(failed.attemptId, remoteSessionConfig().authority.attemptId);
        assert.equal(failed.outcome, "failed"); assert.equal(failed.durationMs, 0);
        assert.equal(JSON.stringify(records).includes("nvapi-canary"), false);
        assert.equal(JSON.stringify(records).includes("private.invalid"), false);
      } else assert.equal(records.length, 0);
      await session.close().catch(() => undefined);
    }
  });
  await assertContractCase("P10RUNTIMESTART-01/FR-RUNTIME-008/009: saved API agents start together without unrelated discovery", async (t) => {
    const fixture = await managedLaunchFixture(t, { openRouter: true, configuredApiOnly: true });
    assert.equal(fixture.discoveryFetches, 0, "API admission must not refresh any local model catalog");
    assert.equal(fixture.launches.length, 0, "API admission must not probe unrelated CLI hosts");
    let admissions = 0;
    const deferred = createDeferredInstalledAcpAgentRuntime([], {
      configuredApiRuntime: async () => { admissions += 1; return fixture.runtime; },
    });
    const first = deferred.runtime.readiness.ensureReady("openrouter-api");
    assert.equal(first, deferred.runtime.readiness.ensureReady("openrouter-api"));
    await Promise.all([first, deferred.runtime.readiness.ensureReady("nvidia-kimi-api")]);
    assert.equal(admissions, 1);
    assert.equal(deferred.runtime.readiness.starting("codex-cli"), true, "other discovery has not attached");
    assert.equal(deferred.runtime.readiness.starting("openrouter-api"), false);
    const sessions = ["manager", "consultant"].map(role => deferred.runtime.sessions.open({
      ...remoteSessionConfig(), profile: deferred.runtime.profile("openrouter-api").withConfiguredModel("maker/model:free"),
      providerProfileId: "profile:openrouter", cwd: join(fixture.dataRoot, role),
      env: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "fixture-authority" },
      executionBackendId: "acp-runtime", role, sandbox: role === "manager" ? "read-only" : "workspace-write",
    }));
    await Promise.all(sessions.map(session => session.prepare()));
    assert.equal(fixture.providerLaunches.length, 2, "one saved account can back both agents concurrently");
    assert.ok(fixture.launches.every(launch => launch.options.agent === "openrouter"));
    const apiProfile = deferred.runtime.profile("openrouter-api");
    const discovered = await managedLaunchFixture(t, { configuredProvider: true });
    await deferred.attach(discovered.runtime);
    assert.equal(deferred.runtime.profile("openrouter-api"), apiProfile, "finishing discovery retains active API routes");
    await Promise.all(sessions.map(session => session.prepare()));
    assert.equal(fixture.providerLaunches.length, 2, "discovery does not restart existing sessions");
    await Promise.all(sessions.map(session => session.close()));
    await deferred.runtime.close();
    assert.ok(fixture.launches.every(launch => launch.closed));
  });
  await assertContractCase("P10RUNTIMESTART-01/FR-RUNTIME-008: startup waits are bounded, recoverable and closed on shutdown", async () => {
    let expire;
    let cancelled = 0;
    const deferred = createDeferredInstalledAcpAgentRuntime([], {
      // Exposes timeout expiry and cancellation without sleeping.
      scheduleTimeout(callback, milliseconds) { assert.equal(milliseconds, 120000); expire = callback; return () => { cancelled += 1; }; },
    });
    const first = deferred.runtime.readiness.ensureReady("codex-cli");
    const timeout = assert.rejects(first, /PROJECT_RUNTIME_STARTUP_TIMEOUT/);
    expire(); await timeout;
    assert.equal(cancelled, 1);
    const second = deferred.runtime.readiness.ensureReady("codex-cli");
    const closed = assert.rejects(second, /PROJECT_RUNTIME_CLOSED/);
    deferred.stopStartup();
    await closed;
    await deferred.runtime.close();
    assert.equal(cancelled, 2);
    let attempts = 0;
    const failed = createDeferredInstalledAcpAgentRuntime([], {
      configuredApiRuntime: async () => { attempts += 1; throw new Error("ACP_RUNTIME_CONNECTION_FAILED"); },
    });
    await assert.rejects(failed.runtime.readiness.ensureReady("openrouter-api"), /ACP_RUNTIME_CONNECTION_FAILED/);
    await assert.rejects(failed.runtime.readiness.ensureReady("openrouter-api"), /ACP_RUNTIME_CONNECTION_FAILED/);
    assert.equal(attempts, 2, "a failed startup must not poison the next explicit retry");
    await failed.runtime.close();
    let finishLateStartup;
    let lateCloses = 0;
    const late = createDeferredInstalledAcpAgentRuntime([], {
      configuredApiRuntime: () => new Promise(resolve => { finishLateStartup = resolve; }),
    });
    const lateWaiter = assert.rejects(late.runtime.readiness.ensureReady("openrouter-api"), /PROJECT_RUNTIME_CLOSED/);
    await late.runtime.close();
    await lateWaiter;
    finishLateStartup({
      // Records disposal of a runtime that attached after shutdown.
      async close() { lateCloses += 1; },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(lateCloses, 1, "startup finishing after shutdown releases its runtime");
    await assert.rejects(late.runtime.readiness.ensureReady("openrouter-api"), /PROJECT_RUNTIME_CLOSED/);
  });
  await assertContractCase("UI-157/FR-RUNTIME-008: failed CLI discovery settles startup while retaining an available API route", async (t) => {
    const fixture = await managedLaunchFixture(t, { openRouter: true, configuredApiOnly: true });
    const deferred = createDeferredInstalledAcpAgentRuntime([{
      runtimeKind: "codex-cli", displayName: "Codex", state: "notInstalled", reason: "notInstalled",
      executionBackendId: "acp-runtime", connectionMode: "managedRuntime",
    }], { configuredApiRuntime: async () => fixture.runtime });
    await deferred.runtime.readiness.ensureReady("openrouter-api");
    const waiting = assert.rejects(deferred.runtime.readiness.ensureReady("codex-cli"), /PROJECT_RUNTIME_PROVIDER_UNAVAILABLE/u);
    const observed = [];
    deferred.runtime.readiness.subscribe(snapshot => observed.push(snapshot));
    deferred.failStartup();
    await waiting;
    assert.equal(deferred.runtime.readiness.starting("codex-cli"), false);
    assert.equal(deferred.runtime.readiness.snapshot().find(item => item.runtimeKind === "codex-cli").state, "unavailable");
    assert.equal(deferred.runtime.readiness.snapshot().find(item => item.runtimeKind === "openrouter-api").state, "available");
    assert.equal(observed.length, 1);
    await deferred.runtime.close();
  });
  await assertContractCase("P10PROCESSLIFETIME-01/FR-RUNTIME-009: discovery retains observations and releases every temporary host", async (t) => {
    const fixture = await managedLaunchFixture(t, { installedCopilot: true });
    assert.equal(fixture.launches.length, 3);
    assert.ok(fixture.launches.every(launch => launch.closed));
    const updated = await managedLaunchFixture(t, { installedCodex: false, installedClaude: false, installedCopilot: true, copilotVersion: "1.0.84" });
    const beforeProfile = fixture.runtime.profile("github-copilot-cli"), afterProfile = updated.runtime.profile("github-copilot-cli");
    assert.notEqual(beforeProfile.target.configurationDigest, afterProfile.target.configurationDigest,
      "native Copilot adapter versions retain their exact capability identity");
    assert.equal(beforeProfile.installedInvocationPolicyDigest, afterProfile.installedInvocationPolicyDigest,
      "the same reviewed invocation policy survives a native adapter version update");
    assert.notEqual(beforeProfile.installedInvocationPolicyDigest, fixture.runtime.profile("codex-cli").installedInvocationPolicyDigest,
      "the policy identity still distinguishes actual provider invocation policy");
    assert.equal(afterProfile.withConfiguredModel("chosen-model").installedInvocationPolicyDigest, afterProfile.installedInvocationPolicyDigest);
    await fixture.runtime.readiness.refresh();
    assert.equal(fixture.launches.length, 3, "readiness reuses launchability observations");
    await fixture.runtime.readiness.refreshModels("codex-cli");
    assert.equal(fixture.launches.length, 4, "explicit model discovery gets a fresh host");
    assert.ok(fixture.launches.every(launch => launch.closed));
    const failed = await managedLaunchFixture(t, { failModelDiscovery: true });
    await assert.rejects(failed.runtime.readiness.refreshModels("codex-cli"));
    assert.ok(failed.launches.every(launch => launch.closed), "failed discovery also releases its host");
  });
  await assertContractCase("FR-RUNTIME-002/005/009: OpenRouter discovers without inference and launches the exact model through OpenCode", async (t) => {
    const fixture = await managedLaunchFixture(t, { openRouter: true });
    assert.equal((await fixture.runtime.readiness.refreshModels("openrouter-api"))[0].id, "maker/model:free");
    assert.equal(fixture.providerLaunches.length, 0);
    for (const role of ["manager", "consultant"]) {
      const session = fixture.runtime.sessions.open({ ...remoteSessionConfig(),
        profile: fixture.runtime.profile("openrouter-api").withConfiguredModel("maker/model:free"),
        providerProfileId: "profile:openrouter", cwd: join(fixture.dataRoot, role),
        env: { OPENROUTER_API_KEY: "ambient-secret-must-not-forward", ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "fixture-authority" },
        executionBackendId: "acp-runtime", role, sandbox: role === "manager" ? "read-only" : "workspace-write" });
      await session.prepare();
      const launch = fixture.launches.at(-1);
      assert.equal(launch.options.agent, "openrouter");
      assert.equal(launch.options.environment.ORCHESTRA_OPENROUTER_MODEL, "maker/model:free");
      assert.equal(launch.options.environment.OPENROUTER_API_KEY, undefined);
      assert.equal(launch.client.requests.find(({ method }) => method === "session.start").params.model, undefined);
      assert.equal(fixture.providerLaunches.at(-1).provider, "openrouter");
      assert.equal(fixture.providerLaunches.at(-1).modelId, "maker/model:free");
      await session.close();
    }
    assert.equal(fixture.providerLaunches.length, 2);
  });
  await assertContractCase("P10MODELS-01/FR-RUNTIME-006: installed and deferred readiness route discovery to each exact provider host", async (t) => {
    const fixture = await managedLaunchFixture(t, { configuredProvider: true, installedCopilot: true });
    const deferred = createDeferredInstalledAcpAgentRuntime();
    await deferred.attach(fixture.runtime);
    for (const [kind, id] of [["codex-cli", "gpt-6-astra"], ["claude-code-cli", "claude-fable-5-1[1m]"], ["github-copilot-cli", "auto"]]) {
      assert.deepEqual(await deferred.runtime.readiness.refreshModels(kind), [{ id, label: id }]);
    }
    const discovery = fixture.launches.filter(({ client }) => client.requests.some(({ method }) => method === "models.list"));
    assert.deepEqual(discovery.map(({ options }) => options.agent).sort(), ["claude", "codex", "copilot"]);
  });
  await assertContractCase("FR-RUNTIME-008: a Task host on another runtime starts without repeating Ollama discovery", async (t) => {
    const fixture = await managedLaunchFixture(t, { openRouter: true, configuredApiOnly: true });
    const before = fixture.liveDiscoveryFetches;
    {
      const session = fixture.runtime.sessions.open({ ...remoteSessionConfig(),
        profile: fixture.runtime.profile("openrouter-api").withConfiguredModel("maker/model:free"),
        providerProfileId: "profile:openrouter", cwd: join(fixture.dataRoot, "consultant"), executionBackendId: "acp-runtime",
        env: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "authority" } });
      await session.prepare();
      await session.close();
    }
    assert.equal(fixture.liveDiscoveryFetches, before, "Task host readiness reuses the startup local-model catalog");
  });
  await assertContractCase("FR-RUNTIME-008/009: explicit Task retries retain provider history with fresh execution authority", async (t) => {
    const fixture = await managedLaunchFixture(t, { openRouter: true, configuredApiOnly: true });
    const config = { ...remoteSessionConfig(),
      profile: fixture.runtime.profile("openrouter-api").withConfiguredModel("maker/model:free"),
      providerProfileId: "profile:openrouter", cwd: join(fixture.dataRoot, "consultant"),
      executionBackendId: "acp-runtime" };
    const original = { attemptId: config.authority.attemptId, workReceiptId: config.authority.workReceiptId };
    const observed = [];
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const session = fixture.runtime.sessions.open({ ...config,
        authority: { ...config.authority, ...(attempt === 1 ? {} : { attemptId: `attempt-${attempt}`, workReceiptId: `receipt-${attempt}` }) },
        env: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: `current-authority-${attempt}` },
        ...(attempt === 1 ? {} : { providerConversation: original }) });
      await session.prepare();
      const launch = fixture.launches.at(-1);
      observed.push({ stateDir: launch.options.stateDir,
        data: launch.options.environment.XDG_DATA_HOME,
        start: launch.client.requests.find(({ method }) => method === "session.start").params });
      assert.equal(fixture.providerLaunches.at(-1).authority.attemptId, attempt === 1 ? original.attemptId : `attempt-${attempt}`);
      assert.equal(launch.options.environment.ORCHESTRA_AGENT_BRIDGE_TOKEN, `current-authority-${attempt}`);
      await session.close();
    }
    for (const resumed of observed.slice(1)) {
      assert.equal(resumed.start.sessionMode, "persistent");
      assert.equal(resumed.stateDir, observed[0].stateDir);
      assert.equal(resumed.data, observed[0].data);
      assert.equal(resumed.start.sessionKey, observed[0].start.sessionKey);
      assert.equal(resumed.start.requireExisting, true);
    }
    // Repeating the same readiness authority after a restart must create a
    // fresh native probe instead of resuming the Task's provider history.
    for (let restart = 0; restart < 2; restart += 1) {
      const probe = fixture.runtime.sessions.open({ ...config, readinessProbe: true,
        includeAttemptBridgeAuthority: false, sandbox: "read-only", env: {},
        authority: { ...config.authority, taskId: `readiness:${config.authority.logicalAgentId}`, attemptId: "readiness:attempt", workReceiptId: "readiness:receipt" } });
      await probe.prepare();
      const start = fixture.launches.at(-1).client.requests.find(({ method }) => method === "session.start").params;
      assert.equal(start.sessionMode, "oneshot");
      assert.equal(start.requireExisting, undefined);
      assert.equal(fixture.launches.at(-1).client.requests.some(({ method }) => method === "turn.start"), false);
      await probe.close();
    }
    const wrong = fixture.runtime.sessions.open({ ...config, readinessProbe: true });
    await assert.rejects(wrong.prepare(), /PERSISTENT_READINESS_BINDING_INVALID/,
      "a Task cannot accidentally open a disposable readiness session");
    await wrong.close();
  });
  await assertContractCase("FR-GIT-002/FR-RUNTIME-004: real Git evidence distinguishes commits, staged, unstaged and untracked changes", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-task-git-evidence-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const worktree = join(root, "task");
    await mkdir(worktree);

    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=", "-c", "commit.gpgSign=false",
      "-c", "core.autocrlf=false", ...args], { cwd: worktree, encoding: "utf8", windowsHide: true,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" } }).trim();
    git("init", "--initial-branch=orchestra/attempt/task-test");
    git("config", "user.name", "Evidence Test");
    git("config", "user.email", "evidence@orchestra.invalid");
    git("config", "core.autocrlf", "false");
    await writeFile(join(worktree, "source.txt"), "base\n");
    git("add", "--", "source.txt");
    git("commit", "-m", "base");
    const base = git("rev-parse", "HEAD");
    const manifest = { schemaVersion: "orchestra.agent-task-manifest.v1", manifestId: "manifest:git",
      manifestDigest: "sha256:manifest", objective: "Observe exact source.", acceptanceCriteria: ["Return evidence."],
      contextReceiptId: "context:git", workspace: { repository: "repository:git", executionRoot: root,
        worktreePath: worktree, attemptId: "attempt:git", fence: 1, branch: "orchestra/attempt/task-test",
        baseSha: base, initialHead: base, readPaths: [worktree], writePaths: [worktree] },
      allowedActions: ["workspaceRead", "workspaceWrite"], requiredChecks: [],
      budgets: { wallClockMs: 30_000, maxOutputBytes: 1024 * 1024, maxArtifactBytes: 1024 * 1024 },
      expectedEvidence: { workspaceChange: false, artifactKinds: [] } };
    const collector = new ConversationalTurnEvidenceCollector();

    const capture = (selected = manifest) => collector.collect({ sessionId: "session:1", inputId: "input:1",
      binding: { tenantId: "tenant:1", projectId: "project:1", taskId: "task:1", attemptId: "attempt:git", workReceiptId: "receipt:1" },
      receipt: { contextReceiptId: "context:git", correlationId: "correlation:1", causationId: "cause:1" },
      manifest: selected, runtimeArtifacts: [] });
    const clean = await capture();
    assert.equal(clean.workspace.headSha, base);
    assert.equal(clean.workspace.branch, manifest.workspace.branch);
    assert.equal(clean.commitSha, base, "ADR-188: unchanged work still records the observed commit");
    assert.equal(clean.patch, null);
    assert.equal(clean.workspace.statusPorcelainV2Digest, "sha256:" + createHash("sha256").update("").digest("hex"));
    await writeFile(join(worktree, "source.txt"), "committed\n");
    git("add", "--", "source.txt");
    git("commit", "-m", "source change");
    const head = git("rev-parse", "HEAD");
    const committed = await capture();
    assert.equal(committed.commitSha, head);
    assert.equal(committed.workspace.headSha, head);
    assert.equal(committed.patch, null, "committed base..HEAD diff is not a residual patch");
    git("switch", "-c", "feature/café");
    await assert.rejects(capture(), /TASK_GIT_EVIDENCE_WORKSPACE_MISMATCH/u);
    const selected = { ...manifest, workspace: { ...manifest.workspace, branchSelection: "agent" } };
    const selectedEvidence = await capture(selected);
    assert.equal(selectedEvidence.workspace.branch, "feature/café");
    assert.equal(selectedEvidence.workspace.baseSha, base);
    assert.equal(selectedEvidence.workspace.initialHead, base);
    assert.equal(selectedEvidence.commitSha, head);
    git("switch", "--detach", head);
    await assert.rejects(capture(selected), /TASK_GIT_EVIDENCE_CAPTURE_FAILED/u);
    git("switch", manifest.workspace.branch);
    await writeFile(join(worktree, "source.txt"), "staged\n");
    git("add", "--", "source.txt");
    const staged = await capture();
    assert.ok(staged.patch?.sizeBytes > 0);
    await writeFile(join(worktree, "source.txt"), "unstaged\n");
    const indexBefore = await readFile(join(worktree, ".git", "index"));
    const unstaged = await capture();
    assert.notEqual(unstaged.patch.digest, staged.patch.digest);
    assert.notEqual(unstaged.workspace.statusPorcelainV2Digest, staged.workspace.statusPorcelainV2Digest);
    assert.equal(unstaged.commitSha, head);
    assert.deepEqual(await readFile(join(worktree, ".git", "index")), indexBefore, "read-only capture never refreshes the index");
    await writeFile(join(worktree, "untracked.txt"), "untracked\n");
    const untracked = await capture();
    assert.notEqual(untracked.patch.digest, unstaged.patch.digest);
    assert.equal(untracked.commitSha, head);
    await assert.rejects(capture({ ...manifest, workspace: { ...manifest.workspace, branch: "different-branch" } }),
      /TASK_GIT_EVIDENCE_WORKSPACE_MISMATCH/u);
    await assert.rejects(capture({ ...manifest, workspace: { ...manifest.workspace, initialHead: "snapshot:fake" } }),
      /TASK_GIT_EVIDENCE_WORKSPACE_MISMATCH/u);
    const configuration = await readFile(join(worktree, ".git", "config"));
    const marker = join(root, "unsafe-ran");
    const script = join(root, "unsafe.cjs");
    await writeFile(script, "require('node:fs').writeFileSync(process.argv[2], 'unsafe');");
    const dangerous = JSON.stringify(process.execPath.replaceAll("\\", "/")) + " " +
      JSON.stringify(script.replaceAll("\\", "/")) + " " + JSON.stringify(marker.replaceAll("\\", "/"));
    for (const key of ["core.fsmonitor", "filter.hostile.clean", "diff.hostile.textconv", "include.path"]) {
      git("config", key, key === "include.path" ? script : dangerous);
      await assert.rejects(capture(), /TASK_GIT_EVIDENCE_UNSAFE_CONFIG/u);
      await assert.rejects(stat(marker), { code: "ENOENT" });
      await writeFile(join(worktree, ".git", "config"), configuration);
    }
    const conversation = { ...manifest, workspace: { ...manifest.workspace,
      repository: "orchestra-managed-runtime", initialHead: "binding:initial" } };
    const observed = await capture(conversation);
    assert.equal(observed.workspace.headSha, "binding:initial");
    assert.equal(observed.commitSha, null);
    assert.equal(observed.patch, null, "conversations submit no implicit filesystem evidence");
    const oversized = await open(join(worktree, "database.bin"), "wx");
    try { await oversized.truncate(64 * 1024 * 1024 + 1); } finally { await oversized.close(); }
    assert.deepEqual(await capture(conversation), observed, "completion does not scan incidental database files");
    await assert.rejects(capture({ ...conversation, workspace: { ...conversation.workspace,
      repository: "orchestra-remote-sharing-qualification" } }), /CONVERSATIONAL_WORKSPACE_EVIDENCE_BOUND_EXCEEDED/u,
      "explicit qualification snapshots retain their actual transfer bound");
    const headManifest = { ...manifest, expectedEvidence: { ...manifest.expectedEvidence, gitScope: "committedHead" } };
    const testFiles = join(worktree, "tests");
    await mkdir(testFiles);
    for (let index = 0; index < 1_475; index += 1) await writeFile(join(testFiles, `uncited-${index}.txt`), "generated fixture\n");
    const headOnly = await capture(headManifest);
    validateAgentTaskResultEvidence(headManifest, headOnly);
    assert.equal(headOnly.commitSha, head);
    assert.equal(headOnly.workspace.observation, "committedHead");
    assert.equal(headOnly.workspace.statusPorcelainV2Digest, "not-observed", "no clean-status claim without reading the worktree");
    assert.equal(headOnly.patch, null, "a conversational turn submits no implicit residual patch");
    await assert.rejects(capture(), /TASK_GIT_EVIDENCE_BOUND_EXCEEDED/u, "explicit full capture retains its bound");
    await assert.rejects(capture({ ...headManifest, workspace: { ...headManifest.workspace, branch: "different-branch" } }),
      /TASK_GIT_EVIDENCE_WORKSPACE_MISMATCH/u);
    git("switch", "--detach", head);
    await assert.rejects(capture(headManifest), /TASK_GIT_EVIDENCE_CAPTURE_FAILED/u);
    git("switch", manifest.workspace.branch);
    await rm(join(worktree, "database.bin"));
    await writeFile(join(worktree, ".git", "commondir"), "../foreign");
    await assert.rejects(capture(), /TASK_GIT_EVIDENCE_WORKSPACE_MISMATCH/u);
  });

  // Builds the packaged ACP runtime with injected process and provider boundaries.
  async function managedLaunchFixture(t, { installedCodex = true, installedClaude = true, invalidExecutable, configuredProvider = false, installedCopilot = false, copilotVersion = "1.0.83", installedMuse = false, openRouter = false, customModel, failModelDiscovery = false, configuredApiOnly = false, runtimeKinds, diagnostics, openRouterFetch, limits, providerRequestLimitScope, adoptedInstructions } = {}) {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-managed-claude-launch-"));
    t.after(() => rm(dataRoot, { recursive: true, force: true }));
    const runtimeRoot = join(dataRoot, "runtime");
    const claudeExecutable = join(dataRoot, "admitted-claude.exe");
    const codexExecutable = join(dataRoot, "admitted-codex.exe");
    const copilotExecutable = join(dataRoot, "admitted-copilot.exe");
    const museExecutable = join(dataRoot, "admitted-muse.exe");
    for (const path of [
      join(runtimeRoot, "orchestra-runtime-host", "index.js"),
      ...["codex-acp", "claude-agent-acp"].map((adapter) =>
        join(runtimeRoot, "node_modules", "@agentclientprotocol", adapter, "dist", "index.js")),
      ...["windows-x64-baseline", "windows-arm64", "linux-x64-baseline", "linux-arm64", "darwin-x64-baseline", "darwin-arm64"].map((platform) => join(runtimeRoot, "node_modules", `@opencode/cli-${platform}`, "bin", platform.startsWith("windows") ? "opencode.exe" : "opencode")),
      claudeExecutable,
      codexExecutable,
      copilotExecutable,
      museExecutable,
      join(runtimeRoot, "node_modules", "@brokkai", "muse-acp", "bin", "muse-acp.cjs"),
    ]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "fixture only: injected client, no process launch");
    }
    const launches = [];
    const providerLaunches = [];
    const exactExecutable = invalidExecutable === "missing-absolute"
      ? join(dataRoot, "missing-claude.exe")
      : invalidExecutable ?? (installedClaude ? claudeExecutable : undefined);
    // This fixture exercises admitted CLI hosts, not the developer's running
    // Ollama/llama.cpp servers or the public cloud model catalog.
    const previousFetch = globalThis.fetch;
    let discoveryFetches = 0;
    globalThis.fetch = async () => { discoveryFetches += 1; throw new Error("fixture local model discovery unavailable"); };
    let runtime;
    try { runtime = await createManagedInstalledAcpAgentRuntime({
      configuredApiOnly,
      prepareMuseSandbox: async () => "available",
      ...(runtimeKinds === undefined ? {} : { runtimeKinds }),
      dataRoot,
      runtimeRoot,
      nodeExecutable: process.execPath,
      now: () => 1000,
      ...(limits === undefined ? {} : { limits }),
      ...(providerRequestLimitScope === undefined ? {} : { providerRequestLimitScope }),
      ...(diagnostics === undefined ? {} : { diagnostics }),
      parentEnvironment: { CLAUDE_CODE_EXECUTABLE: join(dataRoot, "ambient-not-admitted.exe"),
        ORCHESTRA_CODEX_EXECUTABLE: join(dataRoot, "ambient-not-admitted-codex.exe"),
        ORCHESTRA_MUSE_CONFIG_HOME: join(dataRoot,"user-config"),
        ORCHESTRA_MUSE_CODE_SHA256: `sha256:${(await import("node:crypto")).createHash("sha256").update("fixture only: injected client, no process launch").digest("hex")}` },
      openRouterModels: new OpenRouterModelCatalog(openRouterFetch ?? new FakeOpenRouterFetch().fetch),
      ...(customModel === undefined ? {} : { customModelBinding: async (id, modelId) => {
        assert.equal(id, "profile:custom"); assert.equal(modelId, customModel.modelId);
        return { baseUrl: "http://127.0.0.1:8080/v1", model: { id: modelId, upstreamId: customModel.upstreamId ?? "served-model.gguf", label: "Served model", contextWindowTokens: 196608 },
          ...(customModel.keyed ? { credential: { providerProfileId: id, credentialRef: "credential:custom", vaultVersion: 1, profileRevision: 1 } } : {}) };
      } }),
      ...(openRouter || customModel?.keyed ? {
        providerAdapterExecutable: process.execPath,
        providerAdapterLauncher: {
          // Records provider routing and returns a disposable loopback adapter.
          async launch(input) { providerLaunches.push(input); return { baseUrl: "http://127.0.0.1:5544/v1", routeToken: "provider-adapter-00000000-0000-4000-8000-000000000001", processId: 22,
            // Represents graceful adapter shutdown.
            async close() {},
          }; },
        },
        providerCredentialBinding: async (id, kind) => { assert.equal(id, "profile:openrouter"); assert.equal(kind, "openrouter-api"); return { providerProfileId: id, credentialRef: "credential:1", vaultVersion: 1, profileRevision: 1 }; },
      } : configuredProvider ? {
        providerAdapterExecutable: process.execPath,
        providerAdapterLauncher: {
          // Fails if passive readiness launches a provider adapter.
          launch() { throw new Error("readiness must not launch an API adapter"); },
        },
        providerCredentialBinding: async () => { throw new Error("readiness must not resolve a credential"); },
      } : {}),
      ...(exactExecutable === undefined ? {} : { claudeCodeExecutable: exactExecutable }),
      ...(installedCodex ? { codexExecutable, installedVersions: { "codex-cli": "codex-cli 0.167.0" } } : {}),
      ...(installedCopilot ? { githubCopilotCli: { executable: copilotExecutable, version: copilotVersion } } : {}),
      ...(installedMuse ? { externalAcpClis: [{ agent: "muse", executable: museExecutable, version: "1.4.6-R6000.1", arguments: [] }] } : {}),

      // Creates an in-memory ACP host while retaining launch and close observations.
      createClient(options) {
        const launch = { options, closed: false };
        const client = new FakeAcpRuntimeHostClient(async ({ method, params }) => {
          assert.equal(launch.closed, false, "a released discovery client must never be reused");
          // ADR-400: a host reports the digest of the standing block it adopted: exactly the file's, another, or none.
          const instructionsFile = options.environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE;
          if (method === "health" && adoptedInstructions !== undefined && instructionsFile !== undefined) {
            return { ready: true, systemInstructions: adoptedInstructions === "exact"
              ? createHash("sha256").update(await readFile(instructionsFile, "utf8"), "utf8").digest("hex") : "0".repeat(64) };
          }
          if (method === "health") return { ready: true };
          if (method === "models.list") {
            if (failModelDiscovery) throw new Error("fixture model discovery failure");
            if (options.agent === "muse") return { models: [{ id: "muse-fixture-choice", label: "Muse fixture choice" }] };
            const id = { codex: "gpt-6-astra", claude: "claude-fable-5-1[1m]", copilot: "auto" }[options.agent];
            return { models: [{ id, label: id }] };
          }
          if (method === "capabilities") return {
            agent: options.agent,
            adapterVersion: options.agent === "copilot" ? options.environment.GITHUB_COPILOT_CLI_VERSION : "test",
            transport: "acp-jsonrpc-stdio",
            protocolVersion: "orchestra.acp-runtime-host.v1",
          };
          if (method === "session.start") return { sessionKey: params.sessionKey, backend: "acpx" };
          if (method === "turn.start") {
            // This regression stops at the provider boundary; a deliberate terminal
            // rejection must not trigger another host or a provider fallback.
            client.emit({
              kind: "turn.failure", sessionKey: params.sessionKey, requestId: params.requestId,
              code: "AUTHENTICATION_REQUIRED", retryable: false,
            });
            return { requestId: params.requestId, status: "accepted" };
          }
          if (method === "session.close") return {};
          throw new Error(`unexpected method ${method}`);
        });
        const close = client.close.bind(client);
        client.close = async () => { launch.closed = true; await close(); };
        launch.client = client;
        launches.push(launch);
        return client;
      },
    });
    } finally { globalThis.fetch = previousFetch; }
    t.after(() => runtime.close());
    return { runtime, dataRoot, claudeExecutable, codexExecutable, museExecutable, launches, providerLaunches, discoveryFetches,
      /** Live count of local-model discovery requests, including those after startup. */
      get liveDiscoveryFetches() { return discoveryFetches; } };
  }

  // Builds the minimal readiness port used by composition tests.
  function readinessPort(refresh) {
    return { snapshot: () => [], refresh };
  }

  // Builds a normalized installed-runtime readiness observation.
  function observation(runtimeKind, displayName, state) {
    return {
      runtimeKind,
      displayName,
      state,
      reason: state === "available" ? "authenticated" : "backendUnavailable",
      executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime",
    };
  }

  // Builds a consultant session addressed to an enrolled remote backend.
  function remoteSessionConfig() {
    return {
      profile: {
        runtimeKind: "codex-cli",
        program: "codex",
        target: {
          runtimeKind: "codex-cli",
          packageOrBinaryVersion: "test",
          configurationDigest: "test",
          configuredModel: "user-configured",
        },
      },
      cwd: "C:\\origin-workspace",
      env: {},
      role: "consultant",
      sandbox: "workspace-write",
      executionBackendId: "remote:node-1:codex",
      authority: {
        tenantId: "local",
        projectId: "project-1",
        logicalAgentId: "agent-c1",
        taskId: "task-1",
        attemptId: "attempt-1",
        workReceiptId: "receipt-1",
        correlationId: "correlation-1",
      },
    };
  }

  // Describes the exact Codex capability admitted for remote execution.
  function remoteCodexCapability() {
    return {
      capabilityId: "remote-codex",
      backendId: "acp-runtime",
      runtime: { family: "externalHarness", runtimeId: "codex", version: "test" },
      modelId: null,
      observedAt: "2026-08-27T00:00:00.000Z",
      contextWindowTokens: null,
      tools: [],
      permissions: ["workspaceRead", "workspaceWrite"],
      approvalModes: ["never"],
      workspace: { access: "readWrite", isolatedWorktree: true },
      supports: {
        send: true,
        cancel: true,
        resume: true,
        toolEvents: true,
        approvals: false,
        usage: true,
        artifacts: true,
      },
      readiness: "ready",
      quality: "certified",
    };
  }

  // Builds a backend whose tool and checkpoint boundaries are externally controlled.
  function controlledShutdownBackend() {
    const toolStarted = deferred();
    const toolCompletion = deferred();
    const checkpointRequested = deferred();
    const backend = new FakeAgentBackend({
      backendId: "acp-runtime",
      capabilities: [{
        ...remoteCodexCapability(),
        contextWindowTokens: 32_768,
      }],
    });
    backend.events = async function* (sessionId) {
      const request = backend.startCalls[0];
      const base = {
        schemaVersion: "orchestra.agent-backend.v1",
        backendId: "acp-runtime",
        sessionId,
        observedAt: "2026-08-29T00:00:00.000Z",
        binding: request.binding,
        receipt: request.receipt,
      };
      yield {
        ...base,
        eventId: "installed-shutdown-1",
        sequence: 1,
        type: "SessionStarted",
        capabilityId: "remote-codex",
      };
      toolStarted.resolve();
      yield {
        ...base,
        eventId: "installed-shutdown-2",
        sequence: 2,
        type: "ToolStarted",
        inputId: "request:installed-shutdown-turn",
        toolCallId: "remote-work-1",
        toolName: "remote-operation",
        toolCategory: "execute",
      };
      await toolCompletion.promise;
      yield {
        ...base,
        eventId: "installed-shutdown-3",
        sequence: 3,
        type: "ToolCompleted",
        inputId: "request:installed-shutdown-turn",
        toolCallId: "remote-work-1",
        outcome: "succeeded",
        artifactRefs: [],
      };
      await checkpointRequested.promise;
      yield {
        ...base,
        eventId: "installed-shutdown-4",
        sequence: 4,
        type: "ToolStarted",
        inputId: "working-set:installed-shutdown-turn:1",
        toolCallId: "checkpoint-1",
        toolName: "mcp__orchestra__checkpoint_working_set",
        toolCategory: "other",
      };
      yield {
        ...base,
        eventId: "installed-shutdown-5",
        sequence: 5,
        type: "ToolCompleted",
        inputId: "working-set:installed-shutdown-turn:1",
        toolCallId: "checkpoint-1",
        outcome: "succeeded",
        artifactRefs: [],
      };
    };
    backend.send = async (sessionId, input) => {
      backend.sendCalls.push({ sessionId, input: structuredClone(input) });
      checkpointRequested.resolve();
    };
    backend.close = async (sessionId) => {
      backend.closeCalls.push(sessionId);
    };
    backend.toolStarted = toolStarted.promise;
    backend.checkpointRequested = checkpointRequested.promise;
    backend.completeTool = () => toolCompletion.resolve();
    backend.acknowledgeCheckpoint = () => checkpointRequested.resolve();
    return backend;
  }

  // Creates an externally resolvable promise for deterministic lifecycle ordering.
  function deferred() {
    let resolve;
    const promise = new Promise((accept) => { resolve = accept; });
    return { promise, resolve };
  }
  {
    await assertContractCase("ADR-416/P10RT-10/FR-RUNTIME-002/003: the installed Claude and Codex survive discovery and both session roles", async (t) => {
      const fixture = await managedLaunchFixture(t);
      const runtime = fixture.runtime;
      const profile = runtime.profile("claude-code-cli");
      assert.equal(profile.program, fixture.claudeExecutable);
      assert.equal(runtime.profile("codex-cli").program, fixture.codexExecutable);
      assert.equal(runtime.profile("codex-cli").target.packageOrBinaryVersion, "codex-cli 0.167.0", "native CLI version survives ACP capability discovery");
      for (const role of ["manager", "consultant"]) {
        const session = runtime.sessions.open({
          ...remoteSessionConfig(),
          profile: {
            ...profile,
            target: { ...profile.target, configuredModel: "claude-opus-4-8" },
          },
          cwd: join(fixture.dataRoot, role),
          env: {
            CLAUDE_CODE_EXECUTABLE: join(fixture.dataRoot, "ambient-not-admitted.exe"),
            ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
            ORCHESTRA_AGENT_BRIDGE_TOKEN: "fake-attempt-authority",
          },
          executionBackendId: "acp-runtime",
          role,
          sandbox: role === "manager" ? "read-only" : "workspace-write",
          reasoningEffort: "high",
          speed: "standard",
        });
        await session.prepare();
        const launch = fixture.launches.at(-1);
        assert.equal(launch.options.agent, "claude");
        assert.equal(launch.options.workspaceAccess, role === "manager" ? "readOnly" : "readWrite");
        assert.equal(launch.options.environment.CLAUDE_CODE_EXECUTABLE, fixture.claudeExecutable);
        assert.equal(launch.options.environment.ORCHESTRA_CODEX_EXECUTABLE, undefined);
        assert.equal(launch.options.environment.ORCHESTRA_ACP_MODEL, "claude-opus-4-8");
        assert.equal(launch.options.environment.ORCHESTRA_ACP_REASONING_EFFORT, "high");
        assert.equal(launch.options.environment.ORCHESTRA_ACP_SPEED, "standard");
        const start = launch.client.requests.find(({ method }) => method === "session.start");
        assert.equal(start.params.model, "claude-opus-4-8");
        assert.equal(start.params.reasoningEffort, "high");
        assert.equal(start.params.speed, "standard");
        await session.close();
      }
      const codex = runtime.sessions.open({
        ...remoteSessionConfig(),
        profile: runtime.profile("codex-cli"),
        cwd: join(fixture.dataRoot, "codex"),
        executionBackendId: "acp-runtime",
        role: "manager",
      });
      await codex.prepare();
      assert.equal(fixture.launches.at(-1).options.environment.ORCHESTRA_CODEX_EXECUTABLE, fixture.codexExecutable);
      assert.equal(fixture.launches.at(-1).options.environment.ORCHESTRA_CODEX_EXECUTABLE_VERSION, "codex-cli 0.167.0");
      await codex.close();
      for (const { options, client } of fixture.launches) {
        assert.equal(options.environment.CLAUDE_CODE_EXECUTABLE,
          options.agent === "claude" ? fixture.claudeExecutable : undefined, "an ambient Claude route never passes");
        assert.equal(options.environment.ORCHESTRA_CODEX_EXECUTABLE,
          options.agent === "codex" ? fixture.codexExecutable : undefined, "an ambient Codex route never passes");
        assert.equal(client.requests.some(({ method }) => method === "turn.start"), false,
          "preparation must not submit a model prompt");
      }
    });
  }

  await assertContractCase("ADR-400/FR-RUNTIME-008: a session hands its standing block to the host and leaves it out of prompts only when the host holds exactly that block", async (t) => {
    const standing = "STANDING | Work the assigned Task.\nReport to @agent.";
    const own = "ASSIGNED TASK | Work Item one.";
    for (const [adoptedInstructions, held] of [["exact", true], ["other", false], [undefined, false]]) {
      const fixture = await managedLaunchFixture(t, { adoptedInstructions });
      for (const [label, prompt, expected] of [
        ["opening block", `${standing}\n${own}`, held ? own : `${standing}\n${own}`],
        ["block after a notice", `NOTICE | Earlier calls.\n\n${standing}\n${own}`, held ? `NOTICE | Earlier calls.\n\n${own}` : `NOTICE | Earlier calls.\n\n${standing}\n${own}`],
        ["no block", own, own],
      ]) {
        const session = fixture.runtime.sessions.open({ ...remoteSessionConfig(), profile: fixture.runtime.profile("codex-cli"),
          cwd: join(fixture.dataRoot, `system-channel-${label.replaceAll(" ", "-")}`), executionBackendId: "acp-runtime",
          env: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "fake-attempt-authority" },
          systemInstructions: standing });
        try {
          await session.runTurn({ prompt, clientTurnId: "turn-1", timeoutMs: 5_000 }).catch(() => undefined);
          const launch = fixture.launches.at(-1);
          const file = launch.options.environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE;
          assert.equal(await readFile(file, "utf8"), `${standing}\n\nThese standing instructions belong to the agent Orchestra started. A helper agent that agent starts reports back to it and never calls Orchestra's tools that report, delegate or change work.`,
            "the system channel also says whose instructions they are");
          const sent = launch.client.requests.find(({ method }) => method === "turn.start").params.text;
          assert.ok(sent.includes(expected), `${adoptedInstructions} ${label}`);
          assert.equal(sent.includes(standing), !held && prompt.includes(standing), `${adoptedInstructions} ${label}: the block goes once, in one place`);
        } finally { await session.close().catch(() => undefined); }
      }
    }
    const fixture = await managedLaunchFixture(t, { adoptedInstructions: "exact" });
    const plain = fixture.runtime.sessions.open({ ...remoteSessionConfig(), profile: fixture.runtime.profile("codex-cli"),
      cwd: join(fixture.dataRoot, "no-standing"), executionBackendId: "acp-runtime",
      env: { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "fake-attempt-authority" } });
    try {
      await plain.prepare();
      assert.equal(fixture.launches.at(-1).options.environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE, undefined, "a session without standing instructions writes none");
    } finally { await plain.close().catch(() => undefined); }
  });

  await assertContractCase("P10RT-10/FR-RUNTIME-008: invalid native Claude discovery fails closed without excluding Codex", async (t) => {
    for (const invalidExecutable of ["relative-claude.exe", "missing-absolute"]) {
      const fixture = await managedLaunchFixture(t, { invalidExecutable });
      assert.equal(fixture.runtime.profile("claude-code-cli"), undefined);
      assert.ok(fixture.runtime.profile("codex-cli"));
      assert.deepEqual(fixture.launches.map(({ options }) => options.agent), ["codex"]);
    }
  });

  await assertContractCase("ADR-416/P10RT-10/FR-RUNTIME-008: a removed installed Claude or Codex cannot fall back on session preparation", async (t) => {
    for (const [kind, executable] of [["claude-code-cli", "claudeExecutable"], ["codex-cli", "codexExecutable"]]) {
      const fixture = await managedLaunchFixture(t);
      const profile = fixture.runtime.profile(kind);
      await rm(fixture[executable]);
      const session = fixture.runtime.sessions.open({
        ...remoteSessionConfig(),
        profile,
        cwd: join(fixture.dataRoot, "missing-native-session"),
        executionBackendId: "acp-runtime",
        role: "manager",
      });
      const before = fixture.launches.length;
      await assert.rejects(session.prepare(), /PERSISTENT_BACKEND_START_FAILED/u, kind);
      assert.equal(fixture.launches.length, before, `${kind}: nothing launches`);
      await session.close().catch(() => undefined);
    }
  });

  await assertContractCase("ADR-416/P10RT-10/FR-RUNTIME-008: a Claude or Codex profile must name an absolute installed executable", async (t) => {
    const fixture = await managedLaunchFixture(t);
    for (const [kind, program, refusal] of [
      ["claude-code-cli", "unadmitted-relative.exe", "claudeCodeExecutable requires an absolute Claude route"],
      ["claude-code-cli", "claude", "claudeCodeExecutable requires an absolute Claude route"],
      ["codex-cli", "unadmitted-relative.exe", "codexExecutable requires an absolute Codex route"],
      ["codex-cli", "codex", "codexExecutable requires an absolute Codex route"],
    ]) {
      const session = fixture.runtime.sessions.open({
        ...remoteSessionConfig(),
        profile: { ...fixture.runtime.profile(kind), program },
        cwd: join(fixture.dataRoot, "invalid-profile"),
        executionBackendId: "acp-runtime",
        role: "manager",
      });
      const before = fixture.launches.length;
      await assert.rejects(session.prepare(), (error) => {
        assert.equal(error.cause.message, refusal, `${kind} ${program}`);
        return true;
      });
      assert.equal(fixture.launches.length, before, `${kind} ${program}: nothing launches`);
      await session.close().catch(() => undefined);
    }
  });

  await assertContractCase("ADR-416/FR-RUNTIME-002/UI-157: Codex and Claude without an installed CLI start nothing and show as not installed", async (t) => {
    const copilotOnly = await managedLaunchFixture(t, { installedCodex: false, installedClaude: false, installedCopilot: true });
    assert.deepEqual(copilotOnly.launches.map(({ options }) => options.agent), ["copilot"], "no discovery host starts for an absent CLI");
    for (const kind of ["codex-cli", "claude-code-cli"]) assert.equal(copilotOnly.runtime.profile(kind), undefined, kind);
    const states = (observations) => Object.fromEntries(observations
      .filter(({ runtimeKind }) => ["codex-cli", "claude-code-cli", "github-copilot-cli"].includes(runtimeKind))
      .map(({ runtimeKind, state }) => [runtimeKind, state]));
    const expected = { "codex-cli": "notInstalled", "claude-code-cli": "notInstalled", "github-copilot-cli": "available" };
    assert.deepEqual(states(await copilotOnly.runtime.readiness.refresh()), expected);
    assert.deepEqual(states(copilotOnly.runtime.readiness.snapshot()), expected);
    const nothing = await managedLaunchFixture(t, { installedCodex: false, installedClaude: false });
    assert.equal(nothing.launches.length, 0);
    assert.deepEqual(states(nothing.runtime.readiness.snapshot()),
      { "codex-cli": "notInstalled", "claude-code-cli": "notInstalled", "github-copilot-cli": "notInstalled" },
      "no bundled copy waits on the runtime");
  });

  await assertContractCase("ADR-416/P10RT-10/FR-RUNTIME-002/008: worker startup retains the installed Claude and Codex and never switches routes after a provider failure", async (t) => {
    let rate = 90;
    const limits = adjustableLimits(() => ({ executionRequestsPerMinute: rate }));
    let scope = "unreportedUsage";
    const providerRequestLimitScope = async () => scope;
    const fixture = await managedLaunchFixture(t, { limits, providerRequestLimitScope });
    const capabilities = await fixture.runtime.backend.capabilities();
    assert.deepEqual(capabilities.map(({ runtime }) => runtime.runtimeId).sort(), ["claude", "codex"]);
    for (const capability of capabilities) {
      const before = fixture.launches.length;
      const result = await fixture.runtime.qualifyRemoteSharing(capability.capabilityId);
      assert.equal(result.qualified, false);
      assert.equal(result.reasonCode, "REMOTE_SHARE_AGENT_TURN_FAILED");
      assert.equal(fixture.launches.length, before + 1);
      const launch = fixture.launches.at(-1);
      assert.equal(launch.options.agent, capability.runtime.runtimeId);
      assert.equal(launch.options.environment.CLAUDE_CODE_EXECUTABLE,
        launch.options.agent === "claude" ? fixture.claudeExecutable : undefined);
      assert.equal(launch.options.environment.ORCHESTRA_CODEX_EXECUTABLE,
        launch.options.agent === "codex" ? fixture.codexExecutable : undefined, "ADR-416: workers run the installed Codex too");
      assert.equal(launch.client.requests.filter(({ method }) => method === "turn.start").length, 1);
      assert.equal(launch.client.requests.find(({ method }) => method === "turn.start").params.providerRequestsPerMinute, rate,
        "ADR-334: the production route forwards the current Settings rate to each new execution");
      assert.equal(launch.client.requests.find(({ method }) => method === "turn.start").params.providerRequestLimitScope, scope,
        "ADR-340: the route forwards which requests the ceiling counts, from the current token budget");
      rate = 120;
      scope = scope === "all" ? "unreportedUsage" : "all";
    }
  });

  await assertContractCase("P10COP-03/FR-RUNTIME-002/UI-120: configured API readiness replaces its CLI placeholder on snapshot and refresh without launching", async (t) => {
    const fixture = await managedLaunchFixture(t, { configuredProvider: true });

    const check = (observations) => {
      const nvidia = observations.filter(({ runtimeKind }) => runtimeKind === "nvidia-kimi-api");
      assert.equal(nvidia.length, 1);
      assert.equal(nvidia[0].state, "available");
      assert.equal(nvidia[0].version, "nvidia-openai-compatible-v1");
      assert.equal(new Set(observations.map(({ runtimeKind, executionBackendId }) => `${runtimeKind}:${executionBackendId}`)).size, observations.length);
      assert.ok(observations.some(({ runtimeKind }) => runtimeKind === "github-copilot-cli"));
    };
    check(fixture.runtime.readiness.snapshot());
    check(await fixture.runtime.readiness.refresh());
    check(fixture.runtime.readiness.snapshot());
    const snapshot = fixture.runtime.readiness.snapshot();
    snapshot.find(({ runtimeKind }) => runtimeKind === "nvidia-kimi-api").state = "notInstalled";
    check(fixture.runtime.readiness.snapshot());
    assert.equal(fixture.launches.some(({ options }) => options.agent === "nvidia"), false);
  });

  await assertContractCase("P10-06/NFR-PERF-001/NFR-REL-001: service readiness does not wait for installed agent discovery", async () => {
    const deferred = createDeferredInstalledAcpAgentRuntime([{
      runtimeKind: "codex-cli",
      displayName: "Codex",
      state: "unavailable",
      reason: "backendUnavailable",
      executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime",
    }]);
    const observed = [];
    const unsubscribe = deferred.runtime.readiness.subscribe((snapshot) => {
      observed.push(snapshot);
    });
    const profile = {
      runtimeKind: "codex-cli",
      program: "codex",
      target: {
        runtimeKind: "codex-cli",
        packageOrBinaryVersion: "test",
        configurationDigest: "test",
        configuredModel: "user-configured",
      },
    };
    const availableObservation = observation(
      "codex-cli",
      "ACP - Codex",
      "available",
    );
    const delegate = {
      backendId: "acp-runtime",
      readiness: {
        snapshot: () => [availableObservation],
        refresh: async () => [availableObservation],
      },
      sessions: {
        // Fails if readiness attachment opens an execution session.
        open() { throw new Error("not exercised"); },
      },

      // Resolves only the profile supplied by the attached delegate.
      profile(runtimeKind) {
        return runtimeKind === "codex-cli" ? profile : undefined;
      },

      // Returns a nonqualified result without invoking a real backend.
      async qualifyRemoteSharing(capabilityId) {
        return { capabilityId, qualified: false, reasonCode: "not exercised" };
      },

      // Fails if simple attachment provisions a remote worker backend.
      remoteWorkerBackend() { throw new Error("not exercised"); },

      // Accepts route registration for this lifecycle-only delegate.
      addRemoteRoute() {},

      // Accepts route removal for this lifecycle-only delegate.
      async removeRemoteRoute() {},

      // Represents graceful delegate shutdown.
      async close() {},
    };

    assert.equal(deferred.runtime.profile("codex-cli"), undefined);
    assert.equal(deferred.runtime.readiness.snapshot()[0].state, "unavailable");
    await deferred.attach(delegate);

    assert.equal(deferred.runtime.profile("codex-cli"), profile);
    assert.equal(deferred.runtime.readiness.snapshot()[0].state, "available");
    assert.equal(observed.length, 1);
    assert.equal(observed[0][0].state, "available");
    unsubscribe();
    await deferred.runtime.close();
  });

  await assertContractCase("P8-33/FR-RUNTIME-005/008: managed startup waits for ACP protocol readiness", async () => {
    let refreshes = 0;
    let sleeps = 0;
    const readiness = readinessPort(() => [{
      runtimeKind: "codex-cli",
      displayName: "ACP · Codex",
      state: ++refreshes < 3 ? "unavailable" : "available",
      reason: refreshes < 3 ? "backendUnavailable" : "authenticated",
      executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime",
    }]);

    const observations = await waitForManagedAcpReadiness(readiness, {
      attempts: 4,
      delayMs: 1,
      sleep: async () => { sleeps += 1; },
    });

    assert.equal(refreshes, 3);
    assert.equal(sleeps, 2);
    assert.equal(observations[0].state, "available");
  });

  await assertContractCase("P8-33/FR-RUNTIME-008: ACP readiness fails closed after its bounded settle window", async () => {
    let refreshes = 0;
    const readiness = readinessPort(() => [{
      runtimeKind: "codex-cli",
      displayName: "ACP · Codex",
      state: "unavailable",
      reason: (++refreshes, "backendUnavailable"),
      executionBackendId: "acp-runtime",
      connectionMode: "managedRuntime",
    }]);

    await assert.rejects(
      waitForManagedAcpReadiness(readiness, {
        attempts: 3,
        delayMs: 1,
        sleep: async () => undefined,
      }),
      /ACP_RUNTIME_PROTOCOL_NOT_READY/u,
    );
    assert.equal(refreshes, 3);
  });

  await assertContractCase("P8-33/FR-RUNTIME-002: readiness waits for the selected ACP adapter", async () => {
    let refreshes = 0;
    const readiness = readinessPort(() => {
      refreshes += 1;
      return [
        observation("codex-cli", "ACP · Codex", "available"),
        observation(
          "claude-code-cli",
          "ACP · Claude",
          refreshes < 2 ? "unavailable" : "available",
        ),
      ];
    });

    const observations = await waitForManagedAcpReadiness(readiness, {
      attempts: 3,
      delayMs: 1,
      requiredRuntimeKind: "claude-code-cli",
      sleep: async () => undefined,
    });

    assert.equal(refreshes, 2);
    assert.equal(observations[1].state, "available");
  });

  await assertContractCase("FR-REMOTE-001/008: remote sharing qualification requires the exact bounded response", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-remote-share-probe-"));
    const capability = remoteCodexCapability();
    const passing = new FakeAgentBackend({
      backendId: "remote-qualification:test",
      capabilities: [{ ...capability, backendId: "remote-qualification:test" }],
    });
    passing.enqueueStartEvents([{
      type: "MessageDelta",
      inputId: "qualification",
      messageId: "qualification-message",
      text: '{"orchestraRemoteSharing":"qualified"}',
      provisional: true,
    }, {
      type: "TaskCompleted",
      inputId: "qualification",
      summaryCode: "completed",
      result: {},
    }]);
    const result = await qualifyRemoteSharingCapability({
      backend: passing,
      capability: { ...capability, backendId: "remote-qualification:test" },
      dataRoot,
    });
    assert.equal(result.qualified, true);
    assert.equal(passing.startCalls.length, 1);
    assert.deepEqual(passing.startCalls[0].manifest.allowedActions, ["workspaceRead"]);
    assert.equal(passing.startCalls[0].responseVisibility, "structuredProtocol");

    const failing = new FakeAgentBackend({
      backendId: "remote-qualification:test",
      capabilities: [{ ...capability, backendId: "remote-qualification:test" }],
    });
    failing.enqueueStartEvents([{
      type: "MessageDelta",
      inputId: "qualification",
      text: "I am ready",
      provisional: true,
    }, {
      type: "TaskCompleted",
      inputId: "qualification",
      summaryCode: "completed",
      result: {},
    }]);
    assert.deepEqual(await qualifyRemoteSharingCapability({
      backend: failing,
      capability: { ...capability, backendId: "remote-qualification:test" },
      dataRoot,
    }), {
      capabilityId: capability.capabilityId,
      qualified: false,
      reasonCode: "REMOTE_SHARE_QUALIFICATION_RESPONSE_INVALID",
    });

    const hanging = new FakeAgentBackend({
      backendId: "remote-qualification:test",
      capabilities: [{ ...capability, backendId: "remote-qualification:test" }],
    });
    hanging.events = () => ({
      // Makes this hanging source its own async iterator.
      [Symbol.asyncIterator]() { return this; },

      // Never yields, allowing the qualification timeout to win.
      next() { return new Promise(() => undefined); },

      // Allows qualification cleanup to close the hanging iterator.
      return() { return Promise.resolve({ done: true, value: undefined }); },
    });
    assert.deepEqual(await qualifyRemoteSharingCapability({
      backend: hanging,
      capability: { ...capability, backendId: "remote-qualification:test" },
      dataRoot,
      timeoutMs: 5,
    }), {
      capabilityId: capability.capabilityId,
      qualified: false,
      reasonCode: "REMOTE_SHARE_QUALIFICATION_TIMEOUT",
    });
    assert.equal(hanging.cancelCalls.length, 1);
  });

  await assertContractCase("FR-REMOTE-002/004/007: remote readiness sends no context and execution provisions an opaque worker workspace", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-installed-remote-"));
    const backend = new FakeAgentBackend({
      backendId: "acp-runtime",
      capabilities: [remoteCodexCapability()],
    });
    const remoteCwd = join(dataRoot, "remote-workspaces", "opaque-attempt");
    let blocked = true;
    const charges = [];
    const usage = { type: "UsageReported", eventId: "cost-1", inputTokens: 110, outputTokens: 42, cacheReadTokens: null };
    backend.enqueueStartEvents([usage, { ...usage, replayed: true }, { ...usage, eventId: "other", binding: { projectId: "other" } }]);
    let provisions = 0;
    const runtime = await createManagedInstalledAcpAgentRuntime({
      assertProjectBudget: async binding => {
        assert.equal(binding.projectId, "project-1");
        if (blocked) throw new ExecutionFailureError({ version: 1, cause: "PROJECT_BUDGET_REACHED",
          stage: "admission", effect: "notStarted", recovery: "none", identity: {} });
      },
      onUsage: observation => charges.push(observation),
      dataRoot,
      runtimeRoot: join(dataRoot, "missing-runtime"),
      nodeExecutable: process.execPath,
      parentEnvironment: {},
      verifyPackage: async () => { throw new Error("local runtime intentionally absent"); },
      remoteRoutes: [{
        executionBackendId: "remote:node-1:codex",
        backend,
        readiness: {
          runtimeKind: "codex-cli",
          executionBackendId: "remote:node-1:codex",
          connectionMode: "managedRuntime",
          displayName: "Remote node 1 - Codex",
          state: "available",
          reason: "authenticated",
        },

        // Materializes the opaque workspace only when execution starts.
        async provision() {
          provisions += 1;
          await mkdir(remoteCwd, { recursive: true });
          return { cwd: remoteCwd };
        },
      }],
    });
    try {

      const remote = (await runtime.readiness.refresh()).find(({ executionBackendId }) =>
        executionBackendId === "remote:node-1:codex"
      );
      assert.equal(remote?.state, "available");
      assert.throws(() => runtime.sessions.open({
        ...remoteSessionConfig(), experimentalContextManagement: true,
      }), /PERSISTENT_BACKEND_CONFIGURATION_INVALID/u);
      assert.equal(provisions, 0, "unsupported opt-in must fail before remote provisioning");
      const session = runtime.sessions.open(remoteSessionConfig());
      await session.prepare();
      assert.equal(provisions, 0, "readiness must not provision or send project context");
      await assert.rejects(session.runTurn({ prompt: "Wait for a budget.", clientTurnId: "remote-budget", timeoutMs: 1_000 }),
        /PROJECT_BUDGET_REACHED/u);
      assert.equal(backend.startCalls.length, 0, "origin budget refused before remote dispatch");
      blocked = false;
      await assert.rejects(session.runTurn({
        prompt: "Complete the exact remote task.",
        clientTurnId: "remote-turn-1",
        timeoutMs: 1_000,
      }));
      assert.equal(provisions, 1);
      assert.equal(backend.startCalls[0].manifest.workspace.worktreePath, remoteCwd);
      assert.equal(charges.length, 2, "only usage with the origin binding is forwarded");
      assert.equal(charges[0].eventId, charges[1].eventId, "remote replays retain the same durable accounting identity");
      assert.equal(charges[0].provider, "codex");
      assert.equal(charges[0].raw.inputTokens, 110);
      assert.equal(JSON.stringify(backend.startCalls[0]).includes("C:\\origin-workspace"), false);
      await runtime.removeRemoteRoute("remote:node-1:codex");
      assert.equal(
        runtime.readiness.snapshot().some(({ executionBackendId }) =>
          executionBackendId === "remote:node-1:codex"
        ),
        false,
      );
      assert.throws(
        () => runtime.sessions.open(remoteSessionConfig()),
        /PERSISTENT_EXECUTION_BACKEND_ROUTE_INVALID/u,
        "revoked remote work must never fall back to the local ACP route",
      );
      await session.close();
    } finally {
      await runtime.close();
    }
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: installed runtime close checkpoints an active managed session", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-installed-shutdown-"));
    const backend = controlledShutdownBackend();
    const remoteCwd = join(dataRoot, "remote-workspaces", "shutdown-attempt");
    let releases = 0;
    const runtime = await createManagedInstalledAcpAgentRuntime({
      dataRoot,
      runtimeRoot: join(dataRoot, "missing-runtime"),
      nodeExecutable: process.execPath,
      parentEnvironment: {},
      verifyPackage: async () => {
        throw new Error("local runtime intentionally absent");
      },
      taskWorkingSetRuntimePolicy: {
        policyVersion: "task-working-set-runtime-policy-v1",
        checkpointReserveTokens: 2_048,
        terminalNotificationReserveTokens: 1_024,
        maximumActivityUnitsWithoutCheckpoint: 100,
        maximumElapsedMsWithoutCheckpoint: 60_000,
        controlledShutdownCheckpointTimeoutMs: 1_000,
      },
      remoteRoutes: [{
        executionBackendId: "remote:node-1:codex",
        backend,
        readiness: {
          runtimeKind: "codex-cli",
          executionBackendId: "remote:node-1:codex",
          connectionMode: "managedRuntime",
          displayName: "Remote node 1 - Codex",
          state: "available",
          reason: "authenticated",
        },

        // Materializes a releasable workspace for controlled shutdown.
        async provision() {
          await mkdir(remoteCwd, { recursive: true });
          return {
            cwd: remoteCwd,
            release: async () => {
              releases += 1;
            },
          };
        },
      }],
    });
    let runtimeClosed = false;
    try {
      const session = runtime.sessions.open({
        ...remoteSessionConfig(),
        env: {
          ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1",
          ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
        },
      });
      const running = session.runTurn({
        prompt: "Complete the exact remote task.",
        clientTurnId: "installed-shutdown-turn",
        contextReceiptId: "installed-shutdown-context",
        timeoutMs: 5_000,
      }).catch((error) => error);
      await backend.toolStarted;
      await Promise.resolve();
      const closing = runtime.close();
      assert.equal(backend.sendCalls.length, 0);
      backend.completeTool();
      await backend.checkpointRequested;
      await closing;
      runtimeClosed = true;

      const runError = await running;
      assert.equal(
        runError.reasonCode,
        "PERSISTENT_WORKING_SET_CONTROLLED_SHUTDOWN_CHECKPOINTED",
      );
      assert.equal(backend.sendCalls.length, 1);
      assert.equal(
        backend.sendCalls[0].input.inputId,
        "working-set:installed-shutdown-turn:1",
      );
      assert.match(
        backend.sendCalls[0].input.content,
        /controlledShutdown/u,
      );
      assert.deepEqual(backend.closeCalls, ["fake-session-1"]);
      assert.equal(
        releases,
        1,
        "typed controlled-shutdown outcomes still release owned resources",
      );
    } finally {
      backend.completeTool();
      backend.acknowledgeCheckpoint();
      if (!runtimeClosed) await runtime.close();
    }
  });
}
