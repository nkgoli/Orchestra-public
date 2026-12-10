/** Defines admission and retrieval of human-supplied project attachments. Stored input, message references and verified workspace copies retain the same content identity. */
export const MAX_PROJECT_INPUT_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Maximum admitted image body the desktop may decode for an inline preview. */
export const MAX_PROJECT_INPUT_ATTACHMENT_PREVIEW_BYTES = 4 * 1024 * 1024;

/** Identifies admitted input with a safe display name, detected media type and integrity metadata. */
export interface ProjectInputAttachmentReference {
  readonly attachmentId: string;
  readonly versionId: string;
  readonly safeName: string;
  readonly detectedMediaType: string;
  readonly byteLength: number;
  readonly contentDigest: string;
}

/** A verified project input copy addressable from inside one agent workspace. */
export interface AgentWorkspaceInputAttachment
  extends ProjectInputAttachmentReference {
  readonly relativePath: string;
}

/** Adds project and source-actor custody to an attachment that has passed admission. */
export interface StoredProjectInputAttachment
  extends ProjectInputAttachmentReference {
  readonly projectId: string;
  readonly sourceActorId: string;
  readonly createdAt: string;
  readonly admissionState: "admitted";
}

/** Owns attachment admission, message-scoped reference resolution and project cleanup. */
export interface ProjectInputAttachmentStorePort {
  /** Admits submitted bytes under a stable command identity and records their project and source actor. */
  admit(input: {
    readonly projectId: string;
    readonly sourceActorId: string;
    readonly idempotencyKey: string;
    readonly displayName: string;
    readonly declaredMediaType?: string;
    readonly bytes: Uint8Array;
    readonly createdAt: string;
  }): Promise<StoredProjectInputAttachment>;

  /** Resolves selected attachment identities under the message project and source actor. */
  resolveForMessage(input: {
    readonly projectId: string;
    readonly sourceActorId: string;
    readonly attachmentIds: readonly string[];
  }): Promise<readonly ProjectInputAttachmentReference[]>;

  /** Reads an attachment within its project scope, returning absence explicitly. */
  readBytes(input: {
    readonly projectId: string;
    readonly attachmentId: string;
  }): Promise<Uint8Array | undefined>;

  /** Idempotently removes every deletable blob and metadata record for one project. */
  deleteProject(projectId: string): Promise<void>;
}
