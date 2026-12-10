/** Custom provider discovery, authenticated proxy and settings contracts with injected upstream responses. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { normalizeCustomModelUrl, validateCustomModelEndpoint } from "../../../../dist/domain/index.js";
import { CustomModelDiscovery } from "../../../../dist/infrastructure/runtime/custom-model-discovery.js";
import { startCustomModelAdapter } from "../../../../dist/infrastructure/runtime/custom-model-adapter.js";
import { customModelRejectionMessage } from "../../../../dist/infrastructure/runtime/custom-model-rejection.js";
import { NativeProviderAdapterLauncher } from "../../../../dist/infrastructure/runtime/native-provider-adapter-launcher.js";
import { ProviderAccountService } from "../../../../dist/application/index.js";
import { buildHttpServer, registerProviderAccountRoutes } from "../../../../dist/transport/index.js";
import { FakeEventStore, FakeProviderAuthDriverRegistry, FakeCustomModelDiscovery } from "../../../../../testkit/src/index.mjs";
import { createOpenCodeConfig } from "../../../../../integrations/acp/runtime-host/open-code-config.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const upstream = String.raw`C:\models\bonsai2\Ternary-Bonsai.gguf`;
const now = "2026-09-18T00:00:00.000Z";
const routeToken = "provider-adapter-00000000-0000-4000-8000-000000000001";
const model = { id: `custom-${"a".repeat(48)}`, upstreamId: upstream, label: "Ternary-Bonsai", contextWindowTokens: 196608, tools: true };
const authority = { tenantId: "tenant-1", subjectId: "user:owner", actorId: "user:owner", correlationId: "correlation-1", classification: ["internal"] };
const driver = { driverId: "custom.api", providerKind: "custom", runtimeKind: "custom-api", displayName: "Local",
  authenticationMethods: ["local", "apiKey"], nativeDriverId: "custom.api", loginQualified: true, disconnectQualified: true };
/** Build a versioned provider command with a stable fingerprint derived from its idempotency key. */
const command = (version, key) => ({ expectedVersion: version, idempotencyKey: key,
  idempotencyFingerprint: createHash("sha256").update(key).digest("hex") });
/** Bind a provider command to the current registry version and exact profile revision. */
const profileCommand = (state, key) => ({ ...command(state.registry.version, key),
  providerProfileId: state.profile.id, expectedProfileRevision: state.profile.revision });

/** Verify discovered model identity, key isolation, refresh recovery and human-only settings mutation. */
export async function verifyContract() {
  await assertContractCase("P10REFLECTIONHISTORY-01/FR-RUNTIME-008/NFR-SEC-001: only exact Beam missing assistant reasoning marks history invalid without inference replay", verifyReasoningHistoryContract);
  await assertContractCase("ADR-236/UI-157: URL discovery preserves upstream paths and scopes selection IDs per connection", async () => {
    assert.equal(normalizeCustomModelUrl(" http://127.0.0.1:8080/ "), "http://127.0.0.1:8080/v1");
    assert.equal(normalizeCustomModelUrl("https://models.example/api/v1/"), "https://models.example/api/v1");
    for (const url of ["file:///model", "http://user:secret@localhost", "http://localhost/?key=secret", "http://localhost/#key", "http://local host"])
      assert.throws(() => normalizeCustomModelUrl(url), /CUSTOM_MODEL_URL_INVALID/);
    const calls = [];
    const discovery = new CustomModelDiscovery({ fetch: async (url, init) => {
      calls.push({ url, init });
      return url.endsWith("/models") ? Response.json({ data: [{ id: upstream, meta: { n_ctx_train: 262144 } }] })
        : Response.json({ model_path: upstream, default_generation_settings: { n_ctx: 196608 },
          chat_template_caps: { supports_tools: true, supports_reasoning_effort: true }, modalities: { vision: false } });
    } });
    const { models: [first], omittedModels } = await discovery.discover({ baseUrl: "http://127.0.0.1:8080", profileId: "profile:1" });
    assert.deepEqual({ ...first, id: model.id }, { ...model, reasoning: true, vision: false });
    assert.equal(omittedModels, undefined);
    assert.equal((await discovery.discover({ baseUrl: "http://127.0.0.1:8080", profileId: "profile:1" })).models[0].id, first.id);
    assert.notEqual((await discovery.discover({ baseUrl: "http://127.0.0.1:8080", profileId: "profile:2" })).models[0].id, first.id);
    validateCustomModelEndpoint({ baseUrl: "http://127.0.0.1:8080/v1", models: [first], observedAt: now });
    assert.ok(calls.every(({ init }) => init.body === undefined && init.method === undefined && init.redirect === "error" && !init.headers.Authorization));
    const { models: unknown } = await new CustomModelDiscovery({ fetch: async url => url.endsWith("/models")
      ? Response.json({ data: [{ id: "one", meta: { n_ctx_train: 262144 } }, { id: "two" }] }) : new Response("", { status: 404 }) })
      .discover({ baseUrl: "http://127.0.0.1:8080", profileId: "profile:1" });
    assert.equal(unknown.length, 2);
    assert.equal(unknown[0].contextWindowTokens, undefined); assert.equal(unknown[0].tools, undefined);
    // ADR-411: a repeated ID is left out and counted; a listing with nothing readable is still refused.
    const repeated = await new CustomModelDiscovery({ fetch: async url => url.endsWith("/models") ? Response.json({ data: [{ id: "same" }, { id: "same" }] })
      : new Response("", { status: 404 }) }).discover({ baseUrl: "http://127.0.0.1:8080", profileId: "profile:1" });
    assert.deepEqual([repeated.models.length, repeated.omittedModels], [1, 1]);
    for (const data of [[], [{ id: "bad\nname" }], [{ name: "no id" }]]) {
      await assert.rejects(new CustomModelDiscovery({ fetch: async () => Response.json({ data }) })
        .discover({ baseUrl: "http://127.0.0.1:8080", profileId: "profile:1" }), /CUSTOM_MODEL_INVENTORY/);
    }
    await assert.rejects(new CustomModelDiscovery({ fetch: async () => new Response("private-canary", { status: 401 }) })
      .discover({ baseUrl: "http://127.0.0.1:8080", profileId: "profile:1" }), { message: "CUSTOM_MODEL_HTTP_401" });
  });

  await assertContractCase("ADR-411/UI-157: an API account keeps 256 listed models, counts the rest, reads providers' context fields and skips /props", async () => {
    const calls = [];
    const listed = [
      { id: "meta-llama/Llama-3.3-70B", context_window: 131072 },
      { id: "mistral-large-latest", max_context_length: 128000 },
      { id: "Qwen/Qwen3-Coder", context_length: 262144 },
      { id: "served/vllm-model", max_model_len: 65536 },
      { id: "bad\nentry" }, { id: "mistral-large-latest" },
      ...Array.from({ length: 260 }, (_, index) => ({ id: `filler/model-${index}` })),
    ];
    const discovery = new CustomModelDiscovery({ fetch: async url => { calls.push(url); return Response.json({ data: listed }); } });
    const result = await discovery.discover({ baseUrl: "https://api.example.test/openai/v1", profileId: "profile:api", kind: "api" });
    assert.equal(result.models.length, 256);
    assert.equal(result.omittedModels, listed.length - 256);
    assert.deepEqual(result.models.slice(0, 4).map(({ label, contextWindowTokens }) => [label, contextWindowTokens]), [
      ["meta-llama/Llama-3.3-70B", 131072], ["mistral-large-latest", 128000], ["Qwen/Qwen3-Coder", 262144], ["served/vllm-model", 65536]]);
    assert.deepEqual(calls, ["https://api.example.test/openai/v1/models"]);
    validateCustomModelEndpoint({ baseUrl: "https://api.example.test/openai/v1", models: result.models, observedAt: now, kind: "api",
      omittedModels: result.omittedModels });
    // A server the human runs keeps its file-name labels and its optional llama.cpp metadata read.
    const local = await new CustomModelDiscovery({ fetch: async url => { calls.push(url); return url.endsWith("/models")
      ? Response.json({ data: [{ id: "models/qwen.gguf" }] }) : new Response("", { status: 404 }); } })
      .discover({ baseUrl: "http://127.0.0.1:8080", profileId: "profile:local" });
    assert.equal(local.models[0].label, "qwen"); assert.equal(calls.at(-1), "http://127.0.0.1:8080/props");
    for (const invalid of [{ kind: "remote" }, { omittedModels: 0 }, { omittedModels: 1.5 }]) {
      assert.throws(() => validateCustomModelEndpoint({ baseUrl: "https://api.example.test/openai/v1", models: result.models.slice(0, 1),
        observedAt: now, ...invalid }), /CUSTOM_MODEL_ENDPOINT_INVALID/);
    }
  });

  await assertContractCase("FR-RUNTIME-005/009: exact custom proxy keeps native keys out of ACP and supports keyless servers", async t => {
    for (const apiKey of [undefined, "fixture-private-canary"]) {
      const calls = [];
      const lease = await startCustomModelAdapter({ baseUrl: "http://127.0.0.1:8080", modelId: model.id,
        upstreamModelId: upstream, routeToken, ...(apiKey === undefined ? {} : { apiKey }),
        fetchImpl: async (url, init) => {
          calls.push({ url, init });
          if (init.body?.includes("failure-canary")) return new Response("private-provider-response", { status: 429 });
          return new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
        } });
      t.after(() => lease.close());
      assert.equal((await fetch(`${lease.baseUrl}/chat/completions`, { method: "POST" })).status, 401);
      /** POST a model request through the fixture adapter using its private route token. */
      const send = (value) => fetch(`${lease.baseUrl}/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${routeToken}`, "Content-Type": "application/json" }, body: JSON.stringify(value) });
      assert.equal((await send({ model: "another", messages: [] })).status, 400);
      const result = await send({ model: model.id, messages: [], stream: true });
      assert.equal(result.status, 200); assert.match(await result.text(), /\[DONE\]/);
      assert.equal(JSON.parse(calls[0].init.body).model, upstream);
      assert.equal(calls[0].init.headers.Authorization, apiKey === undefined ? undefined : `Bearer ${apiKey}`);
      assert.equal(calls[0].init.redirect, "error");
      const rejected = await send({ model: model.id, messages: [{ role: "user", content: "failure-canary" }] });
      assert.equal(rejected.status, 429); assert.doesNotMatch(await rejected.text(), /private-provider-response/);
      await lease.close();
    }
    await verifySafeRejectionDetails(t);
    const config = createOpenCodeConfig({ provider: "custom", model: model.id, baseUrl: "http://127.0.0.1:44000/v1", contextWindowTokens: null, routeToken });
    assert.equal(config.model, `custom/${model.id}`); assert.equal(config.agents.title.model, config.model);
    // ADR-261: a custom model without a reported context window compacts against the 250K working limit.
    assert.deepEqual(config.providers.custom.models[model.id].limit, { context: 250_000, output: 32_000 });
    assert.equal(config.providers.custom.models[model.id].body, undefined);
    assert.deepEqual(config.policies, [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "custom", effect: "allow" }]);
  });

  await assertContractCase("NFR-SEC-001: keyed discovery uses the native broker and closes its bounded route", async () => {
    const launched = [], requests = []; let closed = 0;
    const credential = { credentialRef: "credential:opaque", vaultVersion: 2, profileRevision: 3 };
    const discovery = new CustomModelDiscovery({ launcher: { /** Capture the discovery launch request and return a fake credential-isolating adapter lease. */
    async launch(input) {
      launched.push(input); return { baseUrl: "http://127.0.0.1:44000/v1", routeToken, processId: 123, /** Count closure of the fake discovery adapter lease. */
      async close() { closed++; } };
    } }, fetch: async (url, init) => { requests.push({ url, init }); return Response.json({ data: [{ id: "model" }] }); } });
    await discovery.discover({ baseUrl: "https://models.example/v1", profileId: "profile:1", credential });
    assert.equal(closed, 1); assert.equal(launched[0].credential.credentialRef, credential.credentialRef);
    assert.equal(launched[0].baseUrl, "https://models.example/v1"); assert.equal(launched[0].upstreamModelId, undefined);
    assert.ok(requests.every(({ url, init }) => url.startsWith("http://127.0.0.1:44000/") && init.headers.Authorization === `Bearer ${routeToken}`));
    let brokerRequest;
    const launcher = new NativeProviderAdapterLauncher({ broker: { port: 4321, token: "42".repeat(32), instanceId: "broker-1" },
      adapterExecutable: process.execPath, now: () => 1_800_000_000_000,
      request: async input => { brokerRequest = input; return { status: "ok", processId: 123,
        adapterReady: JSON.stringify({ protocolVersion: "orchestra.provider-adapter.v1", provider: "custom", model: model.id, port: 44000 }) }; } });
    await launcher.launch({ provider: "custom", baseUrl: "https://models.example/v1", upstreamModelId: upstream, modelId: model.id,
      credential: { ...credential, providerProfileId: "profile:1" },
      authority: { tenantId: "local", projectId: "p", runId: "r", attemptId: "a", operationId: "o", dispatchFence: "f" } });
    assert.equal(brokerRequest.signedLease.lease.audience, "https://models.example/v1/chat/completions");
    assert.ok(brokerRequest.arguments.includes(`--upstream-model=${upstream}`));
    assert.equal(brokerRequest.arguments.some(value => value.includes("credential:opaque")), false);
  });

  await assertContractCase("FR-RUNTIME-009/NFR-SEC-001: leased discovery distinguishes local proxy auth from upstream auth without surfacing bodies", async () => {
    const privateKey = "fixture-key-must-stay-private";
    const credential = { credentialRef: "credential:opaque", vaultVersion: 2, profileRevision: 3 };
    for (const [leased, status, body, expected] of [
      [true, 401, JSON.stringify({ error: { code: "PROVIDER_PROXY_UNAUTHORIZED", message: privateKey + routeToken } }), "CUSTOM_MODEL_PROXY_UNAUTHORIZED"],
      [true, 401, JSON.stringify({ error: { code: "CUSTOM_MODEL_HTTP_401", message: privateKey + routeToken } }), "CUSTOM_MODEL_HTTP_401"],
      [true, 403, JSON.stringify({ error: { code: "PROVIDER_PROXY_UNAUTHORIZED", message: privateKey } }), "CUSTOM_MODEL_HTTP_403"],
      [false, 401, JSON.stringify({ error: { code: "PROVIDER_PROXY_UNAUTHORIZED", message: privateKey } }), "CUSTOM_MODEL_HTTP_401"],
      [true, 401, privateKey + routeToken, "CUSTOM_MODEL_HTTP_401"],
      [true, 401, JSON.stringify({ error: { code: "PROVIDER_PROXY_UNAUTHORIZED_EXTRA", message: privateKey } }), "CUSTOM_MODEL_HTTP_401"],
      [true, 401, JSON.stringify({ error: null }), "CUSTOM_MODEL_HTTP_401"],
      [true, 401, "", "CUSTOM_MODEL_HTTP_401"],
      [true, 503, privateKey + routeToken, "CUSTOM_MODEL_HTTP_503"],
    ]) {
      let closed = 0;
      const response = new Response(body, { status, headers: { "content-type": "application/json" } });
      const discovery = new CustomModelDiscovery({
        launcher: { async launch() { return { baseUrl: "http://127.0.0.1:44000/v1", routeToken, processId: 123, async close() { closed++; } }; } },
        fetch: async (_url, init) => {
          assert.equal(init.headers.Authorization, leased ? `Bearer ${routeToken}` : undefined);
          return response;
        },
      });
      await assert.rejects(discovery.discover({ baseUrl: "https://models.example/v1", profileId: "profile:1", kind: "api",
        ...(leased ? { credential } : {}) }), error => {
        assert.equal(error.message, expected);
        assert.ok(!String(error.stack).includes(privateKey) && !String(error.stack).includes(routeToken));
        return true;
      });
      assert.equal(closed, leased ? 1 : 0, "every acquired route closes on authentication and malformed-body failures");
      assert.equal(response.body.locked, false);
    }
    let pulled = 0, cancelled = false, closed = 0;
    const response = new Response(new ReadableStream({
      pull(controller) { pulled++; controller.enqueue(new Uint8Array(2048).fill(32)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { status: 401 });
    const oversized = new CustomModelDiscovery({
      launcher: { async launch() { return { baseUrl: "http://127.0.0.1:44000/v1", routeToken, processId: 123, async close() { closed++; } }; } },
      fetch: async () => response,
    });
    await assert.rejects(oversized.discover({ baseUrl: "https://models.example/v1", profileId: "profile:1", kind: "api", credential }),
      { message: "CUSTOM_MODEL_HTTP_401" });
    assert.equal(cancelled, true); assert.ok(pulled <= 3, "stop reading at the 4 KiB owned error-envelope bound");
    assert.equal(response.body.locked, false); assert.equal(closed, 1);
    let failedClosed = 0;
    const failed = new CustomModelDiscovery({
      launcher: { async launch() { return { baseUrl: "http://127.0.0.1:44000/v1", routeToken, processId: 123, async close() { failedClosed++; } }; } },
      fetch: async () => { throw new Error(privateKey + routeToken); },
    });
    await assert.rejects(failed.discover({ baseUrl: "https://models.example/v1", profileId: "profile:1", kind: "api", credential }),
      { message: "CUSTOM_MODEL_DISCOVERY_FAILED" });
    assert.equal(failedClosed, 1, "network failure also releases the acquired route");
  });

  await assertContractCase("NFR-SEC-001: a native credential adapter rejects normalized empty stdin while direct keyless servers remain supported", () => {
    const runner = new URL("../../../../dist/infrastructure/runtime/custom-model-adapter.js", import.meta.url).href;
    const script = `import { runCustomModelAdapter } from ${JSON.stringify(runner)};
try { await runCustomModelAdapter("verify", { baseUrl: "http://127.0.0.1:8080/v1" }); }
catch (error) { process.stderr.write(error.message); process.exitCode = 1; }`;
    for (const input of ["", " \t\r\n "]) {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", script],
        { input, encoding: "utf8", env: { ...process.env, ORCHESTRA_ADAPTER_INSTANCE_ID: routeToken }, timeout: 2000 });
      assert.equal(result.status, 1, "a keyed native lease must fail before starting a keyless listener");
      assert.equal(result.stdout, ""); assert.equal(result.stderr, "CUSTOM_MODEL_KEY_INVALID");
    }
  });

  await assertContractCase("UI-157/FR-RUNTIME-002: custom connections replay, fence refresh and preserve saved work on discovery failure", async () => {
    const events = new FakeEventStore(), discovery = new FakeCustomModelDiscovery([[model], [model], new Error("CUSTOM_MODEL_HTTP_503")]);
    let serial = 0;
    const dependencies = { events, customModels: discovery, drivers: new FakeProviderAuthDriverRegistry({ drivers: [driver] }),
      readiness: { snapshot: () => [{ runtimeKind: "custom-api", displayName: "Local", state: "available", reason: "authenticated" }],
        /** Return the fixture readiness snapshot without probing a live runtime. */
        async refresh() { return this.snapshot(); } }, clock: { now: () => now },
      eventIds: { nextId: () => `event:${++serial}` }, digest: value => createHash("sha256").update(value, "utf8").digest("hex"), profileIds: { nextId: () => `profile:${++serial}` },
      sessionIds: { nextId: () => `session:${++serial}` }, referenceCount: async () => 0 };
    const service = new ProviderAccountService(dependencies);
    const input = { ...command(0, "connect"), url: "http://127.0.0.1:8080" };
    const first = await service.connectCustomModel(input, authority);
    const duplicate = await service.connectCustomModel(input, authority);
    assert.deepEqual(duplicate.profile, first.profile); assert.equal(duplicate.append.status, "deduplicated");
    assert.equal(discovery.calls.length, 1);
    const recovered = new ProviderAccountService(dependencies);
    /** Return the fixture account projection for settings responses. */
    const projection = await recovered.projection(authority, { cachedOnly: true });
    assert.equal(discovery.calls.length, 1); assert.equal(projection.profiles[0].customEndpoint.models[0].upstreamId, upstream);
    const binding = await recovered.customModelBinding(first.profile.id, model.id, authority);
    assert.equal(binding.baseUrl, "http://127.0.0.1:8080/v1"); assert.equal(binding.credential, undefined);
    assert.equal(await recovered.customModelBinding("other-profile", model.id, authority), undefined);
    /** Return the fixture readiness snapshot without probing a live runtime. */
    const refresh = await recovered.refreshCustomModel(profileCommand(first, "refresh"), authority);
    assert.equal(refresh.profile.revision, 2);
    await assert.rejects(recovered.refreshCustomModel(profileCommand(first, "stale"), authority), /version/i);
    await assert.rejects(recovered.refreshCustomModel(profileCommand(refresh, "offline"), authority), /CUSTOM_MODEL_HTTP_503/);
    assert.deepEqual((await recovered.load(authority)).profiles[0].customEndpoint, refresh.profile.customEndpoint);
    assert.equal((await recovered.projection(authority, { cachedOnly: true })).runtimes.find(runtime => runtime.runtimeKind === "custom-api").models[0].providerProfileId, first.profile.id);
  });

  await assertContractCase("ADR-411/UI-157: an API account keeps its name and kind across refreshes and names its models with it", async () => {
    const apiModel = { ...model, id: `custom-${"b".repeat(48)}`, upstreamId: "llama-3.3-70b-versatile", label: "llama-3.3-70b-versatile" };
    const discovery = new FakeCustomModelDiscovery([{ models: [apiModel], omittedModels: 2 }, [apiModel], [model], [apiModel]]);
    let serial = 0;
    const service = new ProviderAccountService({ events: new FakeEventStore(), customModels: discovery,
      drivers: new FakeProviderAuthDriverRegistry({ drivers: [driver] }),
      readiness: { snapshot: () => [{ runtimeKind: "custom-api", displayName: "Local", state: "available", reason: "authenticated" }],
        /** Return the fixture readiness snapshot without probing a live runtime. */
        async refresh() { return this.snapshot(); } }, clock: { now: () => now },
      eventIds: { nextId: () => `event:${++serial}` }, digest: value => createHash("sha256").update(value, "utf8").digest("hex"),
      profileIds: { nextId: () => `profile:${++serial}` }, sessionIds: { nextId: () => `session:${++serial}` }, referenceCount: async () => 0 });
    const credential = { credentialRef: "credential:api-key", vaultVersion: 1 };
    const connected = await service.connectCustomModel({ ...command(0, "api"), url: "https://api.groq.com/openai/v1", ...credential,
      label: "  Groq personal ", kind: "api" }, authority);
    assert.equal(connected.profile.label, "Groq personal");
    assert.equal(connected.profile.authenticationMethod, "apiKey");
    assert.deepEqual([connected.profile.customEndpoint.kind, connected.profile.customEndpoint.omittedModels], ["api", 2]);
    assert.equal(discovery.calls[0].kind, "api"); assert.equal(discovery.calls[0].credential.credentialRef, credential.credentialRef);
    const refreshed = await service.refreshCustomModel(profileCommand(connected, "api-refresh"), authority);
    assert.equal(refreshed.profile.label, "Groq personal"); assert.equal(refreshed.profile.customEndpoint.kind, "api");
    assert.equal(refreshed.profile.customEndpoint.omittedModels, undefined); assert.equal(discovery.calls[1].kind, "api");
    const local = await service.connectCustomModel({ ...command(refreshed.registry.version, "local"), url: "http://127.0.0.1:8080" }, authority);
    assert.equal(local.profile.label, model.label); assert.equal(local.profile.customEndpoint.kind, undefined);
    assert.equal(discovery.calls[2].kind, undefined);
    const picker = (await service.projection(authority, { cachedOnly: true })).runtimes.find(runtime => runtime.runtimeKind === "custom-api").models;
    assert.equal(picker.find(({ providerProfileId }) => providerProfileId === connected.profile.id).label, "llama-3.3-70b-versatile · Groq personal");
    assert.equal(picker.find(({ providerProfileId }) => providerProfileId === local.profile.id).label, `${model.label} · 127.0.0.1:8080`);
    // NFR-SEC-001: an API account's key travels over HTTPS unless the API runs on this machine or the local network.
    await assert.rejects(service.connectCustomModel({ ...command(local.registry.version, "plain-http"), url: "http://api.example.test/v1",
      ...credential, label: "Plain", kind: "api" }, authority), /CUSTOM_MODEL_URL_INVALID/);
    const lan = await service.connectCustomModel({ ...command(local.registry.version, "lan"), url: "http://192.168.1.20:4000/v1",
      ...credential, label: "LAN gateway", kind: "api" }, authority);
    assert.equal(lan.profile.customEndpoint.kind, "api");
    // ADR-415: each endpoint says where it runs, from its base URL; the saved record carries no location.
    const located = new Map((await service.projection(authority, { cachedOnly: true })).profiles
      .map(profile => [profile.id, profile.customEndpoint?.location]));
    assert.deepEqual([located.get(connected.profile.id), located.get(local.profile.id), located.get(lan.profile.id)],
      ["remote", "thisMachine", "localNetwork"]);
    assert.equal(lan.profile.customEndpoint.location, undefined, "where an endpoint runs is projected, never stored");
    for (const [key, invalid] of [["no-key", { kind: "api", label: "No key" }], ["no-name", { kind: "api", ...credential }],
      ["control", { kind: "api", ...credential, label: "bad\nname" }], ["blank", { kind: "api", ...credential, label: "   " }],
      ["name-without-kind", { ...credential, label: "Named server" }]]) {
      await assert.rejects(service.connectCustomModel({ ...command(lan.registry.version, key), url: "https://api.groq.com/openai/v1", ...invalid }, authority),
        /CUSTOM_MODEL_ACCOUNT_INVALID/);
    }
    assert.equal(discovery.calls.length, 4);
  });

  await assertContractCase("NFR-SEC-001/UI-157: custom settings routes require a human and reject plaintext credentials", async () => {
    for (const [method, permitted, expected] of [["localSession", true, 201], ["localSession", false, 403], ["agentRuntime", true, 403]]) {
      const received = [];
      /** Return the fixture account projection for settings responses. */
      const projection = { id: "accounts", tenantId: "local", subjectId: "user", version: 1, profiles: [], drivers: [], launchability: [] };
      const server = await buildHttpServer({ authenticator: { /** Return the selected fixture authentication method to exercise human and agent route access. */
      async authenticate() { return { status: "authenticated", subject: { tenantId: "local", subjectId: "user", method } }; } },
        requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
        /** Mount provider settings with a recording service stub and the selected authorization result. */
        registerRoutes(server) { registerProviderAccountRoutes(server, {
          service: { /** Record the accepted connection command without performing discovery. */
          async connectCustomModel(input) { received.push(input); }, /** Record the accepted refresh command without changing a real provider. */
          async refreshCustomModel(input) { received.push(input); }, /** Return the fixture account projection for settings responses. */
          async projection() { return projection; } },
          fingerprint: value => createHash("sha256").update(value).digest("hex"), authorizer: { authorize: () => permitted },
        }); } });
      try {
        const payload = { expectedVersion: 0, idempotencyKey: "new-connection", url: "http://127.0.0.1:8080" };
        const response = await server.inject({ method: "POST", url: "/settings/provider-accounts/custom", payload });
        assert.equal(response.statusCode, expected);
        assert.equal(received.length, expected === 201 ? 1 : 0);
        /** Return the fixture readiness snapshot without probing a live runtime. */
        const refresh = await server.inject({ method: "POST", url: "/settings/provider-accounts/profile:1/custom/refresh",
          payload: { expectedVersion: 1, expectedProfileRevision: 1, idempotencyKey: "refresh" } });
        assert.equal(refresh.statusCode, expected === 201 ? 200 : expected);
        if (expected === 201) {
          assert.equal((await server.inject({ method: "POST", url: "/settings/provider-accounts/custom",
            payload: { ...payload, apiKey: "plaintext-must-not-pass" } })).statusCode, 400);
          // ADR-411: an API account adds a bounded name and the `api` kind, nothing else.
          const account = { ...payload, idempotencyKey: "api-account", url: "https://api.groq.com/openai/v1",
            credentialRef: "credential:api-key", vaultVersion: 1, label: "Groq personal", kind: "api" };
          assert.equal((await server.inject({ method: "POST", url: "/settings/provider-accounts/custom", payload: account })).statusCode, 201);
          assert.deepEqual([received.at(-1).label, received.at(-1).kind], ["Groq personal", "api"]);
          for (const invalid of [{ kind: "local" }, { kind: true }, { label: "bad\nname" }, { label: "" }, { label: "x".repeat(129) }]) {
            assert.equal((await server.inject({ method: "POST", url: "/settings/provider-accounts/custom",
              payload: { ...account, ...invalid } })).statusCode, 400);
          }
        }
      } finally { await server.close(); }
    }
  });
}

/** Exercise the real bounded adapter with exact positive and untrusted/other-model negative envelopes. */
export async function verifyReasoningHistoryContract(t) {
  const canary = "fixture-private-reasoning-history-body";
  const request = { model: model.id, messages: [{ role: "user", content: "continue saved work" }],
    tools: [{ type: "function", function: { name: "fixture_tool", parameters: { type: "object" } } }] };
  const missing = param => ({ error: { type: "invalid_request_error", code: "missing_required_parameter", param, message: canary } });
  for (const upstreamModelId of ["Beam-1.0-501B-A23B", "other-model"]) {
    let response, calls = 0;
    const lease = await startCustomModelAdapter({ baseUrl: "https://api.example.test/openai/v1", modelId: model.id,
      upstreamModelId, routeToken, apiKey: canary, fetchImpl: async (_url, init) => {
        calls++;
        if (init.body !== undefined) assert.deepEqual(JSON.parse(init.body), { ...request, model: upstreamModelId },
          "classification cannot inject reasoning or rewrite completed tool history");
        return response;
      } });
    t.after(() => lease.close());
    const variants = [
      [missing("messages[1].reasoning_content"), true],
      [missing("messages[999999].reasoning_content"), true],
      [missing("messages.reasoning_content"), true],
      [missing("messages[1].content"), false],
      [missing("messages[1].tool_calls"), false],
      [missing("reasoning_content"), false],
      [missing("messages[1000000].reasoning_content"), false],
      [missing("messages[01].reasoning_content"), false],
      [missing("messages[1].reasoning_content.private"), false],
      [{ error: { ...missing("messages[1].reasoning_content").error, code: "invalid_value" } }, false],
      [{ error: { ...missing("messages[1].reasoning_content").error, type: "untrusted_error" } }, false],
      [{ error: { ...missing("messages[1].reasoning_content").error, code: "unknown", message: "CUSTOM_MODEL_REASONING_HISTORY_INVALID" } }, false],
    ];
    for (const [body, matches] of variants) {
      response = Response.json(body, { status: 400, headers: { "x-should-retry": "true" } });
      const before = calls;
      const result = await fetch(`${lease.baseUrl}/chat/completions`, { method: "POST",
        headers: { Authorization: `Bearer ${routeToken}`, "Content-Type": "application/json" }, body: JSON.stringify(request) });
      assert.equal(result.status, 400);
      const text = await result.text();
      const code = matches && upstreamModelId === "Beam-1.0-501B-A23B"
        ? "CUSTOM_MODEL_REASONING_HISTORY_INVALID" : "CUSTOM_MODEL_HTTP_400";
      assert.equal(JSON.parse(text).error.code, code);
      assert.ok(!text.includes(canary) && !text.includes(routeToken), "only closed labels leave native custody");
      if (matches) assert.equal(result.headers.get("x-orchestra-provider-retryable"), "false",
        "a provider retry hint cannot replay a recognized missing-history rejection");
      assert.equal(calls, before + 1, "each admitted request reaches the upstream exactly once");
    }
    response = Response.json(missing("messages[1].reasoning_content"), { status: 400 });
    const catalog = await fetch(`${lease.baseUrl}/models`, { headers: { Authorization: `Bearer ${routeToken}` } });
    assert.equal((await catalog.json()).error.code, "CUSTOM_MODEL_HTTP_400", "catalog failure cannot invalidate conversation history");
    await lease.close();
  }
}

/** P10CUSTOMERROR-01: exercise the real proxy boundary with synthetic rejections, never a provider or credential. */
async function verifySafeRejectionDetails(t) {
  const canary = "fixture-private-provider-body-and-key";
  const sent = [];
  let upstreamResponse;
  const lease = await startCustomModelAdapter({ baseUrl: "https://api.example.test/openai/v1", modelId: model.id,
    upstreamModelId: upstream, routeToken, apiKey: canary,
    fetchImpl: async (_url, init) => { sent.push(init); return upstreamResponse; } });
  t.after(() => lease.close());
  const request = { model: model.id, messages: [{ role: "user", content: "fixture-request-must-stay-unchanged" }],
    tools: [{ type: "function", function: { name: "fixture_tool", parameters: { type: "object" } } }], reasoning_effort: "high" };
  const send = async response => {
    upstreamResponse = response;
    const result = await fetch(`${lease.baseUrl}/chat/completions`, { method: "POST",
      headers: { Authorization: `Bearer ${routeToken}`, "Content-Type": "application/json" }, body: JSON.stringify(request) });
    assert.equal(result.status, 400);
    const text = await result.text();
    assert.ok(!text.includes(canary) && !text.includes(routeToken), "no provider prose, key, or local token escapes");
    assert.equal(JSON.parse(text).error.code, "CUSTOM_MODEL_HTTP_400");
    assert.equal(result.headers.get("x-orchestra-provider-retryable"),
      JSON.parse(text).error.message === "CUSTOM_MODEL_HTTP_400" && response.headers.get("x-should-retry") !== "false" ? "true" : "false",
      "the adapter emits only its fixed retry classification, never upstream prose");
    assert.deepEqual(JSON.parse(sent.at(-1).body), { ...request, model: upstream }, "only the pre-existing exact model translation changes request bytes");
    assert.equal(response.body.locked, false);
    return JSON.parse(text).error.message;
  };
  for (const [code, expected] of [
    ["invalid_json", "invalid request JSON"], ["invalid_type", "field's type"],
    ["missing_required_parameter", "missing required request field"], ["invalid_value", "value or message order"],
    ["context_length_exceeded", "exceeds its context window"], ["unsupported_value", "unsupported request value"],
    ["unsupported_parameter", "unsupported request parameter"],
  ]) {
    const message = await send(Response.json({ error: { code, type: "invalid_request_error", param: "reasoning_effort", message: canary,
      details: { prompt: canary, authorization: canary } } }, { status: 400 }));
    assert.ok(message.includes(expected)); assert.ok(message.endsWith("Field: reasoning_effort."));
  }
  for (const [param, expected] of [["messages[1].reasoning_content", "messages.reasoning_content"],
    ["tools[12].function.name", "tools.function.name"], ["stream_options.include_usage", "stream_options.include_usage"]]) {
    const message = await send(Response.json({ error: { code: "invalid_value", param, message: canary } }, { status: 400 }));
    assert.ok(message.endsWith(`Field: ${expected}.`)); assert.ok(!message.includes("["), "indexed paths project fixed classes only");
  }
  const typeOnly = await send(Response.json({ error: { type: "invalid_request_error", code: null, param: "temperature" } }, { status: 400 }));
  assert.ok(typeOnly.includes("rejected the request as invalid"));
  for (const param of [canary, "messages[1]." + canary, "messages[1234567].content", "tools[0].function.name." + canary, { name: "temperature" }]) {
    const message = await send(Response.json({ error: { code: "invalid_value", param, message: canary } }, { status: 400 }));
    assert.ok(!message.includes("Field:"), "unknown parameter paths never become public facts");
  }
  for (const body of [null, [], { error: null }, { error: [] }, { error: { code: canary, type: "invalid_request_error" } },
    { error: { code: "unsupported_parameter", type: canary } }, { error: { code: 400, param: "temperature" } },
    { error: { message: canary, param: "temperature" } }, { error: { code: "toString" } }]) {
    assert.equal(await send(Response.json(body, { status: 400 })), "CUSTOM_MODEL_HTTP_400");
  }
  for (const response of [new Response(canary, { status: 400 }),
    new Response("not-json-" + canary, { status: 400, headers: { "content-type": "application/json" } }),
    new Response(new Uint8Array([0xc3, 0x28]), { status: 400, headers: { "content-type": "application/json" } })]) {
    assert.equal(await send(response), "CUSTOM_MODEL_HTTP_400");
  }
  const valid = JSON.stringify({ error: { code: "invalid_value", param: "temperature", message: canary } });
  assert.ok((await send(new Response(valid.padEnd(8192), { status: 400, headers: { "content-type": "application/json" } })))
    .endsWith("Field: temperature."));
  let cancelled = 0, pulled = 0;
  const oversized = new Response(new ReadableStream({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(4096).fill(32)); },
    cancel() { cancelled++; return Promise.reject(new Error(canary)); } }, { highWaterMark: 0 }),
  { status: 400, headers: { "content-type": "application/json", "content-length": "1" } });
  assert.equal(await send(oversized), "CUSTOM_MODEL_HTTP_400");
  assert.equal(cancelled, 1); assert.ok(pulled <= 3, "actual bytes stop reads even when content-length lies");
  assert.equal(await send(Response.json({ error: { message: canary } }, { status: 400, headers: { "x-should-retry": "false" } })), "CUSTOM_MODEL_HTTP_400");
  assert.equal(sent.length, 31, "the adapter performs exactly one upstream request per explicit test request");
  await lease.close();

  // A deferred stream and injected deadline prove bounded cleanup without wall-clock sleeps.
  for (const cancellation of ["pending", "rejected"]) {
    let expire, scheduled = 0, stopped = 0, cancelled = 0, controller;
    const response = new Response(new ReadableStream({ start(value) { controller = value; },
      cancel() { cancelled++; return cancellation === "pending" ? new Promise(() => {}) : Promise.reject(new Error(canary)); } }, { highWaterMark: 0 }),
    { status: 400, headers: { "content-type": "application/json" } });
    const result = customModelRejectionMessage(response, (callback, milliseconds) => {
      assert.equal(milliseconds, 1000); expire = callback; scheduled++; return () => { stopped++; };
    });
    controller.enqueue(new TextEncoder().encode('{"error":'));
    await Promise.resolve();
    assert.equal(scheduled, 1, "partial input never resets the one absolute deadline");
    expire();
    assert.equal(await result, undefined);
    assert.equal(cancelled, 1); assert.equal(stopped, 1); assert.equal(response.body.locked, false);
  }
}
