/** Ollama local and cloud inventory contracts with synthetic HTTP responses and temporary admission metadata. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OLLAMA_LOCAL_POLICY_VERSION,
  OLLAMA_LOCAL_QUALITY_SUITE_ID,
  OLLAMA_OPEN_CODE_HARNESS_VERSION,
  OllamaLocalModelCatalog,
  createLocalModelAgentAdmission,
  observeLocalModelWorkerHardware,
  upsertLocalModelAdmission,
  localModelAdmissionCatalogPath,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify discovery preserves model choices, unknown capabilities and real error causes without requiring benchmarks. */
export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-002/008: startup liveness reads only the bounded local version endpoint", async () => {
    for (const outcome of ["available", "offline", "refused", "starting"]) {
      const calls = [];
      const catalog = new OllamaLocalModelCatalog({ dataRoot: "unused-for-read-only-probe", nodeExecutable: "unused",
        fetch: async input => {
          const url = new URL(input); calls.push([url.origin, url.pathname]);
          if (outcome === "offline") throw new TypeError("fetch failed");
          return outcome === "refused" ? new Response(null, { status: 401 }) : outcome === "starting" ? new Response(null, { status: 503 })
            : new Response(JSON.stringify({ version: "0.40.15" }), { headers: { "content-type": "application/json" } });
        } });
      assert.equal(await catalog.probeServer(), outcome === "available" ? "available" : outcome === "refused" ? "rejected" : "unavailable");
      assert.deepEqual(calls, [["http://127.0.0.1:11434", "/api/version"]]);
      assert.equal(catalog.snapshot().models.length, 0, "a probe neither discovers models nor changes the cached inventory");
    }
  });
  const qualifiedModel = "orchestra-qwen3.6:35b-a3b-16k";
  const unqualifiedModel = "qwen3.6:35b-a3b";
  const parameters = "num_ctx 16384\n";
  const qualifiedDetails = { family: "qwen3", format: "gguf" };
  const observedDetails = { format: "gguf", family: "qwen3" };
  const qualifiedDigest = `sha256:${"a".repeat(64)}`;

  /** Serve fixed version, inventory and metadata responses without contacting Ollama or running inference. */
  async function fakeOllama(input, init) {
    const url = new URL(input);
    if (url.hostname === "ollama.com") return json({ models: [] });
    if (url.pathname === "/api/version") return json({ version: "0.11.4" });
    if (url.pathname === "/api/tags") {
      return json({
        models: [
          { name: qualifiedModel, digest: qualifiedDigest },
          { name: unqualifiedModel, digest: "b".repeat(64) },
        ],
      });
    }
    if (url.pathname === "/api/show" && init?.method === "POST") {
      return json({ parameters, details: observedDetails });
    }
    return new Response(null, { status: 404 });
  }

  /** Encode a successful JSON response for the injected discovery transport. */
  function json(value) {
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  /** Hash fixture JSON in insertion order to expose historical configuration-order sensitivity. */
  function digest(value) {
    return `sha256:${createHash("sha256")
      .update(JSON.stringify(value), "utf8")
      .digest("hex")}`;
  }

  /** Construct historical benchmark evidence bound to the fixture model and observed worker hardware. */
  function qualifiedAdmission(worker) {
    return createLocalModelAgentAdmission({
      provider: "ollama",
      modelId: qualifiedModel,
      harnessId: "opencode-acp",
      harnessVersion: OLLAMA_OPEN_CODE_HARNESS_VERSION,
      policyVersion: OLLAMA_LOCAL_POLICY_VERSION,
      evidenceId: "catalog-admission-1",
      evaluatedAt: "2026-08-22T10:00:00.000Z",
      expiresAt: "2026-09-22T10:00:00.000Z",
      model: {
        artifactDigest: qualifiedDigest,
        configurationDigest: digest({
          parameters,
          template: null,
          system: null,
          details: qualifiedDetails,
        }),
      },
      quality: {
        suiteId: OLLAMA_LOCAL_QUALITY_SUITE_ID,
        rating: "experimental",
        score: 1,
        minimumScore: 0.75,
      },
      toolUse: {
        requiredTools: ["workspace", "process"],
        verifiedTools: ["workspace", "process"],
      },
      context: { requiredTokens: 16_384, verifiedTokens: 16_384 },
      hardware: worker.evidence,
    });
  }

  await assertContractCase("P8-34/FR-RUNTIME-007: discovered Ollama models execute without benchmark qualification", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-ollama-catalog-"));
    try {
      const worker = observeLocalModelWorkerHardware();
      await upsertLocalModelAdmission({
        dataRoot,
        admission: qualifiedAdmission(worker),
      });
      await upsertLocalModelAdmission({
        dataRoot,
        admission: createLocalModelAgentAdmission({
          provider: "ollama",
          modelId: unqualifiedModel,
          harnessId: "opencode-acp",
          harnessVersion: OLLAMA_OPEN_CODE_HARNESS_VERSION,
          policyVersion: OLLAMA_LOCAL_POLICY_VERSION,
          evidenceId: "legacy-smoke-only-admission",
          evaluatedAt: "2026-08-22T10:00:00.000Z",
          expiresAt: "2026-09-22T10:00:00.000Z",
          model: {
            artifactDigest: `sha256:${"b".repeat(64)}`,
            configurationDigest: digest({
              parameters,
              template: null,
              system: null,
              details: qualifiedDetails,
            }),
          },
          quality: {
            suiteId: "orchestra.local-coding.smoke.v1",
            rating: "experimental",
            score: 1,
            minimumScore: 0.75,
          },
          toolUse: {
            requiredTools: ["workspace", "process"],
            verifiedTools: ["workspace", "process"],
          },
          context: { requiredTokens: 16_384, verifiedTokens: 16_384 },
          hardware: worker.evidence,
        }),
      });
      const catalog = new OllamaLocalModelCatalog({
        dataRoot,
        nodeExecutable: process.execPath,
        now: () => "2026-08-22T11:00:00.000Z",
        fetch: fakeOllama,
      });

      const snapshot = await catalog.refresh();

      assert.equal(snapshot.state, "available");
      assert.equal(snapshot.reason, "authenticated");
      assert.deepEqual(
        snapshot.models.map(({ id, availability }) => ({ id, availability })),
        [
          { id: qualifiedModel, availability: "admitted" },
          { id: unqualifiedModel, availability: "admitted" },
        ],
      );
      assert.equal(snapshot.admitted[0]?.contextWindowTokens, 16_384);
      assert.notEqual(
        digest(qualifiedDetails),
        digest(observedDetails),
        "the fixture must exercise order-sensitive legacy serialization",
      );
      assert.ok(catalog.profile()?.withConfiguredModel(qualifiedModel));
      assert.ok(catalog.profile()?.withConfiguredModel(unqualifiedModel));
      assert.equal(snapshot.admitted[0].quality, "unverified");
      assert.equal(snapshot.admitted[0].admission, undefined);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  await assertContractCase("P8-97/FR-RUNTIME-007: a changed manifest does not require requalification", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-ollama-catalog-"));
    try {
      const worker = observeLocalModelWorkerHardware();
      await upsertLocalModelAdmission({
        dataRoot,
        admission: qualifiedAdmission(worker),
      });
      const catalog = new OllamaLocalModelCatalog({
        dataRoot,
        nodeExecutable: process.execPath,
        now: () => "2026-08-22T11:00:00.000Z",
        fetch: async (input, init) => {
          const url = new URL(input);
          if (url.hostname === "ollama.com") return json({ models: [] });
          if (url.pathname === "/api/version") {
            return json({ version: "0.11.4" });
          }
          if (url.pathname === "/api/tags") {
            return json({
              models: [{ name: qualifiedModel, digest: "c".repeat(64) }],
            });
          }
          if (url.pathname === "/api/show" && init?.method === "POST") {
            return json({ parameters, details: observedDetails });
          }
          return new Response(null, { status: 404 });
        },
      });

      const snapshot = await catalog.refresh();

      assert.equal(snapshot.state, "available");
      assert.equal(snapshot.models[0].availability, "admitted");
      assert.equal(snapshot.admitted.length, 1);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  await assertContractCase("P8-34/FR-RUNTIME-007: inventory without admission remains selectable", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-ollama-catalog-"));
    try {
      const catalog = new OllamaLocalModelCatalog({
        dataRoot,
        nodeExecutable: process.execPath,
        fetch: fakeOllama,
      });
      const snapshot = await catalog.refresh();
      assert.equal(snapshot.state, "available");
      assert.equal(snapshot.reason, "authenticated");
      assert.ok(snapshot.models.every(({ availability }) => availability === "admitted"));
      assert.ok(catalog.profile());
      await mkdir(join(dataRoot, "runtime"), { recursive: true });
      const file = localModelAdmissionCatalogPath(dataRoot);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "broken optional benchmark data");
      assert.equal((await catalog.refresh()).admitted.length, 2);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  await assertContractCase("P10MODELCHOICE-01/FR-RUNTIME-006/007: local and cloud IDs retain unknown metadata and actual errors", async () => {
    const seen = [];
    let offline = false;
    const catalog = new OllamaLocalModelCatalog({ dataRoot: tmpdir(), nodeExecutable: process.execPath,
      fetch: async (input, init) => {
        if (offline) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
        if (new URL(input).hostname === "ollama.com") return json({ models: [] });
        const pathname = new URL(input).pathname;
        if (pathname === "/api/version") return json({ version: "0.34.0" });
        if (pathname === "/api/tags") return json({ models: [{ name: "gpt-oss:120b-cloud" }, { name: "custom-local:latest" }, { name: "metadata-fails:latest" }] });
        assert.equal(pathname, "/api/show", "discovery must never run inference");
        const { model } = JSON.parse(init.body); seen.push(model);
        if (model === "gpt-oss:120b-cloud") return json({ remote_model: "gpt-oss:120b", remote_host: "https://ollama.com", model_info: { "general.architecture": "gptoss", "gptoss.context_length": 131072 }, capabilities: ["completion", "tools"] });
        if (model === "metadata-fails:latest") return new Response(JSON.stringify({ error: "cloud account sign-in required" }), { status: 401 });
        return json({ model_info: { "general.architecture": "qwen3", "qwen3.context_length": 131072 }, capabilities: ["completion"] });
      },
    });
    const snapshot = await catalog.refresh();
    assert.equal(snapshot.admitted.length, 3);
    assert.deepEqual(Object.fromEntries(snapshot.models.map(({ id, hosting }) => [id, hosting])),
      { "gpt-oss:120b-cloud": "cloud", "custom-local:latest": "local", "metadata-fails:latest": undefined },
      "missing metadata must not claim that a model runs locally");
    assert.equal(catalog.admitted("gpt-oss:120b-cloud").contextWindowTokens, 131072);
    assert.equal(catalog.admitted("custom-local:latest").contextWindowTokens, null, "maximum capacity is not configured local context");
    assert.equal(catalog.profile().withConfiguredModel("gpt-oss:120b-cloud").target.configuredModel, "gpt-oss:120b-cloud");
    assert.equal(catalog.profile().withConfiguredModel("not-selected:latest"), undefined);
    assert.match(snapshot.models.find(({ id }) => id === "custom-local:latest").statusDetail, /no tool support/);
    assert.match(snapshot.models.find(({ id }) => id === "metadata-fails:latest").statusDetail, /HTTP 401: cloud account sign-in required/);
    assert.equal(seen.length, 3);
    offline = true;
    const failed = await catalog.refresh();
    assert.equal(failed.state, "unavailable");
    assert.match(failed.statusDetail, /ECONNREFUSED/);
    assert.deepEqual(failed.models, snapshot.models, "an outage must not silently substitute or erase selections");
  });

  await assertContractCase("P10ACPMEDIA-01/FR-RUNTIME-006/008: Ollama vision capability reaches the admitted execution route", async () => {
    const catalog = new OllamaLocalModelCatalog({ dataRoot: tmpdir(), nodeExecutable: process.execPath,
      fetch: async (input, init) => {
        const url = new URL(input);
        if (url.hostname === "ollama.com") return json({ models: [] });
        if (url.pathname === "/api/version") return json({ version: "0.34.0" });
        if (url.pathname === "/api/tags") return json({ models: [{ name: "glm-5.3-flash:cloud" }, { name: "text-only:latest" }] });
        const { model } = JSON.parse(init.body);
        return json({ capabilities: model.startsWith("glm-") ? ["completion", "tools", "vision"] : ["completion"] });
      },
    });
    const snapshot = await catalog.refresh();
    assert.equal(snapshot.admitted.find(({ modelId }) => modelId === "glm-5.3-flash:cloud").imageInput, true);
    assert.equal(snapshot.admitted.find(({ modelId }) => modelId === "text-only:latest").imageInput, false);
  });

  await assertContractCase("P10OLLAMACLOUD-01/FR-RUNTIME-006/007: cloud catalog works without installed models and preserves local choices on cloud failure", async () => {
    const requests = [];
    let installed = [];
    /** Supply the mutable cloud-catalog response used to exercise refresh and outage behavior. */
    let cloudResponse = () => json({ models: [
      { name: "gpt-oss:120b", digest: "d98fe6ba01e6" },
      { name: "kimi-k2.6", digest: "a".repeat(64) },
    ] });
    const catalog = new OllamaLocalModelCatalog({ dataRoot: tmpdir(), nodeExecutable: process.execPath,
      fetch: async (input, init) => {
        const url = new URL(input);
        requests.push({ url: url.href, method: init?.method ?? "GET" });
        assert.equal(init.redirect, "error");
        assert.ok(init.signal instanceof AbortSignal);
        if (url.hostname === "ollama.com") {
          assert.equal(url.href, "https://ollama.com/api/tags");
          assert.equal(init.headers, undefined, "public discovery must not forward any credentials");
          assert.equal(init.body, undefined);
          return cloudResponse();
        }
        assert.equal(url.origin, "http://127.0.0.1:11434");
        if (url.pathname === "/api/version") return json({ version: "0.34.0" });
        if (url.pathname === "/api/tags") return json({ models: installed });
        assert.equal(url.pathname, "/api/show", "discovery must not pull models or run inference");
        assert.equal(init.method, "POST");
        const { model } = JSON.parse(init.body);
        if (model === "kimi-k2.6:cloud") return new Response(JSON.stringify({ error: "cloud sign-in required" }), { status: 401 });
        return json({ parameters: model.endsWith(":cloud") ? "" : "num_ctx 8192\n",
          model_info: { "general.architecture": "gptoss", "gptoss.context_length": 131072 }, capabilities: ["completion", "tools"] });
      },
    });
    const first = await catalog.refresh();
    assert.equal(first.state, "available");
    assert.equal(first.statusDetail, undefined);
    assert.deepEqual(first.models.map(({ id, hosting }) => ({ id, hosting })), [
      { id: "gpt-oss:120b:cloud", hosting: "cloud" }, { id: "kimi-k2.6:cloud", hosting: "cloud" },
    ]);
    assert.equal(catalog.admitted("gpt-oss:120b:cloud").contextWindowTokens, 131072);
    assert.equal(catalog.profile().withConfiguredModel("gpt-oss:120b:cloud").target.configuredModel, "gpt-oss:120b:cloud");
    assert.match(first.models[1].statusDetail, /HTTP 401: cloud sign-in required/);
    assert.equal(first.models[1].availability, "admitted", "metadata/authentication failures must not qualify or substitute a model");
    assert.equal(requests.filter(({ url }) => url === "https://ollama.com/api/tags").length, 1);

    installed = [{ name: "gpt-oss:120b", digest: "b".repeat(64) }, { name: "kimi-k2.6:cloud" }];
    const combined = await catalog.refresh();
    assert.deepEqual(combined.models.map(({ id }) => id), ["gpt-oss:120b", "gpt-oss:120b:cloud", "kimi-k2.6:cloud"]);
    assert.equal(catalog.admitted("gpt-oss:120b").contextWindowTokens, 8192);
    assert.equal(combined.models[0].hosting, "local");
    assert.equal(combined.models[2].hosting, "cloud", "an installed :cloud ID remains cloud even when metadata fails");

    cloudResponse = () => new Response(JSON.stringify({ error: "catalog unavailable" }), { status: 503 });
    const unavailable = await catalog.refresh();
    assert.equal(unavailable.state, "available", "a cloud catalog outage must not disable the existing server");
    assert.match(unavailable.statusDetail, /Cloud model discovery failed: Ollama HTTP 503: catalog unavailable/);
    assert.match(unavailable.statusDetail, /Previously discovered cloud models are retained/);
    assert.deepEqual(unavailable.models, combined.models);

    let cancelled = false;
    cloudResponse = () => new Response(new ReadableStream({ /** Record cancellation of an oversized response stream. */
    cancel() { cancelled = true; } }), {
      headers: { "content-length": String(2 * 1024 * 1024 + 1) },
    });
    assert.match((await catalog.refresh()).statusDetail, /OLLAMA_DISCOVERY_RESPONSE_TOO_LARGE/);
    assert.equal(cancelled, true);
    cloudResponse = () => json({ models: [{ name: "invalid model" }] });
    assert.match((await catalog.refresh()).statusDetail, /OLLAMA_MODEL_INVENTORY_INVALID/);

    cloudResponse = () => json({ models: [] });
    const removed = await catalog.refresh();
    assert.deepEqual(removed.models.map(({ id }) => id), ["gpt-oss:120b", "kimi-k2.6:cloud"]);
    assert.equal(catalog.admitted("gpt-oss:120b:cloud"), undefined, "a successful catalog refresh must honor removed models");
    installed = [];
    assert.match((await catalog.refresh()).statusDetail, /No local or cloud models were discovered/);
    cloudResponse = () => new Response(null, { status: 503 });
    const emptyFailure = await catalog.refresh();
    assert.match(emptyFailure.statusDetail, /Cloud model discovery failed/);
    assert.doesNotMatch(emptyFailure.statusDetail, /No local or cloud models were discovered/);
  });

  await assertContractCase("P8-119/FR-RUNTIME-007/NFR-PERF-001: discovery cancels an understated oversized stream", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-ollama-catalog-"));
    let cancelled = false;
    let pulls = 0;
    try {
      const catalog = new OllamaLocalModelCatalog({
        dataRoot,
        nodeExecutable: process.execPath,
        fetch: async (input) => {
          const url = new URL(input);
          if (url.pathname === "/api/version") {
            return json({ version: "0.11.4" });
          }
          if (url.pathname === "/api/tags") {
            return new Response(new ReadableStream({

              /** Emit large chunks despite an understated Content-Length header. */
              pull(controller) {
                pulls += 1;
                controller.enqueue(new Uint8Array(1_100_000));
              },

              /** Record cancellation of an oversized response stream. */
              cancel() {
                cancelled = true;
              },
            }), {
              status: 200,
              headers: {
                "content-length": "1",
                "content-type": "application/json",
              },
            });
          }
          return new Response(null, { status: 404 });
        },
      });

      const snapshot = await catalog.refresh();

      assert.equal(snapshot.state, "unavailable");
      assert.equal(cancelled, true);
      assert.ok(pulls <= 3, `oversized stream pulled ${pulls} chunks`);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });

  await assertContractCase("P8-119/FR-RUNTIME-007/NFR-PERF-001: declared oversize cancels before reading", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-ollama-catalog-"));
    let cancelled = false;
    try {
      const catalog = new OllamaLocalModelCatalog({
        dataRoot,
        nodeExecutable: process.execPath,
        fetch: async (input) => {
          const url = new URL(input);
          if (url.pathname === "/api/version") {
            return json({ version: "0.11.4" });
          }
          if (url.pathname === "/api/tags") {
            return new Response(new ReadableStream({

              /** Offer a small body while the header alone already exceeds the allowed size. */
              pull(controller) {
                controller.enqueue(new Uint8Array([123]));
              },

              /** Record cancellation of an oversized response stream. */
              cancel() {
                cancelled = true;
              },
            }), {
              status: 200,
              headers: { "content-length": String(2 * 1024 * 1024 + 1) },
            });
          }
          return new Response(null, { status: 404 });
        },
      });

      const snapshot = await catalog.refresh();

      assert.equal(snapshot.state, "unavailable");
      assert.equal(cancelled, true);
    } finally {
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
}
