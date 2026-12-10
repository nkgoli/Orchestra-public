/** ADR-351/UI-174: generated-image metadata and bounded byte transport. */
export type { ChatImageGalleryEntry, ChatImageGalleryProjection, ChatImageChunk } from './cockpit.v1.js';
import type { ChatImageGalleryProjection, ChatImageChunk } from './cockpit.v1.js';
/** Validate catalog identity, contiguous order, and its authoritative count. */
export function parseChatImageGallery(value: unknown): ChatImageGalleryProjection;
/** Validate each bounded chunk's byte accounting; the consumer verifies the complete digest. */
export function parseChatImageChunk(value: unknown): ChatImageChunk;
