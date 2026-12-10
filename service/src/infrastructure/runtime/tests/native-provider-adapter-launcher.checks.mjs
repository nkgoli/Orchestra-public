import { rebindNativeBrokerEnvironment, verifyNativeBrokerConnection, nativeProviderAdapterLauncherFromEnvironment } from "../../../../dist/infrastructure/runtime/native-provider-adapter-launcher.js";
/** Checks signed broker leases, exact adapter readiness, and bounded launch diagnostics. */

import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mock } from "node:test";
import { createHmac } from "node:crypto";
import {
  NativeProviderAdapterError,
  NativeProviderAdapterLauncher,
  NVIDIA_KIMI_MODEL,
} from "../../../../dist/infrastructure/runtime/index.js";
import { FakeProviderAdapterLauncher } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercises injected broker replies and local socket failures without accessing the native credential vault. */
export async function verifyContract() {
  await assertContractCase("P10BROKERREBIND-01/NFR-SEC-001: verified broker rotation preserves failures and fences concurrent replacement", async () => {
    const environment = { ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID: "old", ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT: "1", ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN: "old-token" };
    const broker = { port: 2, token: "new-token", instanceId: "new" };
    await assert.rejects(rebindNativeBrokerEnvironment(environment, broker, "old", async () => { throw new Error("offline"); }));
    assert.equal(environment.ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN, "old-token");
    await assert.rejects(rebindNativeBrokerEnvironment(environment, broker, "old", async () => { environment.ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID = "another"; }), /BINDING_CHANGED/);
    assert.equal(environment.ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN, "old-token");
    environment.ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID = "old";
    await rebindNativeBrokerEnvironment(environment, broker, "old", async candidate => assert.deepEqual(candidate, broker));
    await rebindNativeBrokerEnvironment(environment, broker, "old", async () => { assert.fail("already connected"); });
    assert.equal(environment.ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN, "new-token");
    const socket = createServer(connection => connection.once("data", bytes => {
      assert.equal(JSON.parse(bytes.toString()).operation, "status");
      connection.end(JSON.stringify({ status: "ok", brokerInstanceId: "verified" }) + "\n");
    }));
    await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
    try {
      await verifyNativeBrokerConnection({ port: socket.address().port, token: "fixture", instanceId: "verified" });
      await assert.rejects(verifyNativeBrokerConnection({ port: socket.address().port, token: "fixture", instanceId: "wrong" }), error => error.code === "NATIVE_CREDENTIAL_BROKER_IDENTITY_INVALID");
    } finally { await new Promise(resolve => socket.close(resolve)); }
  });
  const brokerToken = "42".repeat(32);
  const credential = {
    providerProfileId: "provider-profile:1",
    credentialRef: "credential:1",
    vaultVersion: 2,
    profileRevision: 3,
  };
  const authority = {
    tenantId: "tenant-1",
    projectId: "project-1",
    runId: "task-1",
    attemptId: "attempt-1",
    operationId: "operation-1",
    dispatchFence: "receipt-1",
  };
  await assertContractCase("P10BROKERREBIND-01/FR-RUNTIME-008: in-flight leases keep one broker while subsequent operations use the replacement", async () => {
    const received = [];
    async function socket(token, instanceId) {
      const server = createServer(connection => connection.once("data", bytes => {
        const payload = JSON.parse(bytes.toString()); received.push(instanceId);
        assert.equal(payload.token, token); assert.equal(payload.signedLease.lease.brokerInstanceId, instanceId);
        assert.equal(payload.signedLease.signature, createHmac("sha256", Buffer.from(token, "hex")).update(JSON.stringify(payload.signedLease.lease)).digest("hex"));
        connection.end(JSON.stringify({ status: "ok" }) + "\n");
      }));
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); return server;
    }
    const old = await socket("42".repeat(32), "old"), next = await socket("43".repeat(32), "next");
    const environment = { ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT: String(old.address().port), ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN: "42".repeat(32), ORCHESTRA_NATIVE_CREDENTIAL_BROKER_INSTANCE_ID: "old" };
    let release, reached;
    const started = new Promise(resolve => reached = resolve), gate = new Promise(resolve => release = resolve);
    let once = true;
    const launcher = nativeProviderAdapterLauncherFromEnvironment(environment, process.execPath, { async record(event) {
      if (once && event.code === "NATIVE_CREDENTIAL_BROKER_REQUEST_STARTED") { once = false; reached(); await gate; }
    } });
    try {
      const pending = launcher.verify({ credential, authority }); await started;
      await rebindNativeBrokerEnvironment(environment, { port: next.address().port, token: "43".repeat(32), instanceId: "next" }, "old", async () => {});
      release(); await pending; await launcher.verify({ credential, authority });
      assert.deepEqual(received, ["old", "next"]);
    } finally { release(); await Promise.all([old, next].map(server => new Promise(resolve => server.close(resolve)))); }
  });
  await assertContractCase("NFR-SUP-001: broker traces correlate outcomes without recording credentials or payloads", async () => {
    for (const outcome of ["ok", "nativeFailure", "transportFailure", "diagnosticsFailure"]) {
      const events = [], requests = [];
      const transportError = new NativeProviderAdapterError("NATIVE_CREDENTIAL_BROKER_UNAVAILABLE", true, "BROKER_CONNECTION_RESET");
      const launcher = new NativeProviderAdapterLauncher({
        broker: { port: 4321, token: brokerToken, instanceId: "broker-1" }, adapterExecutable: process.execPath,
        now: () => 1_800_000_000_000,
        diagnostics: { /** Captures bounded diagnostic events, with an injected sink failure in the diagnostics-isolation case. */
        record(event) { if (outcome === "diagnosticsFailure") throw new Error("sink unavailable"); events.push(event); return Promise.resolve({ diagnosticId: "diagnostic-fixture" }); } },
        request: async payload => {
          requests.push(payload);
          if (outcome === "transportFailure") throw transportError;
          return outcome === "nativeFailure" ? { status: "error", code: "NATIVE_CREDENTIAL_ADAPTER_TIMEOUT" } : { status: "ok" };
        },
      });
      const run = launcher.verify({ credential: { ...credential, credentialRef: "credential:canary-private-value" }, authority });
      if (outcome === "nativeFailure") await assert.rejects(run, { code: "NATIVE_CREDENTIAL_ADAPTER_TIMEOUT" });
      else if (outcome === "transportFailure") await assert.rejects(run, error => error === transportError);
      else await run;
      assert.equal(events.length, outcome === "diagnosticsFailure" ? 0 : 2);
      if (events.length) {
        assert.equal(events[0].requestId, requests[0].requestId);
        assert.equal(events[0].correlationId, events[1].correlationId);
        assert.equal(events[1].projectId, authority.projectId);
        assert.equal(events[1].durationMs, 0);
        if (outcome === "transportFailure") assert.equal(events[1].reasonCode, "BROKER_CONNECTION_RESET");
        assert.doesNotMatch(JSON.stringify(events), /canary-private-value|signedLease|signature|arguments|executable|credentialRef/);
        assert.equal(JSON.stringify(events).includes(brokerToken), false);
      }
    }
  });

  await assertContractCase("NFR-SUP-001: a refused broker socket preserves its transport cause in traces", async () => {
    const server = createServer(); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port; await new Promise(resolve => server.close(resolve));
    const records = [];
    const launcher = new NativeProviderAdapterLauncher({ broker: { port, token: brokerToken, instanceId: "broker-1" },
      adapterExecutable: process.execPath, diagnostics: { /** Captures bounded diagnostic events, with an injected sink failure in the diagnostics-isolation case. */
      async record(event) { records.push(event); return { diagnosticId: "diagnostic-refused" }; } } });
    await assert.rejects(launcher.verify({ credential, authority }), { code: "NATIVE_CREDENTIAL_BROKER_UNAVAILABLE", transportReason: "BROKER_CONNECTION_REFUSED" });
    assert.equal(records.at(-1).reasonCode, "BROKER_CONNECTION_REFUSED");
  });

  await assertContractCase("UI-157/NFR-REL-001: broker accepts verification after the former 15-second deadline", async () => {
    const received = Promise.withResolvers();
    const server = createServer({ allowHalfOpen: true }, socket => {
      socket.on("data", () => {});
      socket.on("end", () => received.resolve(socket));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const launcher = new NativeProviderAdapterLauncher({ broker: { port: server.address().port, token: brokerToken, instanceId: "broker-1" },
        adapterExecutable: process.execPath });
      const verification = launcher.verify({ credential, authority });
      // Consume either result immediately, including the old premature-timeout failure.
      const result = verification.then(() => "passed", error => error.code);
      const socket = await received.promise;
      mock.timers.tick(16_000);
      socket.end(JSON.stringify({ status: "ok" }));
      assert.equal(await result, "passed");
    } finally {
      mock.timers.reset();
      await new Promise(resolve => server.close(resolve));
    }
  });

  await assertContractCase("ADR-136/NFR-SEC-001: a signed native lease carries coordinates but never provider credential bytes", async () => {
    const requests = [];
    const launcher = new NativeProviderAdapterLauncher({
      broker: { port: 4321, token: brokerToken, instanceId: "broker-1" },
      adapterExecutable: process.execPath,
      now: () => 1_800_000_000_000,
      request: async (payload) => {
        requests.push(structuredClone(payload));
        return { status: "ok" };
      },
    });

    await launcher.verify({ credential, authority });

    assert.equal(requests.length, 1);
    const request = requests[0];
    assert.equal(request.operation, "executeMaterializedAdapter");
    assert.deepEqual(request.arguments, ["provider-adapter", "verify"]);
    assert.equal(request.signedLease.lease.credentialRef, "credential:1");
    assert.equal(request.signedLease.lease.vaultVersion, 2);
    assert.equal(request.signedLease.lease.generation, 3);
    assert.equal(request.signedLease.lease.brokerInstanceId, "broker-1");
    assert.equal(request.signedLease.lease.audience,
      "https://integrate.api.nvidia.com/v1/chat/completions");
    assert.equal(request.signedLease.lease.expiresAtMs, 1_800_000_060_000);
    assert.match(request.signedLease.lease.adapterDigest, /^[a-f0-9]{64}$/u);
    assert.equal(
      request.signedLease.signature,
      createHmac("sha256", Buffer.from(brokerToken, "hex"))
        .update(JSON.stringify(request.signedLease.lease), "utf8")
        .digest("hex"),
    );
    assert.equal(JSON.stringify(request).includes("nvapi-"), false);
  });

  await assertContractCase("ADR-136/FR-RUNTIME-001: launch admits only the exact NVIDIA Kimi readiness receipt", async () => {
    const requests = [];
    const launcher = new NativeProviderAdapterLauncher({
      broker: { port: 4321, token: brokerToken, instanceId: "broker-1" },
      adapterExecutable: process.execPath,
      now: () => 1_800_000_000_000,
      request: async (payload) => {
        requests.push(structuredClone(payload));
        return {
          status: "ok",
          processId: 7744,
          adapterReady: JSON.stringify({
            protocolVersion: "orchestra.provider-adapter.v1",
            provider: "nvidia",
            model: NVIDIA_KIMI_MODEL,
            port: 5544,
          }),
        };
      },
    });

    const lease = await launcher.launch({ credential, authority });

    assert.equal(lease.processId, 7744);
    assert.equal(lease.baseUrl, "http://127.0.0.1:5544/v1");
    assert.match(lease.routeToken, /^provider-adapter-[0-9a-f-]{36}$/u);
    assert.deepEqual(requests[0].arguments.slice(0, 2), ["provider-adapter", "serve"]);
    assert.equal(requests[0].signedLease.lease.adapterInstanceId, lease.routeToken);
  });

  await assertContractCase("ADR-136/NFR-REL-001: typed native failures remain stable and retry posture is explicit", async () => {
    const launcher = new NativeProviderAdapterLauncher({
      broker: { port: 4321, token: brokerToken, instanceId: "broker-1" },
      adapterExecutable: process.execPath,
      request: async () => ({
        status: "error",
        code: "NATIVE_CREDENTIAL_ADAPTER_TIMEOUT",
      }),
    });

    await assert.rejects(
      launcher.verify({ credential, authority }),
      (error) => error instanceof NativeProviderAdapterError &&
        error.code === "NATIVE_CREDENTIAL_ADAPTER_TIMEOUT" && error.retryable,
    );

    const fake = new FakeProviderAdapterLauncher();
    const fakeLease = await fake.launch({ credential, authority });
    await fakeLease.close();
    assert.equal(fake.launchCalls.length, 1);
    assert.equal(fake.closeCalls, 1);
  });
}
