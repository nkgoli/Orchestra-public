/** Checks OpenRouter discovery and local adapter routing preserve selected models and reported provider metadata. */

import assert from "node:assert/strict";
import { openRouterFailureMessage } from "../../../../../integrations/acp/runtime-host/turn-result.js";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenRouterModelCatalog, runOpenRouterProviderAdapter, NativeProviderAdapterLauncher, createOpenRouterApiProfile,
  OpenRouterImageClient, saveGeneratedImage, generateImageOnce, decodeOpenRouterImage } from "../../../../dist/infrastructure/runtime/index.js";
import { FakeOpenRouterFetch } from "../../../../../testkit/src/openrouter-fixture.mjs";
import { createOpenCodeConfig } from "../../../../../integrations/acp/runtime-host/open-code-config.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercises catalog paging, key verification, authenticated streaming, provider errors, and exact primary/auxiliary model configuration. */
export async function verifyContract() {
  await assertContractCase("UI-157/FR-RUNTIME-006: ranked pages preserve provider order, exact IDs and reported prices without affecting execution inventory", async () => {
    const fixture = new FakeOpenRouterFetch();
    fixture.models = Array.from({ length: 45 }, (_, i) => ({ id: `maker/model-${i}`, name: `Model ${i}`, context_length: 32768,
      pricing: { prompt: "0.0000025", completion: "0" }, supported_parameters: ["tools", "reasoning", "structured_outputs"],
      architecture: { input_modalities: ["text", "image"] }, benchmarks: { artificial_analysis: { intelligence_index: 53.4, coding_index: 81.6, agentic_index: 58 } } }));
    const catalog = new OpenRouterModelCatalog(fixture.fetch);
    await catalog.refresh();
    const query = { sort: "coding-high-to-low", capability: "tools", query: "model / exact", offset: 0 };
    const page = await catalog.browse(query);
    assert.equal(page.models.length, 20); assert.equal(page.totalCount, 45); assert.equal(page.nextOffset, 20);
    assert.deepEqual(page.models[0], { id: "maker/model-0", label: "Model 0", contextWindowTokens: 32768,
      inputUsdPerMillion: 2.5, outputUsdPerMillion: 0, intelligenceIndex: 53.4, codingIndex: 81.6, agenticIndex: 58,
      capabilities: ["tools", "reasoning", "structured_outputs", "vision"] });
    const request = fixture.calls[1]; const url = new URL(request.url);
    assert.equal(url.origin, "https://openrouter.ai"); assert.equal(url.searchParams.get("limit"), "20");
    assert.equal(url.searchParams.get("sort"), query.sort); assert.equal(url.searchParams.get("q"), query.query);
    assert.equal(url.searchParams.get("supported_parameters"), "tools"); assert.equal(request.init.headers.Authorization, undefined);
    const more = await catalog.browse({ ...query, offset: 20, capability: "vision" });
    assert.equal(more.models[0].id, "maker/model-20"); assert.equal(more.nextOffset, 40);
    assert.equal(new URL(fixture.calls[2].url).searchParams.get("input_modalities"), "image");
    const last = await catalog.browse({ ...query, offset: 40 });
    assert.equal(last.models.length, 5); assert.equal(last.nextOffset, undefined);
    assert.equal((await catalog.model("maker/model-44")).id, "maker/model-44");
    fixture.models = [{ id: "maker/unknown", pricing: { prompt: "-1", completion: "unknown" } }];
    const unknown = (await catalog.browse(query)).models[0];
    assert.equal(unknown.inputUsdPerMillion, undefined); assert.equal(unknown.intelligenceIndex, undefined);
    fixture.status = 429; await assert.rejects(catalog.browse(query), /HTTP_429/);
    const broken = new OpenRouterModelCatalog(async () => Response.json({ data: Array(21).fill({ id: "maker/x" }), total_count: 21 }));
    await assert.rejects(broken.browse(query), /CATALOG_INVALID/);
  });
  await assertContractCase("FR-RUNTIME-002/009: all OpenRouter models remain selectable without quality or tool certifications", async () => {
    const fixture = new FakeOpenRouterFetch();
    fixture.models = Array.from({ length: 300 }, (_, index) => ({ ...fixture.models[0], id: `maker/model-${index}:free` }));
    fixture.models.push({ id: "~maker/moving-latest", name: "Moving alias", context_length: 16384 });
    const catalog = new OpenRouterModelCatalog(fixture.fetch);
    const models = await catalog.refresh();
    assert.equal(models.length, 301);
    assert.equal(models[300].id, "~maker/moving-latest");
    assert.equal(models[0].contextWindowTokens, 32768);
    assert.equal(models[0].maxOutputTokens, 4096);
    assert.equal(models[0].imageInput, false);
    assert.equal(models[0].imageOutput, false);
    assert.equal("host" in models[0], false);
    assert.equal("availability" in models[0], false);
    assert.equal(fixture.calls[0].init.headers.Authorization, undefined);
    assert.equal((await catalog.model("maker/model-7:free")).id, "maker/model-7:free");
    assert.equal(fixture.calls.length, 1);
    const visionFixture = new FakeOpenRouterFetch();
    visionFixture.models = [{ ...visionFixture.models[0], id: "maker/vision", architecture: { input_modalities: ["text", "image"] } }];
    const vision = (await new OpenRouterModelCatalog(visionFixture.fetch).refresh())[0];
    assert.equal(vision.imageInput, true);
    const imageFixture = new FakeOpenRouterFetch();
    imageFixture.models = [{ ...imageFixture.models[0], id: "maker/image", architecture: { output_modalities: ["image"] } }];
    const imageCatalog = new OpenRouterModelCatalog(imageFixture.fetch);
    assert.equal(await imageCatalog.supportsImageOutput("maker/image"), true);
    assert.equal(await imageCatalog.supportsImageOutput("maker/text"), false);
    fixture.status = 503;
    await assert.rejects(catalog.refresh(), /OPENROUTER_MODEL_DISCOVERY_HTTP_503/);
    assert.equal((await catalog.model("maker/model-7:free")).id, "maker/model-7:free");
  });
  await assertContractCase("FR-RUNTIME-005/009: secure connection verifies authentication without an inference or benchmark", async () => {
    const fixture = new FakeOpenRouterFetch();
    await runOpenRouterProviderAdapter("verify", { stdin: keyInput(), fetchImpl: fixture.fetch });
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.calls[0].url, "https://openrouter.ai/api/v1/key");
    assert.equal(fixture.calls[0].init.body, undefined);
    fixture.status = 401;
    await assert.rejects(runOpenRouterProviderAdapter("verify", { stdin: keyInput(), fetchImpl: fixture.fetch }), /HTTP_401/);
  });
  await assertContractCase("REQ-1/FR-RUNTIME-005: usage adapter exposes only the authenticated key route", async () => {
    const fixture = new FakeOpenRouterFetch();
    const ready = Promise.withResolvers();
    const token = "provider-adapter-00000000-0000-4000-8000-000000000002";
    const adapter = runOpenRouterProviderAdapter("serve", { stdin: keyInput(), fetchImpl: fixture.fetch, purpose: "usage", modelId: "usage", adapterInstanceId: token,
      stdout: { write(value) { ready.resolve(JSON.parse(String(value))); return true; } } });
    adapter.catch(ready.reject);
    const { port } = await ready.promise;
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: `Bearer ${token}` };
    try {
      const key = await fetch(`${base}/v1/key`, { headers });
      assert.equal(key.status, 200);
      assert.equal(new URL(fixture.calls[0].url).pathname, "/api/v1/key");
      assert.equal(fixture.calls[0].init.headers.Authorization, "Bearer fixture-openrouter-key");
      const completion = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: "{}" });
      assert.equal(completion.status, 404);
      assert.equal(fixture.calls.length, 1);
    } finally { await fetch(`${base}/shutdown`, { method: "POST", headers }); await adapter; }
  });
  await assertContractCase("FR-RUNTIME-003/005/009: exact model proxy preserves streaming and actual errors and rejects substitutions", async () => {
    const fixture = new FakeOpenRouterFetch();
    const ready = Promise.withResolvers();
    const token = "provider-adapter-00000000-0000-4000-8000-000000000001";
    const adapter = runOpenRouterProviderAdapter("serve", { stdin: keyInput(), fetchImpl: fixture.fetch, modelId: "maker/model:free", adapterInstanceId: token,
      stdout: { /** Resolves readiness when the adapter announces its local listening port. */
      write(value) { ready.resolve(JSON.parse(String(value))); return true; } } });
    adapter.catch(ready.reject);
    const { port } = await ready.promise;
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const payload = { model: "maker/model:free", messages: [{ role: "user", content: "Test" }], stream: true, tools: [{ type: "function", function: { name: "inspect", parameters: { type: "object" } } }] };
    try {
      assert.equal((await fetch(`${base}/v1/chat/completions`, { method: "POST", body: JSON.stringify(payload) })).status, 401);
      const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify(payload) });
      assert.equal(await response.text(), fixture.completion);
      assert.deepEqual(JSON.parse(fixture.calls[0].init.body), payload);
      assert.equal(fixture.calls[0].init.headers.Authorization, "Bearer fixture-openrouter-key");
      assert.equal("provider" in JSON.parse(fixture.calls[0].init.body), false);
      assert.equal((await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify({ ...payload, model: "maker/substitute" }) })).status, 400);
      assert.equal(fixture.calls.length, 1);
      for (const [status, message] of [[402, "Insufficient credits"], [429, "Rate limit exceeded"], [400, "Model does not support tool use"]]) {
        fixture.status = status; fixture.completion = JSON.stringify({ error: { code: status, message } });
        const result = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify(payload) });
        assert.equal(result.status, status); assert.equal(await result.text(), fixture.completion);
      }
    } finally { await fetch(`${base}/shutdown`, { method: "POST", headers }); await adapter; }
  });
  await assertContractCase("FR-RUNTIME-005/009: OpenCode uses the selected ID for primary and auxiliary requests with no routing overrides", async () => {
    assert.equal(openRouterFailureMessage({ message: "402: Insufficient credits" }), "402: Insufficient credits");
    assert.equal(openRouterFailureMessage({ message: "key sk-or-example and Bearer fixture-token" }), "key [redacted] and Bearer [redacted]");
    assert.equal(openRouterFailureMessage({}), undefined);
    assert.equal(openRouterFailureMessage({ message: "x".repeat(5000) }).length, 3900);
    const config = createOpenCodeConfig({ provider: "openrouter", model: "~maker/model:free", baseUrl: "http://127.0.0.1:5544/v1", contextWindowTokens: 32768, maxOutputTokens: 4096,
      routeToken: "provider-adapter-00000000-0000-4000-8000-000000000001" });
    assert.equal(config.model, "openrouter/~maker/model:free");
    assert.equal(config.agents.title.model, config.model);
    assert.equal(config.providers.openrouter.models["~maker/model:free"].body, undefined);
    assert.equal(permissionEffect(config, "external_directory"), "deny");
    assert.equal(config.providers.openrouter.models["~maker/model:free"].limit.output, 4096);
    const profile = createOpenRouterApiProfile({ program: "opencode", packageOrBinaryVersion: "fixture", configurationDigest: "fixture" });
    assert.equal(profile.withConfiguredModel("~maker/model:free").target.configuredModel, "~maker/model:free");
    let request;
    const launcher = new NativeProviderAdapterLauncher({ broker: { port: 4321, token: "11".repeat(32), instanceId: "fixture" }, adapterExecutable: process.execPath,
      now: () => 1800000000000, request: async (value) => { request = value; return { status: "ok", processId: 22,
        adapterReady: JSON.stringify({ protocolVersion: "orchestra.provider-adapter.v1", provider: "openrouter", model: "~maker/model:free", port: 5544 }) }; } });
    await launcher.launch({ provider: "openrouter", modelId: "~maker/model:free", credential: { providerProfileId: "profile:1", credentialRef: "credential:1", vaultVersion: 1, profileRevision: 1 },
      authority: { tenantId: "t", projectId: "p", runId: "r", attemptId: "a", operationId: "o", dispatchFence: "f" } });
    assert.ok(request.arguments.includes("--provider=openrouter"));
    assert.ok(request.arguments.includes("--model=~maker/model:free"));
    assert.equal(request.signedLease.lease.audience, "https://openrouter.ai/api/v1/chat/completions");
  });
  await assertContractCase("P10IMAGEGEN-01/FR-TOOL-003: exact image model stays credential isolated, produces a workspace file, and replays no billable request", async () => {
    const fixture = new FakeOpenRouterFetch();
    const token = "provider-adapter-00000000-0000-4000-8000-000000000003";
    const ready = Promise.withResolvers();
    const adapter = runOpenRouterProviderAdapter("serve", { stdin: keyInput(), fetchImpl: fixture.fetch,
      purpose: "image", modelId: "google/gemini-3.1-flash-image-preview", adapterInstanceId: token,
      stdout: { write(value) { ready.resolve(JSON.parse(String(value))); return true; } } });
    adapter.catch(ready.reject);
    const { port } = await ready.promise;
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const root = await mkdtemp(join(tmpdir(), "orchestra-image-test-"));
    let closed = false;
    const client = new OpenRouterImageClient({ launch: async (input) => {
      assert.equal(input.purpose, "image"); assert.equal(input.modelId, "google/gemini-3.1-flash-image-preview");
      return { baseUrl: `${base}/v1`, routeToken: token, processId: 1, close: async () => { closed = true; } };
    } });
    const credential = { providerProfileId: "profile:1", credentialRef: "credential:1", vaultVersion: 1, profileRevision: 1 };
    const authority = { tenantId: "t", projectId: "p", runId: "r", attemptId: "a", operationId: "image-1", dispatchFence: "f" };
    try {
      assert.equal((await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: "{}" })).status, 404);
      assert.equal((await fetch(`${base}/v1/images`, { method: "POST", headers,
        body: JSON.stringify({ model: "maker/substitute", prompt: "x" }) })).status, 400);
      const request = { dataRoot: root, projectId: "p", attemptId: "a", requestKey: "sprite-1",
        modelId: "google/gemini-3.1-flash-image-preview", prompt: "one pixel sprite",
        generate: async () => saveGeneratedImage(root, await client.generate({ credential, authority,
          modelId: "google/gemini-3.1-flash-image-preview", prompt: "one pixel sprite" })) };
      const first = await generateImageOnce(request);
      assert.equal(closed, true);
      assert.match(first.path, /^generated-images\/image-[0-9a-f-]{36}\.png$/u);
      assert.equal((await readFile(join(root, first.path))).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(fixture.calls.length, 1);
      assert.equal(fixture.calls[0].url, "https://openrouter.ai/api/v1/images");
      assert.equal(fixture.calls[0].init.headers.Authorization, "Bearer fixture-openrouter-key");
      assert.deepEqual(JSON.parse(fixture.calls[0].init.body), { model: request.modelId, prompt: request.prompt });
      assert.deepEqual(await generateImageOnce(request), first);
      assert.equal(fixture.calls.length, 1);
      await assert.rejects(generateImageOnce({ ...request, prompt: "different" }), /IMAGE_REQUEST_KEY_CONFLICT/u);
      let uncertainCalls = 0;
      const uncertain = { ...request, requestKey: "sprite-uncertain", generate: async () => {
        uncertainCalls++; throw new Error("provider response lost after charge");
      } };
      await assert.rejects(generateImageOnce(uncertain), /provider response lost after charge/u);
      await assert.rejects(generateImageOnce(uncertain), /IMAGE_GENERATION_OUTCOME_UNCERTAIN/u);
      assert.equal(uncertainCalls, 1, "an uncertain billable request never runs again under the same key");
      // P10REPAIR-01/ADR-336: a declared type that disagrees with the bytes does not discard the image.
      const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(32, 1)]).toString("base64");
      const relabelled = decodeOpenRouterImage({ data: [{ b64_json: png, media_type: "image/jpeg" }] });
      assert.deepEqual([relabelled.mediaType, relabelled.extension], ["image/png", ".png"]);
      assert.throws(() => decodeOpenRouterImage({ data: [{ b64_json: Buffer.alloc(40, 1).toString("base64") }] }), /IMAGE_FORMAT_UNSUPPORTED/u);
    } finally {
      await fetch(`${base}/shutdown`, { method: "POST", headers }); await adapter;
      await rm(root, { recursive: true, force: true });
    }
  });
}
/** Provides a fake OpenRouter key through the adapter stdin port. */
function keyInput() { const input = new PassThrough(); input.end("fixture-openrouter-key"); return input; }

/** Read the final exact V2 permission rule for the selected action and resource. */
function permissionEffect(config, action, resource = "*") {
  return config.permissions.filter(rule => rule.action === action && rule.resource === resource).at(-1)?.effect;
}
