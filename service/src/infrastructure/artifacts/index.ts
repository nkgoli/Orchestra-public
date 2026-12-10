/** Artifact payload encryption and explicit local backup adapters; key custody and backup quiescence are supplied by composition. */
export {
  BlobStoreIntegrityError,
  EncryptedFileArtifactBlobStore,
} from "./encrypted-file-blob-store.js";
export type {
  ArtifactEncryptionKeyProvider,
  EncryptedFileArtifactBlobStoreOptions,
} from "./encrypted-file-blob-store.js";
export {
  BackupIntegrityError,
  ModeABackupService,
} from "./mode-a-backup.js";
export type {
  ArtifactBackupManifest,
  BackupQuiescer,
  ModeABackupOptions,
} from "./mode-a-backup.js";
