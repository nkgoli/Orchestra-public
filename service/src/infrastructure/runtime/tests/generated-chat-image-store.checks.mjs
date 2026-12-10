/** ADR-351/UI-157/UI-174/NFR-SEC-001: generated images retain exact immutable identity without exposing workspace paths or replaying provider effects. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import { FileGeneratedChatImageStore, generateImageOnce, saveGeneratedImage, readGeneratedImageReceipt } from "../../../../dist/infrastructure/index.js";
import { registerChatImageRoutes } from "../../../../dist/transport/index.js";
import { FakeGeneratedChatImageStore } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { createFileLinkFixture } from "../../../../../app/src-tauri/test-support/file-link-fixture.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const NAME = "image-00000000-0000-4000-8000-000000000001.png";
/** Stable binary hashes are part of the public image identity. */
function digest(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
/** Complete explicit Task custody, with only a safe leaf filename crossing into the gallery. */
function publication(overrides = {}) {
  const bytes = overrides.bytes ?? PNG;
  return { projectId: "project:one", attemptId: "attempt:one", requestKey: "image-one", agentId: "artist.sub-000001",
    workItemId: "task:art", createdAt: "2026-10-05T01:00:00.000Z", safeName: NAME, mediaType: "image/png",
    bytes, contentDigest: digest(bytes), ...overrides };
}
/** Run the same replay, scope, bytes, count/order and deletion behavior against fake and file custody. */
async function conformance(store) {
  assert.equal(await store.gallery("project:one"), undefined);
  const large = Buffer.concat([PNG, Buffer.alloc(800_000, 7)]);
  const first = publication({ bytes: large, createdAt: "2026-10-05T02:00:00.000Z" });
  const a = await store.publish(first);
  assert.equal(a.published, true);
  assert.deepEqual(await store.publish({ ...first, createdAt: "2026-10-05T03:00:00.000Z" }), { imageId: a.imageId, published: false });
  const b = await store.publish(publication({ requestKey: "image-two" }));
  const other = await store.publish(publication({ projectId: "project:other" }));
  const gallery = await store.gallery("project:one");
  assert.equal(gallery.totalCount, 2);
  assert.deepEqual(gallery.images.map(image => [image.imageId, image.position]), [[a.imageId, 1], [b.imageId, 2]]);
  assert.deepEqual(Object.keys(gallery.images[0]).sort(), ["imageId", "position", "safeName", "mediaType", "byteLength", "contentDigest"].sort());
  assert.equal(await store.chunk("project:other", a.imageId, 0), undefined);
  const chunks = [];
  let offset = 0;
  do {
    const chunk = await store.chunk("project:one", a.imageId, offset);
    assert.equal(chunk.imageId, a.imageId);
    assert.equal(chunk.contentDigest, digest(large));
    assert.equal(chunk.offset, offset);
    assert.ok(chunk.base64.length <= 1_048_576);
    assert.equal(chunk.complete, chunk.nextOffset === large.length);
    chunks.push(Buffer.from(chunk.base64, "base64"));
    offset = chunk.nextOffset;
  } while (offset < large.length);
  assert.deepEqual(Buffer.concat(chunks), large);
  await assert.rejects(store.publish(publication({ requestKey: "stale", assertCurrent: async () => { throw new Error("STALE_TASK_FENCE"); } })), /STALE_TASK_FENCE/u);
  assert.equal((await store.gallery("project:one")).totalCount, 2);
  assert.equal((await store.publish(publication({ requestKey: "stale" }))).published, true,
    "a known completed receipt can reuse an immutable body left before metadata publication");
  for (const offset of [-1, 0.5, large.length, 64 * 1024 * 1024 + 1]) await assert.rejects(store.chunk("project:one", a.imageId, offset), /CHAT_IMAGE_REQUEST_INVALID/u);
  await assert.rejects(store.publish({ ...first, bytes: PNG, contentDigest: digest(PNG) }), /CHAT_IMAGE_IDEMPOTENCY_CONFLICT/u);
  const callerOwned = publication({ requestKey: "immutable", bytes: Buffer.from(PNG) });
  const immutable = await store.publish(callerOwned);
  callerOwned.bytes[0] ^= 1;
  assert.deepEqual(Buffer.from((await store.chunk("project:one", immutable.imageId, 0)).base64, "base64"), PNG);
  await store.deleteProject("project:one");
  assert.equal(await store.gallery("project:one"), undefined);
  assert.equal(await store.chunk("project:one", a.imageId, 0), undefined);
  assert.equal((await store.gallery("project:other")).totalCount, 1);
  assert.equal((await store.chunk("project:other", other.imageId, 0)).complete, true);
  await assert.rejects(store.publish(first), /CHAT_IMAGE_NOT_FOUND/u);
  const precommit = Promise.withResolvers();
  const release = Promise.withResolvers();
  const waiting = store.publish(publication({ projectId: "project:pending", assertCurrent: async () => {
    precommit.resolve(); await release.promise;
  } }));
  const queued = store.publish(publication({ projectId: "project:pending", requestKey: "queued" }));
  // Observe rejection immediately; deletion may settle before the next explicit await.
  const waitingRefusal = assert.rejects(waiting, /CHAT_IMAGE_NOT_FOUND/u);
  const queuedRefusal = assert.rejects(queued, /CHAT_IMAGE_NOT_FOUND/u);
  await precommit.promise;
  const deleted = store.deleteProject("project:pending");
  release.resolve();
  await Promise.all([waitingRefusal, queuedRefusal, deleted]);
  assert.equal(await store.gallery("project:pending"), undefined);
  const sameKey = publication({ projectId: "project:parallel", requestKey: "parallel" });
  const parallel = await Promise.all([store.publish(sameKey), store.publish(sameKey), store.publish({ ...sameKey, requestKey: "next" })]);
  assert.deepEqual(parallel.map(result => result.published), [true, false, true]);
  assert.deepEqual((await store.gallery("project:parallel")).images.map(entry => entry.position), [1, 2]);
}

/** Keep custody conformance and route denials in the existing owning scenario. */
export async function verifyContract() {
  await assertContractCase("UI-157/UI-174: fake and immutable file gallery retain count/order, exact bytes, replay and project deletion", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-chat-images-"));
    let counter = 0;
    try {
      await conformance(new FakeGeneratedChatImageStore());
      await conformance(new FileGeneratedChatImageStore(join(root, "gallery"), undefined, () => `temp-${++counter}`));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("NFR-SEC-001: gallery refuses corrupted/symlink bytes and resumes committed custody after restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-chat-images-integrity-"));
    let counter = 0;
    try {
      const directory = join(root, "gallery");
      const store = new FileGeneratedChatImageStore(directory, undefined, () => `temp-${++counter}`);
      const result = await store.publish(publication());
      // Equal clocks and an ID that sorts earlier must never move an already published image.
      const earlierKey = Array.from({ length: 32 }, (_, index) => `reverse-${index}`).find(key =>
        `image:${digest(["project:one", "attempt:one", key].join("\0"))}` < result.imageId);
      assert.ok(earlierKey);
      const later = await store.publish(publication({ requestKey: earlierKey }));
      assert.deepEqual((await store.gallery("project:one")).images.map(entry => [entry.imageId, entry.position]),
        [[result.imageId, 1], [later.imageId, 2]]);
      const restarted = new FileGeneratedChatImageStore(directory);
      assert.deepEqual(await restarted.gallery("project:one"), await store.gallery("project:one"));
      assert.deepEqual(Buffer.from((await restarted.chunk("project:one", result.imageId, 0)).base64, "base64"), PNG);
      const slot = join(directory, digest("project:one"), result.imageId.replace(":", "_"));
      const blob = join(slot, `${digest(PNG)}.bin`);
      await chmod(blob, 0o600);
      const corrupt = Buffer.from(PNG); corrupt[0] ^= 1;
      await writeFile(blob, corrupt);
      await assert.rejects(restarted.chunk("project:one", result.imageId, 0), /CHAT_IMAGE_NOT_FOUND/u);
      await unlink(blob);
      const outside = join(root, "outside.png"); await writeFile(outside, PNG);
      await createFileLinkFixture(outside, blob);
      await assert.rejects(restarted.chunk("project:one", result.imageId, 0), /CHAT_IMAGE_NOT_FOUND/u);
      const tooSmall = new FileGeneratedChatImageStore(join(root, "small"), () => 1);
      await assert.rejects(tooSmall.publish(publication()), /CHAT_IMAGE_CONTENT_INVALID/u);
      await assert.rejects(store.publish(publication({ requestKey: "spoof", bytes: Buffer.from("<svg></svg>"), contentDigest: digest("<svg></svg>") })), /CHAT_IMAGE_CONTENT_INVALID/u);
      await assert.rejects(store.publish(publication({ safeName: "../../elsewhere.png" })), /CHAT_IMAGE_NOT_FOUND/u);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("FR-TOOL-003/ADR-310: a completed generation recovers gallery publication without a second provider effect", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-image-publication-"));
    let providerEffects = 0;
    try {
      const store = new FakeGeneratedChatImageStore();
      store.failNextPublication();
      const request = { dataRoot: root, projectId: "project:one", attemptId: "attempt:one", requestKey: "image-once", modelId: "selected-image-model", prompt: "A tiny fixture",
        generate: async () => { providerEffects += 1; return saveGeneratedImage(root, { bytes: PNG, mediaType: "image/png", extension: ".png" }, () => "00000000-0000-4000-8000-000000000001"); } };
      const publishReceipt = async () => {
        const receipt = await generateImageOnce(request);
        const bytes = await readGeneratedImageReceipt(root, receipt);
        await store.publish(publication({ requestKey: request.requestKey, safeName: receipt.path.slice("generated-images/".length), bytes, contentDigest: receipt.digest }));
        return receipt;
      };
      await assert.rejects(publishReceipt(), /CHAT_IMAGE_PUBLICATION_FAILED/u);
      const receipt = await publishReceipt();
      assert.equal(providerEffects, 1);
      assert.equal((await store.gallery("project:one")).totalCount, 1);
      await publishReceipt(); assert.equal(providerEffects, 1);
      await assert.rejects(readGeneratedImageReceipt(root, { ...receipt, path: "../outside.png" }), /IMAGE_GALLERY_RECEIPT_INVALID/u);
      await assert.rejects(readGeneratedImageReceipt(root, { ...receipt, digest: "0".repeat(64) }), /IMAGE_GALLERY_RECEIPT_INVALID/u);
      await assert.rejects(readGeneratedImageReceipt(root, { ...receipt, mediaType: "image/jpeg" }), /IMAGE_GALLERY_RECEIPT_INVALID/u);
      await writeFile(join(root, receipt.path), Buffer.alloc(PNG.length));
      await assert.rejects(readGeneratedImageReceipt(root, receipt), /IMAGE_GALLERY_RECEIPT_INVALID/u);
      assert.equal(providerEffects, 1);
      const completed = JSON.parse(await readFile(join(root, "image-generation", `${digest([request.projectId, request.attemptId, request.requestKey].join("\0"))}.json`), "utf8"));
      assert.equal(completed.status, "completed");
      const uncertain = { ...request, requestKey: "image-uncertain", generate: async () => { providerEffects += 1; throw new Error("fixture outcome uncertain"); } };
      await assert.rejects(generateImageOnce(uncertain), /fixture outcome uncertain/u);
      await assert.rejects(generateImageOnce(uncertain), /IMAGE_GENERATION_OUTCOME_UNCERTAIN/u);
      assert.equal(providerEffects, 2);
      assert.equal((await store.gallery("project:one")).totalCount, 1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("NFR-SEC-001: exact generated image route refuses unauthorized/cross-project/path and malformed-offset reads", async () => {
    const store = new FakeGeneratedChatImageStore();
    const result = await store.publish(publication());
    const app = Fastify();
    app.addHook("onRequest", async request => { request.orchestraAuth = { tenantId: "tenant:one", subjectId: request.headers["x-subject"] ?? "human:one" }; });
    registerChatImageRoutes(app, { store, authorize: async input => input.tenantId === "tenant:one" && input.subjectId === "human:one" && input.projectId === "project:one" });
    const url = `/projects/project%3Aone/chat-images/${encodeURIComponent(result.imageId)}?offset=0`;
    try {
      const response = await app.inject({ url });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.deepEqual(Buffer.from(response.json().base64, "base64"), PNG);
      assert.equal((await app.inject({ url, headers: { "x-subject": "agent:one" } })).statusCode, 404);
      assert.equal((await app.inject({ url: url.replace("project%3Aone", "project%3Aother") })).statusCode, 404);
      for (const query of ["", "?offset=-1", "?offset=0.5", "?offset=0&relativePath=secret", "?offset=0&offset=1", "?offset=999999999", `?offset=${PNG.length}`]) {
        assert.equal((await app.inject({ url: url.split("?")[0] + query })).statusCode, 400, query);
      }
      assert.equal((await app.inject({ url: url.replace(encodeURIComponent(result.imageId), "..%2Foutside.png") })).statusCode, 400);
      await store.deleteProject("project:one");
      assert.equal((await app.inject({ url })).statusCode, 404);
    } finally { await app.close(); }
  });
}
