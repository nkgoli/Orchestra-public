/** Exercise the authenticated Settings workflow against a disposable store and a synthetic measurement port. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderCapabilityCenter } from "../../../dist/application/index.js";
import { ManagedProviderChecks } from "../../../dist/infrastructure/index.js";
import { buildHttpServer, registerProviderAccountRoutes } from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const url = "/settings/provider-accounts/capabilities";
const runtimeKind = "codex-cli";
const modelId = "model-test";
const hash = value => createHash("sha256").update(value).digest("hex");

/** Serve authenticated loopback routes without model discovery, provider credentials or a native runtime. */
async function routes(center, settings, method = "localSession", permitted = true) {
  const ids = { nextId: () => randomUUID() };
  return buildHttpServer({
    authenticator: { authenticate: async () => ({ status: "authenticated", subject: { tenantId: "local", subjectId: "local-user", method } }) },
    requestIds: ids, correlationIds: ids,
    registerRoutes(server) {
      registerProviderAccountRoutes(server, {
        service: { projection: async (_, options) => {
          assert.deepEqual(options, { cachedOnly: true });
          return structuredClone(settings);
        } },
        capabilities: center, authorizer: { authorize: () => permitted }, fingerprint: hash,
      });
    },
  });
}

/** Exercise opt-in, duplicate suppression, version fences and saved observations together. */
export async function verifyContract() {
  await assertContractCase("UI-157: only a fresh local confirmation can launch one eligible model check", async () => {
    const runtime = { runtimeKind, state: "ready", runtimeVersion: "1.2.3", models: [
      { id: modelId, enabled: true }, { id: "disabled", enabled: false }, { id: "removed", enabled: true, available: false },
      { id: "", enabled: true },
    ] };
    const settings = { version: 1, runtimes: [runtime] };
    const calls = [];
    let finish;
    let now = Date.now();
    let saved;
    const center = new ProviderCapabilityCenter({
      releaseDigest: "fixture", nativeIdentity: () => "installed", load: async () => [], save: async records => { saved = records; },
      measure: target => { calls.push(target); return new Promise(resolve => { finish = resolve; }); },
    }, randomUUID, () => now);
    for (const [method, allowed] of [["agentAttempt", true], ["localSession", false]]) {
      const server = await routes(center, settings, method, allowed);
      try {
        for (const request of [{ method: "GET", url: url + "?runtimeKind=" + runtimeKind },
          { method: "POST", url, payload: { runtimeKind, modelId, confirmationId: randomUUID(), acceptLiveUsage: true } }]) {
          assert.equal((await server.inject(request)).statusCode, allowed ? 404 : 403);
        }
      } finally { await server.close(); }
    }
    const server = await routes(center, settings);
    try {
      const read = async () => (await server.inject({ method: "GET", url: url + "?runtimeKind=" + runtimeKind })).json();
      const post = async (confirmationId, extra = {}) => server.inject({ method: "POST", url,
        payload: { runtimeKind, modelId, confirmationId, acceptLiveUsage: true, ...extra } });
      const first = await read();
      assert.deepEqual(first.models.map(entry => entry.testable), [true, false, false]);
      assert.equal((await post(first.confirmationId, { acceptLiveUsage: false })).statusCode, 400);
      assert.equal((await post(first.confirmationId, { prompt: "untrusted" })).statusCode, 400);
      assert.equal((await post(first.confirmationId, { runtimeKind: "custom-api" })).statusCode, 400);
      for (const id of ["disabled", "removed", "unknown"]) {
        assert.equal((await post((await read()).confirmationId, { modelId: id })).statusCode, 409);
      }
      settings.version++;
      assert.equal((await post(first.confirmationId)).statusCode, 409);
      const expired = (await read()).confirmationId;
      now += 301_000;
      assert.equal((await post(expired)).statusCode, 409);
      assert.equal(calls.length, 0);
      const a = (await read()).confirmationId, b = (await read()).confirmationId;
      const started = await post(a);
      assert.equal(started.statusCode, 202, started.body);
      assert.deepEqual(started.json().busy, { runtimeKind, modelId, runtimeVersion: runtime.runtimeVersion });
      assert.equal((await post(b)).statusCode, 409);
      finish({ tools: "verified", editing: "unproven", resume: "untested", vision: "untested", turnsRequested: 2,
        stoppedAt: "resume", reason: "sessionUnavailable" });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal((await post(a)).statusCode, 409);
      assert.equal(calls.length, 1);
      assert.equal(saved.length, 1);
      const current = await read();
      assert.equal(current.models[0].measurement.stale, false);
      assert.equal(current.models[0].measurement.report.reason, "sessionUnavailable");
      assert.equal(current.models[1].measurement, undefined);
      runtime.runtimeVersion = "1.2.4";
      assert.equal((await read()).models[0].measurement.stale, true);
      assert.equal((await post(current.confirmationId)).statusCode, 409);
      runtime.models = [];
      const removed = await read();
      assert.equal(removed.models[0].measurement.stale, true);
      assert.equal(removed.confirmationId, undefined);
    } finally { await server.close(); }
  });

  await assertContractCase("UI-157: distinguish the packaged ACP adapter from the installed CLI and invalidate a changed binary", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "native-evidence-"));
    try {
      const profile = { runtimeKind, program: "private-executable", target: { packageOrBinaryVersion: "codex-cli 0.157.0" } };
      const installations = { profile: () => profile };
      let discovered = structuredClone(profile);
      let attempts = 0;
      const adapter = new ManagedProviderChecks({
        dataRoot, releaseDigest: "test", installations, supervisor: "unused", verifyPackage: async () => {},
        discovery: () => ({ profile: () => discovered, refreshKind: async () => [{ runtimeKind, state: "available" }] }),
        probe: async input => {
          assert.equal(input.modelPreference, modelId);
          attempts++;
          return { tools: "verified", editing: "verified", resume: "verified", vision: "unproven", turnsRequested: 3 };
        },
      });
      const settings = { version: 1, runtimes: [{ runtimeKind, runtimeVersion: "0.12.1", state: "ready",
        models: [{ id: modelId, enabled: true }] }] };
      const center = new ProviderCapabilityCenter(adapter, randomUUID, Date.now);
      const view = () => center.inspect(settings, runtimeKind, hash);
      const first = await view();
      const originalIdentity = adapter.nativeIdentity(runtimeKind);
      await center.inspect(settings, runtimeKind, hash, { modelId, confirmationId: first.confirmationId });
      for (let i = 0; i < 200 && (await view()).busy; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const complete = await view();
      assert.equal(complete.models[0].measurement.stale, false);
      assert.equal(complete.models[0].measurement.report.tools, "verified");
      assert.equal(attempts, 1);
      assert.ok(!JSON.stringify(complete).includes("private-executable"));
      discovered.target.packageOrBinaryVersion = "codex-cli 0.158.0";
      const rejected = await adapter.measure({ runtimeKind, runtimeVersion: "0.12.1", modelId }, originalIdentity);
      assert.equal(rejected.reason, "runtimeChanged");
      assert.equal(attempts, 1);
      profile.target.packageOrBinaryVersion = discovered.target.packageOrBinaryVersion;
      assert.equal((await view()).models[0].measurement.stale, true);
      await assert.rejects(center.inspect(settings, runtimeKind, hash, { modelId, confirmationId: complete.confirmationId }));
      const [record] = await adapter.load();
      const versions = ["codex-cli 0.157.0", "2.1.2 (Claude Code)", "GitHub Copilot CLI 1.2.3", "1.1.1-beta.2"];
      await adapter.save(versions.map((runtimeVersion, index) => ({ ...record, runtimeVersion, modelId: "test-" + index })));
      assert.deepEqual((await adapter.load()).map(entry => entry.runtimeVersion), versions);
      await assert.rejects(adapter.save([{ ...record, runtimeVersion: "1.0.0 private test text" }]));
    } finally { await rm(dataRoot, { recursive: true, force: true }); }
  });

  await assertContractCase("UI-157: local Ollama only, safe failure and stale history on runtime upgrade", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "provider-evidence-"));
    try {
      const storage = new ManagedProviderChecks({ dataRoot, releaseDigest: "test" });
      const adapter = { releaseDigest: "test", nativeIdentity: () => "local", load: () => storage.load(), save: records => storage.save(records),
        measure: async () => { throw new Error("private agent output"); } };
      const kind = "ollama-local";
      const settings = { version: 1, runtimes: [{ runtimeKind: kind, runtimeVersion: "4.5.6", state: "ready",
        models: [{ id: modelId, enabled: true, hosting: "local" }, { id: "remote", enabled: true, hosting: "cloud" }] }] };
      const create = () => new ProviderCapabilityCenter(adapter, randomUUID, Date.now);
      const center = create();
      const first = await center.inspect(settings, kind, hash);
      assert.deepEqual(first.models.map(item => item.testable), [true, false]);
      await center.inspect(settings, kind, hash, { modelId, confirmationId: first.confirmationId });
      for (let i = 0; i < 100 && (await center.inspect(settings, kind, hash)).busy; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const reloaded = await create().inspect(settings, kind, hash);
      assert.equal(reloaded.models[0].measurement.report.reason, "checkFailed");
      assert.equal(reloaded.models[0].measurement.stale, false);
      assert.ok(!JSON.stringify(reloaded).includes("private agent output"));
      adapter.releaseDigest = "upgraded";
      assert.equal((await create().inspect(settings, kind, hash)).models[0].measurement.stale, true);
      const records = await storage.load();
      records[0].report.output = "untrusted";
      await writeFile(join(dataRoot, "provider-capabilities.json"), JSON.stringify(records));
      const corrupt = await create().inspect(settings, kind, hash);
      assert.equal(corrupt.storageFailure, true);
      assert.equal(corrupt.models[0].measurement, undefined);
    } finally { await rm(dataRoot, { recursive: true, force: true }); }
  });
}
