/** Startup recovery uses fake time and passive probes; no live provider, model or project is changed. */
import assert from "node:assert/strict";
import { OllamaStartupWait } from "../../../../dist/composition/sidecar/ollama-startup-wait.js";
import { createDeferredInstalledAcpAgentRuntime } from "../../../../dist/composition/sidecar/installed-acp-agent-runtime.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Deterministic timers with explicit async boundaries; advancing time never sleeps. */
function clock() {
  let now = 0, id = 0;
  const timers = new Map();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { now: () => now, timers, flush,
    schedule: (run, ms) => { const key = ++id; timers.set(key, { run, at: now + ms }); return () => timers.delete(key); },
    async advance(ms) {
      now += ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
        if (next === undefined) break;
        timers.delete(next[0]); next[1].run(); await flush();
      }
      await flush();
    },
  };
}

export async function verifyContract() {
  for (const recovery of ["background", "explicit"]) await assertContractCase(`FR-RUNTIME-002/008/UI-165: ${recovery} late-server recovery admits only Ollama without a model turn`, async t => {
    const time = clock(), admitted = [], changes = [];
    let server = false, probes = 0;
    const initial = kind => ({ runtimeKind: kind, displayName: kind, state: "unavailable", reason: "backendUnavailable", executionBackendId: "acp-runtime" });
    const deferred = createDeferredInstalledAcpAgentRuntime([initial("ollama-local"), initial("codex-cli")], {
      scheduleTimeout: time.schedule,
      ollamaStartupWait: { ...time, durationMs: () => 60_000, intervalMs: () => 5_000,
        probe: async () => { probes++; return server ? "available" : "unavailable"; } },
      selectedRuntime: async kind => {
        admitted.push(kind);
        const available = kind === "ollama-local" && server;
        return { backendId: "acp-runtime", readiness: { snapshot: () => [{ ...initial(kind),
          state: available ? "available" : "unavailable", reason: available ? "authenticated" : "statusUnreadable" }] },
          profile: () => available ? { runtimeKind: kind } : undefined,
          sessions: { open: () => assert.fail("startup recovery cannot open a model session") },
          addRemoteRoute() {}, async removeRemoteRoute() {}, async close() {},
        };
      },
    });
    t.after(() => deferred.runtime.close());
    const readiness = deferred.runtime.readiness;
    readiness.subscribe(observations => changes.push(observations.find(value => value.runtimeKind === "ollama-local")));
    assert.equal(time.timers.size, 0, "idle providers are never polled");
    await assert.rejects(readiness.ensureReady("ollama-local"), /PROJECT_RUNTIME_OLLAMA_WAITING/);
    assert.equal(readiness.waitingForServer("ollama-local"), true);
    assert.equal(readiness.starting("ollama-local"), false, "background waiting never holds foreground preparation");
    assert.equal(readiness.snapshot()[0].statusDetail, "Waiting for Ollama");
    assert.equal(readiness.snapshot()[0].discoveryState, "checking");
    await time.advance(5_000);
    assert.equal(probes, 1); assert.deepEqual(admitted, ["ollama-local"], "an offline poll never rebuilds a runtime or enumerates models");
    server = true;
    if (recovery === "explicit") await readiness.refreshKind("ollama-local");
    else await time.advance(5_000);
    assert.deepEqual(admitted, ["ollama-local", "ollama-local"]);
    assert.equal(readiness.snapshot()[0].state, "available");
    assert.equal(readiness.snapshot()[0].statusDetail, undefined);
    assert.equal(readiness.waitingForServer("ollama-local"), false);
    assert.equal(time.timers.size, 0);
    assert.ok(changes.some(value => value.statusDetail === "Waiting for Ollama"));
    assert.equal(changes.at(-1).state, "available");
    await time.advance(60_000); assert.equal(probes, recovery === "explicit" ? 1 : 2, "success ends polling");
  });

  await assertContractCase("FR-RUNTIME-002/008: actual login/configuration failures and unrelated runtimes never become an Ollama startup wait", async () => {
    for (const failure of ["login", "configuration", "admission", "other-provider"]) {
      const time = clock(), kind = failure === "other-provider" ? "codex-cli" : "ollama-local";
      const observation = { runtimeKind: kind, displayName: kind, state: "unavailable", reason: "backendUnavailable", executionBackendId: "acp-runtime" };
      const deferred = createDeferredInstalledAcpAgentRuntime([observation], {
        scheduleTimeout: time.schedule,
        ollamaStartupWait: { ...time, durationMs: () => 20_000, intervalMs: () => 5_000, probe: () => assert.fail("no passive retry of a terminal failure") },
        selectedRuntime: async () => {
          if (failure === "configuration") throw new Error("PERSISTENT_BACKEND_CONFIGURATION_INVALID");
          return { backendId: "acp-runtime", readiness: { snapshot: () => [{ ...observation,
            state: failure === "login" ? "loginRequired" : "unavailable", reason: failure === "login" ? "loginRequired" : failure === "admission" ? "backendNotConfigured" : "statusUnreadable" }] },
            profile: () => undefined, addRemoteRoute() {}, async removeRemoteRoute() {}, async close() {} };
        },
      });
      try {
        await assert.rejects(deferred.runtime.readiness.ensureReady(kind), error => !String(error).includes("OLLAMA_WAITING"));
        assert.equal(deferred.runtime.readiness.waitingForServer("ollama-local"), false);
        assert.equal(time.timers.size, 0);
      } finally { await deferred.runtime.close(); }
    }
  });

  await assertContractCase("FR-RUNTIME-008: expiry, shutdown and real refusals release startup progress and fence late probes", async () => {
    for (const finish of ["expiry", "close", "rejected"]) {
      const time = clock(), pending = Promise.withResolvers(), changes = [];
      let probes = 0, refreshes = 0, probeSignal;
      const waiter = new OllamaStartupWait({ ...time, durationMs: () => 20_000, intervalMs: () => 5_000,
        changed: waiting => changes.push(waiting), probe: async signal => { probes++; probeSignal = signal; return pending.promise; },
        refresh: async () => { refreshes++; return true; } });
      assert.equal(waiter.begin(), true); assert.equal(waiter.begin(), true);
      await time.advance(5_000); await time.advance(5_000);
      assert.equal(probes, 1, "an unfinished probe never overlaps another");
      if (finish === "expiry") await time.advance(10_000);
      else if (finish === "close") waiter.close();
      else { pending.resolve("rejected"); await time.flush(); }
      assert.equal(waiter.waiting, false);
      if (finish !== "rejected") assert.equal(probeSignal.aborted, true, "expiry and shutdown cancel in-flight network reads");
      pending.resolve("available"); await time.flush();
      assert.equal(refreshes, 0, "late or refused probes cannot admit a runtime");
      assert.deepEqual(changes, [true, false]); assert.equal(time.timers.size, 0);
      assert.equal(waiter.begin(), false, "repeated preparation cannot reset the bounded wait");
    }
  });
}
