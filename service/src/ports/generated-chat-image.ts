/** ADR-351/UI-157/UI-174: private custody of generated images; public coordinates come from chat-images wire schemas. */
import type { ChatImageChunk, ChatImageGalleryEntry, ChatImageGalleryProjection } from "@orchestra/schemas/wire";

/** Fixed wire/storage protection bounds, independent of the human's generated-image size limit. */
export const CHAT_IMAGE_CHUNK_BYTES = 786_432;
export const MAX_CHAT_IMAGE_BYTES = 64 * 1024 * 1024;
export const MAX_CHAT_IMAGE_GALLERY_ENTRIES = 4_096;

/** Only the live generating Task may publish; immutable content keeps its original exact custody. */
export interface GeneratedChatImagePublication {
  readonly projectId: string;
  readonly attemptId: string;
  readonly requestKey: string;
  readonly agentId: string;
  readonly workItemId: string;
  readonly createdAt: string;
  readonly safeName: string;
  readonly mediaType: ChatImageGalleryEntry["mediaType"];
  readonly bytes: Uint8Array;
  readonly contentDigest: string;
  /** Recheck the generating Task after content custody finishes, immediately before metadata publication. */
  readonly assertCurrent?: () => Promise<void>;
}

/** The application authorizes the project before reading; the adapter never accepts paths or URLs. */
export interface GeneratedChatImageStorePort {
  publish(input: GeneratedChatImagePublication): Promise<{ readonly imageId: string; readonly published: boolean }>;
  gallery(projectId: string): Promise<ChatImageGalleryProjection | undefined>;
  chunk(projectId: string, imageId: string, offset: number): Promise<ChatImageChunk | undefined>;
  deleteProject(projectId: string): Promise<void>;
}
