/** ADR-350: content-addressed screenshot fixtures that exercise keep-at-submission and review reads without filesystem access. */

import { createHash } from "node:crypto";

/** The supported screenshot type from leading bytes, as the file store detects it. */
function imageType(bytes) {
  const starts = (...prefix) => bytes.length >= prefix.length && prefix.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return undefined;
}

/** Deterministic evidence custody fake; `failKeeps` and `failReads` script storage failures. */
export class FakeProjectEvidenceStore {
  images = new Map();
  kept = [];
  failKeeps = false;
  failReads = false;
  /** Keep a supported image whose bytes match its digest, or return undefined as the file store does. */
  async keep(projectId, { sha256, bytes, maxBytes }) {
    if (this.failKeeps) throw new Error("PROJECT_EVIDENCE_STORE_UNAVAILABLE");
    if (!/^[a-f0-9]{64}$/u.test(sha256) || bytes.byteLength < 1 || bytes.byteLength > maxBytes) return undefined;
    const mediaType = imageType(bytes);
    if (mediaType === undefined || createHash("sha256").update(bytes).digest("hex") !== sha256) return undefined;
    this.images.set(`${projectId}:${sha256}`, { mediaType, bytes: new Uint8Array(bytes) });
    this.kept.push({ projectId, sha256 });
    return { sha256, mediaType, byteLength: bytes.byteLength };
  }
  /** Return a kept image by project and digest, or undefined when it was never kept. */
  async read(projectId, sha256) {
    if (this.failReads) throw new Error("PROJECT_EVIDENCE_CHANGED");
    const image = this.images.get(`${projectId}:${sha256}`);
    return image === undefined ? undefined : { sha256, mediaType: image.mediaType, byteLength: image.bytes.byteLength, bytes: new Uint8Array(image.bytes) };
  }
  /** Remove every image of the project. */
  async deleteProject(projectId) { for (const key of this.images.keys()) if (key.startsWith(`${projectId}:`)) this.images.delete(key); }
}
