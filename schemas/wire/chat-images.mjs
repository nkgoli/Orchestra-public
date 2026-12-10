/** ADR-351/UI-174: one service-authored image catalog and bounded authenticated chunks. */
import wire from './chat-images.v1.validator.mjs';
export { parseChatImageGallery } from './chat-image-gallery.mjs';

/** Validate each bounded chunk's byte accounting; the consumer verifies the complete digest. */
export function parseChatImageChunk(value) {
  if (!wire({ kind: 'ChatImageChunk', value })) throw new Error('CHAT_IMAGE_CHUNK_INVALID');
  const padding = value.base64.endsWith('==') ? 2 : value.base64.endsWith('=') ? 1 : 0;
  const length = value.base64.length / 4 * 3 - padding;
  if (length < 1 || length > 786432 || value.offset >= value.byteLength ||
      value.nextOffset !== value.offset + length || value.nextOffset > value.byteLength ||
      value.complete !== (value.nextOffset === value.byteLength)) {
    throw new Error('CHAT_IMAGE_CHUNK_INVALID');
  }
  return structuredClone(value);
}
