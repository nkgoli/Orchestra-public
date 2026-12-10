/** ADR-351: deterministic generated-image custody with scripted publication loss, corruption and deletion. */
import { createHash } from "node:crypto";

const CHUNK = 786_432;
const MAX_BYTES = 64 * 1024 * 1024;
/** Fake coordinates preserve the real store's project/attempt/request replay identity. */
function digest(value) { return createHash("sha256").update(value).digest("hex"); }
/** Stable refusal behavior stays content-free. */
function failure(code) { return Object.assign(new Error(code), { code }); }

export class FakeGeneratedChatImageStore {
  #records = new Map();
  #deleted = new Set();
  #failPublication = false;
  #pending = new Map();

  /** Simulate a crash/failure after the provider completed but before a gallery publication commits. */
  failNextPublication() { this.#failPublication = true; }

  /** Retain independent immutable bytes, permitting exact completed-receipt recovery and rejecting changed replay arguments. */
  async publish(input) {
    const bytes = Buffer.from(input.bytes);
    if (bytes.length < 1 || bytes.length > MAX_BYTES || digest(bytes) !== input.contentDigest) throw failure("CHAT_IMAGE_CONTENT_INVALID");
    const imageId = `image:${digest([input.projectId, input.attemptId, input.requestKey].join("\0"))}`;
    return this.#serialize(input.projectId, async () => {
      if (this.#failPublication) { this.#failPublication = false; throw failure("CHAT_IMAGE_PUBLICATION_FAILED"); }
      if (this.#deleted.has(input.projectId)) throw failure("CHAT_IMAGE_NOT_FOUND");
      const existing = this.#records.get(imageId);
      if (existing !== undefined) {
        if (["projectId", "attemptId", "requestKey", "agentId", "workItemId", "safeName", "mediaType", "contentDigest"]
          .some(key => existing[key] !== input[key]) || existing.bytes.length !== bytes.length) throw failure("CHAT_IMAGE_IDEMPOTENCY_CONFLICT");
        if (digest(existing.bytes) !== existing.contentDigest) throw failure("CHAT_IMAGE_NOT_FOUND");
        return { imageId, published: false };
      }
      const records = [...this.#records.values()].filter(record => record.projectId === input.projectId);
      if (records.length >= 4_096) throw failure("CHAT_IMAGE_GALLERY_TOO_LARGE");
      const sequence = records.reduce((latest, record) => Math.max(latest, record.sequence), 0) + 1;
      await input.assertCurrent?.();
      if (this.#deleted.has(input.projectId)) throw failure("CHAT_IMAGE_NOT_FOUND");
      const { assertCurrent: _validation, ...metadata } = input;
      this.#records.set(imageId, { ...metadata, bytes, imageId, sequence });
      return { imageId, published: true };
    });
  }

  /** Project the same committed order/count as the file adapter, with no workspace paths or prompts. */
  async gallery(projectId) {
    if (this.#deleted.has(projectId)) return undefined;
    const records = [...this.#records.values()].filter(record => record.projectId === projectId)
      .sort((left, right) => left.sequence - right.sequence);
    if (records.length === 0) return undefined;
    return { galleryId: `gallery:${digest(projectId)}`, totalCount: records.length, images: records.map((record, index) => ({
      imageId: record.imageId, position: index + 1, safeName: record.safeName, mediaType: record.mediaType,
      byteLength: record.bytes.length, contentDigest: record.contentDigest,
    })) };
  }

  /** Serve only the requested project/image, preserving exact binary identity across bounded chunks. */
  async chunk(projectId, imageId, offset) {
    if (!/^image:[a-f0-9]{64}$/u.test(imageId) || !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_BYTES) throw failure("CHAT_IMAGE_REQUEST_INVALID");
    if (this.#deleted.has(projectId)) return undefined;
    const record = this.#records.get(imageId);
    if (record === undefined || record.projectId !== projectId) return undefined;
    if (offset >= record.bytes.length) throw failure("CHAT_IMAGE_REQUEST_INVALID");
    if (digest(record.bytes) !== record.contentDigest) throw failure("CHAT_IMAGE_NOT_FOUND");
    const nextOffset = Math.min(record.bytes.length, offset + CHUNK);
    return { imageId, mediaType: record.mediaType, byteLength: record.bytes.length, contentDigest: record.contentDigest,
      offset, nextOffset, complete: nextOffset === record.bytes.length, base64: record.bytes.subarray(offset, nextOffset).toString("base64") };
  }

  /** Corrupt one retained body to exercise client/service integrity refusal. */
  corrupt(imageId) { const record = this.#records.get(imageId); if (record !== undefined) record.bytes[0] ^= 1; }

  /** Fence further publication and erase only the selected project's bodies and metadata. */
  async deleteProject(projectId) {
    this.#deleted.add(projectId);
    await this.#serialize(projectId, async () => {
      for (const [imageId, record] of this.#records) if (record.projectId === projectId) this.#records.delete(imageId);
    });
  }

  /** Serialize custody publication/deletion exactly as the leased single-process file adapter does. */
  async #serialize(projectId, action) {
    const previous = this.#pending.get(projectId) ?? Promise.resolve();
    const result = previous.then(action);
    const pending = result.then(() => undefined, () => undefined);
    this.#pending.set(projectId, pending);
    try { return await result; }
    finally { if (this.#pending.get(projectId) === pending) this.#pending.delete(projectId); }
  }
}
