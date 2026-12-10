/** Contract cases for OpenRouter's image side as tests script it: a catalog that names image models, and an image client that records and returns. */

import assert from "node:assert/strict";
import { FAKE_GENERATED_PNG, FakeOpenRouterImages, FakeProviderModelBrowser } from "../src/fake-openrouter-images.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks scripted catalog answers, recorded image requests, detached pictures and one-shot failures. */
export async function verifyContract() {
  await assertContractCase("P10IMAGEGEN-01/FR-TOOL-003: the model catalog lists and filters its scripted models and names the ones that draw images", async () => {
    const browser = new FakeProviderModelBrowser({ models: [{ id: "maker/painter", label: "Painter" }, { id: "maker/writer", label: "Writer" }],
      imageModels: ["maker/painter"] });
    const query = { sort: "most-popular", capability: "all", query: "paint", offset: 0 };
    assert.deepEqual(await browser.browse(query), { models: [{ id: "maker/painter", label: "Painter" }], totalCount: 1 });
    assert.deepEqual([await browser.supportsImageOutput("maker/painter"), await browser.supportsImageOutput("maker/writer")], [true, false]);
    assert.deepEqual([browser.queries, browser.imageChecks], [[query], ["maker/painter", "maker/writer"]]);
  });

  await assertContractCase("P10IMAGEGEN-01/FR-TOOL-003: the image client records each request, returns a detached picture and fails once when armed", async () => {
    const images = new FakeOpenRouterImages();
    const authority = { tenantId: "tenant", projectId: "studio", runId: "task-1", attemptId: "attempt-1", operationId: "picture-1" };
    const first = await images.generate({ credential: { credentialRef: "key" }, authority, modelId: "maker/painter", prompt: "A tent at dusk", aspectRatio: "16:9" });
    assert.deepEqual([first.mediaType, first.extension, first.bytes.equals(FAKE_GENERATED_PNG)], ["image/png", ".png", true]);
    first.bytes.fill(0);
    assert.ok((await images.generate({ authority, modelId: "maker/painter", prompt: "Again" })).bytes.equals(FAKE_GENERATED_PNG), "each picture is a copy");
    assert.deepEqual(images.requests, [{ modelId: "maker/painter", prompt: "A tent at dusk", aspectRatio: "16:9", authority },
      { modelId: "maker/painter", prompt: "Again", authority }], "credentials are never recorded");
    images.failNext("IMAGE_PROVIDER_HTTP_503");
    await assert.rejects(images.generate({ authority, modelId: "maker/painter", prompt: "Fails" }), /IMAGE_PROVIDER_HTTP_503/u);
    assert.ok((await images.generate({ authority, modelId: "maker/painter", prompt: "Recovers" })).bytes.equals(FAKE_GENERATED_PNG));
  });
}
