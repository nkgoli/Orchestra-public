/** Artifact byte storage contracts: staging, digest-checked finalization, ranged reads and bounded inventory. Metadata, retention and read authorization remain caller responsibilities. */

/** Carries tenant, project and storage-policy coordinates through staging and finalization. */
export interface ArtifactSecurityBoundary {
  readonly tenantId: string;
  readonly projectId: string;
  readonly classification: readonly string[];
  readonly residency: string;
  readonly encryptionKeyRef: string;
  readonly retentionPolicyId: string;
}

/** Identifies uncommitted bytes by opaque storage reference, digest and ingestion boundary. */
export interface StagedArtifactBlob {
  readonly ingestionId: string;
  readonly opaqueRef: string;
  readonly boundary: ArtifactSecurityBoundary;
  readonly digest: string;
  readonly byteLength: number;
  readonly createdAt: string;
}

/** Records blob finalization; metadata publication remains a separate operation. */
export interface FinalizedArtifactBlob extends StagedArtifactBlob {
  readonly finalizedAt: string;
}

/** Provides a complete staged/finalized inventory for explicitly requested backup or inspection. */
export interface ArtifactBlobInventory {
  readonly staged: readonly StagedArtifactBlob[];
  readonly finalized: readonly FinalizedArtifactBlob[];
}

/** Bounds inventory traversal using an opaque continuation cursor. */
export interface ArtifactBlobPageRequest {
  /** Opaque cursor from a prior page's nextAfter; omit to start at the beginning. */
  readonly after?: string;
  /** Positive integer no greater than 1,000. */
  readonly limit: number;
}

/** Returns one bounded inventory page with a cursor only when traversal can continue. */
export interface ArtifactBlobPage<TBlob> {
  readonly blobs: readonly TBlob[];
  /** Opaque cursor for the next page; absent when this page reached the end. */
  readonly nextAfter?: string;
}

/** Owns byte storage and integrity operations independently of artifact metadata and reader authorization. */
export interface ArtifactBlobStore {
  /** Consumes incoming chunks under the supplied byte ceiling and storage boundary. */
  stage(request: {
    readonly ingestionId: string;
    readonly boundary: ArtifactSecurityBoundary;
    readonly maxBytes: number;
    readonly chunks: AsyncIterable<Uint8Array>;
    readonly now: string;
  }): Promise<StagedArtifactBlob>;
  /** Finalizes staged bytes against the expected digest before metadata can reference them. */
  finalize(request: {
    readonly staged: StagedArtifactBlob;
    readonly expectedDigest: string;
    readonly now: string;
  }): Promise<FinalizedArtifactBlob>;
  /** Reads finalized bytes or an explicit half-open range; the caller must obtain read authorization separately. */
  read(request: {
    readonly blob: FinalizedArtifactBlob;
    readonly range?: {
      readonly start: number;
      readonly endExclusive: number;
    };
  }): Promise<Uint8Array>;
  /** Checks whether finalized bytes still satisfy their recorded integrity metadata. */
  verify(blob: FinalizedArtifactBlob): Promise<boolean>;
  /** Removes uncommitted staging bytes after rejection or abandoned ingestion. */
  discardStaged(staged: StagedArtifactBlob): Promise<void>;
  /** Deletes finalized bytes after the caller has checked retention and reference policy. */
  deleteFinalized(blob: FinalizedArtifactBlob): Promise<boolean>;
  /** Pages through staging records for bounded reconciliation. */
  listStaged(
    request: ArtifactBlobPageRequest,
  ): Promise<ArtifactBlobPage<StagedArtifactBlob>>;
  /** Pages through finalized records without materializing the full inventory. */
  listFinalized(
    request: ArtifactBlobPageRequest,
  ): Promise<ArtifactBlobPage<FinalizedArtifactBlob>>;
  /** Full inventory for explicit backup/inspection flows, never periodic reconciliation. */
  inventory(): Promise<ArtifactBlobInventory>;
}
