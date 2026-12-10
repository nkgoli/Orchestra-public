/** ADR-353: the stores a project archive reads and restores beyond the event store, Git custody and usage telemetry. */

/** One per-project file store as an archive carries it: the files under its folder for the project. */
export interface ProjectArchiveFilesPort {
  /** Copy every store's files for the project into `destination/files/<store>/…`; links and devices are refused. */
  exportProject(projectId: string, destination: string): Promise<{ readonly files: number; readonly bytes: number }>;
  /** True when any store already holds files for the project. */
  occupied(projectId: string): Promise<boolean>;
  /** Move `source/files/<store>/…` into the stores for the project; an unknown store is refused. */
  restoreProject(projectId: string, source: string): Promise<void>;
  /** Remove the project's files from every store, after a restore that did not finish. */
  discardProject(projectId: string): Promise<void>;
}

/** ADR-043/353: the issuer trust records that verify context receipts and checkpoints. */
export interface ContextSigningTrustPort {
  /** This installation's public key, the only one that signs. */
  currentKey(): { readonly keyId: string; readonly publicKey: string };
  /**
   * Record an archive's public key as verification-only, so the records that arrived with the
   * project still verify. The key ID must be the key's own; a key that is already trusted is kept.
   */
  trust(input: { readonly projectId: string; readonly keyId: string; readonly publicKey: string }): Promise<void>;
}
