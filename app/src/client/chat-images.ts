/** UI-174/NFR-SEC-001: assemble only authenticated generated-image chunks from chat-images.v1.schema.json. */
import type { ChatImageGalleryEntry } from "@orchestra/schemas/wire";
import { parseChatImageChunk } from "@orchestra/schemas/wire/chat-images";
import { identifier } from "@orchestra/schemas/wire/semantics";
import { boundedJson } from "./live-cockpit.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** These caps protect the byte transport contract, independently of a person's generation preferences. */
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 786_432;

/** Keep the native byte-route wrapper with its decoder, loaded only when a generated image is selected. */
export async function loadLocalChatImage(
  projectId: string,
  image: ChatImageGalleryEntry,
  base: URL,
  fetchPort: typeof globalThis.fetch,
  headers: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<Blob> {
  const path = `/projects/${encodeURIComponent(identifier(projectId))}/chat-images/${encodeURIComponent(identifier(image.imageId))}`;
  return assembleChatImage(image, async (offset, readSignal) => {
    const url = new URL(path, base);
    url.searchParams.set("offset", String(offset));
    const response = await fetchPort(url, { method: "GET", headers,
      cache: "no-store", credentials: "omit", redirect: "error", signal: readSignal });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, "COCKPIT_CHAT_IMAGE_REFUSED");
    }
    return boundedJson(response);
  }, signal);
}

/** Keep bytes transient and refuse substituted metadata, non-progressing chunks and corrupt content before making a preview. */
export async function assembleChatImage(
  image: ChatImageGalleryEntry,
  readChunk: (offset: number, signal?: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<Blob> {
  if (!Number.isSafeInteger(image.byteLength) || image.byteLength < 1 || image.byteLength > MAX_IMAGE_BYTES ||
      !/^[a-f0-9]{64}$/u.test(image.contentDigest) ||
      !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.mediaType)) {
    throw new Error("CHAT_IMAGE_INVALID");
  }
  const bytes = new Uint8Array(image.byteLength);
  let offset = 0;
  while (offset < bytes.byteLength) {
    signal?.throwIfAborted();
    const chunk = parseChatImageChunk(await readChunk(offset, signal));
    signal?.throwIfAborted();
    if (chunk.imageId !== image.imageId || chunk.mediaType !== image.mediaType || chunk.byteLength !== image.byteLength ||
        chunk.contentDigest !== image.contentDigest || chunk.offset !== offset ||
        chunk.nextOffset !== Math.min(offset + CHUNK_BYTES, bytes.byteLength) ||
        chunk.complete !== (chunk.nextOffset === bytes.byteLength)) {
      throw new Error("CHAT_IMAGE_CHUNK_MISMATCH");
    }
    const decoded = globalThis.atob(chunk.base64);
    if (decoded.length !== chunk.nextOffset - offset) throw new Error("CHAT_IMAGE_CHUNK_MISMATCH");
    for (let index = 0; index < decoded.length; index++) bytes[offset + index] = decoded.charCodeAt(index);
    offset = chunk.nextOffset;
  }
  const digest = Array.from(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  signal?.throwIfAborted();
  if (digest !== image.contentDigest || !hasImageSignature(bytes, image.mediaType)) throw new Error("CHAT_IMAGE_CONTENT_INVALID");
  return new Blob([bytes], { type: image.mediaType });
}

/** MIME metadata cannot make markup or an arbitrary binary payload previewable. */
function hasImageSignature(bytes: Uint8Array, mediaType: ChatImageGalleryEntry["mediaType"]): boolean {
  const prefix = (expected: readonly number[]) => expected.every((value, index) => bytes[index] === value);
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  if (mediaType === "image/png") return prefix([137, 80, 78, 71, 13, 10, 26, 10]);
  if (mediaType === "image/jpeg") return prefix([255, 216, 255]);
  if (mediaType === "image/gif") return ["GIF87a", "GIF89a"].includes(ascii(0, 6));
  return bytes.byteLength >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
}
