/** ADR-351/UI-174: gallery validation stays independent of lazy byte decoding. */
import wire from './chat-image-gallery.v1.validator.mjs';
import { validateChatImageGallery } from './chat-image-gallery-semantics.mjs';

/** Validate catalog identity, contiguous order and its authoritative count. */
export function parseChatImageGallery(value) {
  if (!wire(value)) throw new Error('CHAT_IMAGE_GALLERY_INVALID');
  validateChatImageGallery(value);
  return structuredClone(value);
}
