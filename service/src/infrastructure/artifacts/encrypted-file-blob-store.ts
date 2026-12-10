/** Filesystem artifact payloads encrypted with AES-GCM and addressed within their security boundary. JSON descriptors track staged/finalized state; callers own authorization and referenced-artifact lifecycle. */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  ArtifactBlobInventory,
  ArtifactBlobPage,
  ArtifactBlobPageRequest,
  ArtifactBlobStore,
  ArtifactSecurityBoundary,
  FinalizedArtifactBlob,
  StagedArtifactBlob,
} from "../../ports/index.js";

const MAGIC = Buffer.from("ORCHBLB1", "ascii");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface ArtifactEncryptionKeyProvider {
  resolveKey(keyRef: string): Promise<Uint8Array>;
}

export interface EncryptedFileArtifactBlobStoreOptions {
  readonly dataRoot: string;
  readonly keys: ArtifactEncryptionKeyProvider;
  /** Test/chaos seam used by the process-kill boundary battery. */
  readonly checkpoint?: (
    boundary:
      | "stage_descriptor_durable"
      | "stage_ciphertext_durable"
      | "final_descriptor_durable"
      | "final_ciphertext_promoted",
  ) => void;
}

interface StoredDescriptor {
  readonly state: "staged" | "finalized";
  readonly ingestionId: string;
  readonly opaqueRef: string;
  readonly boundary: ArtifactSecurityBoundary;
  readonly digest: string;
  readonly byteLength: number;
  readonly createdAt: string;
  readonly finalizedAt?: string;
}

/** Identify descriptor, ciphertext, quota and security-boundary violations. */
export class BlobStoreIntegrityError extends Error {
  override readonly name = "BlobStoreIntegrityError";
}

/** Stage encrypted payloads, verify them before promotion and validate descriptor/digest bindings on reads. */
export class EncryptedFileArtifactBlobStore implements ArtifactBlobStore {
  readonly #root: string;
  readonly #stagingRoot: string;
  readonly #finalRoot: string;
  readonly #keys: ArtifactEncryptionKeyProvider;
  readonly #checkpoint:
    | EncryptedFileArtifactBlobStoreOptions["checkpoint"]
    | undefined;

  /** Resolve the store roots and retain key resolution plus the crash-test checkpoint seam. */
  constructor(options: EncryptedFileArtifactBlobStoreOptions) {
    this.#root = resolve(options.dataRoot);
    this.#stagingRoot = join(this.#root, "staging");
    this.#finalRoot = join(this.#root, "blobs");
    this.#keys = options.keys;
    this.#checkpoint = options.checkpoint;
  }

  /** Buffer input within its authorized byte quota, derive an ingestion-scoped address and durably write descriptor then ciphertext. */
  async stage(request: {
    readonly ingestionId: string;
    readonly boundary: ArtifactSecurityBoundary;
    readonly maxBytes: number;
    readonly chunks: AsyncIterable<Uint8Array>;
    readonly now: string;
  }): Promise<StagedArtifactBlob> {
    validateBoundary(request.boundary);
    if (
      request.ingestionId.length === 0 ||
      request.maxBytes < 1 ||
      !Number.isFinite(Date.parse(request.now))
    ) {
      throw new BlobStoreIntegrityError("invalid staging request");
    }
    const key = await this.#key(request.boundary.encryptionKeyRef);
    const pieces: Buffer[] = [];
    let byteLength = 0;
    const digest = createHash("sha256");
    for await (const chunk of request.chunks) {
      if (!(chunk instanceof Uint8Array)) {
        throw new BlobStoreIntegrityError("blob chunk is not bytes");
      }
      byteLength += chunk.byteLength;
      if (byteLength > request.maxBytes) {
        throw new BlobStoreIntegrityError("blob exceeds authorized quota");
      }
      const piece = Buffer.from(chunk);
      digest.update(piece);
      pieces.push(piece);
    }
    const plaintext = Buffer.concat(pieces, byteLength);
    const contentDigest = `sha256:${digest.digest("hex")}`;
    const opaqueRef = this.#opaqueRef(
      key,
      request.boundary,
      `stage:${request.ingestionId}`,
    );
    const descriptor: StoredDescriptor = {
      state: "staged",
      ingestionId: request.ingestionId,
      opaqueRef,
      boundary: structuredClone(request.boundary),
      digest: contentDigest,
      byteLength,
      createdAt: request.now,
    };
    await this.#ensureRoots();
    try {
      await durableExclusiveWrite(
        this.#descriptorPath(this.#stagingRoot, opaqueRef),
        Buffer.from(JSON.stringify(descriptor), "utf8"),
      );
      this.#checkpoint?.("stage_descriptor_durable");
      try {
        await durableExclusiveWrite(
          this.#dataPath(this.#stagingRoot, opaqueRef),
          encrypt(plaintext, key),
        );
        this.#checkpoint?.("stage_ciphertext_durable");
      } catch (error) {
        await unlinkIfPresent(
          this.#descriptorPath(this.#stagingRoot, opaqueRef),
        );
        throw error;
      }
    } finally {
      plaintext.fill(0);
      key.fill(0);
    }
    return descriptorToStaged(descriptor);
  }

  /** Verify staged bytes before promotion; deduplicate only an intact final blob with the same content and security boundary. */
  async finalize(request: {
    readonly staged: StagedArtifactBlob;
    readonly expectedDigest: string;
    readonly now: string;
  }): Promise<FinalizedArtifactBlob> {
    if (
      request.expectedDigest !== request.staged.digest ||
      !Number.isFinite(Date.parse(request.now))
    ) {
      throw new BlobStoreIntegrityError("staged digest mismatch");
    }
    const key = await this.#key(request.staged.boundary.encryptionKeyRef);
    try {
      const bytes = await this.#decryptAt(this.#stagingRoot, request.staged, key);
      try {
        if (
          digestBytes(bytes) !== request.staged.digest ||
          bytes.byteLength !== request.staged.byteLength
        ) {
          throw new BlobStoreIntegrityError("staged ciphertext failed verification");
        }
      } finally {
        bytes.fill(0);
      }
      const opaqueRef = this.#opaqueRef(
        key,
        request.staged.boundary,
        `final:${request.staged.digest}`,
      );
      const finalized: FinalizedArtifactBlob = {
        ...request.staged,
        opaqueRef,
        finalizedAt: request.now,
      };
      await this.#ensureRoots();
      const finalData = this.#dataPath(this.#finalRoot, opaqueRef);
      const finalDescriptor = this.#descriptorPath(this.#finalRoot, opaqueRef);
      try {
        await readFile(finalDescriptor);
        const existing = await this.#readDescriptor(this.#finalRoot, opaqueRef);
        if (!sameFinalBlob(existing, finalized)) {
          throw new BlobStoreIntegrityError(
            "content address collides outside its security boundary",
          );
        }
        if (!(await this.verify(finalized))) {
          throw new BlobStoreIntegrityError("existing final blob is corrupt");
        }
        await this.discardStaged(request.staged);
        return finalized;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      await durableExclusiveWrite(
        finalDescriptor,
        Buffer.from(
          JSON.stringify({
            ...finalized,
            state: "finalized",
          } satisfies StoredDescriptor),
          "utf8",
        ),
      );
      this.#checkpoint?.("final_descriptor_durable");
      try {
        await rename(
          this.#dataPath(this.#stagingRoot, request.staged.opaqueRef),
          finalData,
        );
        this.#checkpoint?.("final_ciphertext_promoted");
      } catch (error) {
        await unlinkIfPresent(finalDescriptor);
        throw error;
      }
      await unlinkIfPresent(
        this.#descriptorPath(this.#stagingRoot, request.staged.opaqueRef),
      );
      return finalized;
    } finally {
      key.fill(0);
    }
  }

  /** Decrypt and verify the full final payload before returning it or copying an authorized byte range. */
  async read(request: {
    readonly blob: FinalizedArtifactBlob;
    readonly range?: {
      readonly start: number;
      readonly endExclusive: number;
    };
  }): Promise<Uint8Array> {
    const key = await this.#key(request.blob.boundary.encryptionKeyRef);
    try {
      const bytes = await this.#decryptAt(this.#finalRoot, request.blob, key);
      if (
        digestBytes(bytes) !== request.blob.digest ||
        bytes.byteLength !== request.blob.byteLength
      ) {
        bytes.fill(0);
        throw new BlobStoreIntegrityError("final blob failed integrity check");
      }
      if (request.range === undefined) return bytes;
      const { start, endExclusive } = request.range;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(endExclusive) ||
        start < 0 ||
        endExclusive <= start ||
        endExclusive > bytes.byteLength
      ) {
        bytes.fill(0);
        throw new BlobStoreIntegrityError("invalid blob range");
      }
      const selected = Buffer.from(bytes.subarray(start, endExclusive));
      bytes.fill(0);
      return selected;
    } finally {
      key.fill(0);
    }
  }

  /** Probe a final blob through the normal integrity-checked read and clear the returned plaintext buffer. */
  async verify(blob: FinalizedArtifactBlob): Promise<boolean> {
    try {
      const bytes = await this.read({ blob });
      bytes.fill(0);
      return true;
    } catch {
      return false;
    }
  }

  /** Remove both staged files, treating already-missing files as completed cleanup. */
  async discardStaged(staged: StagedArtifactBlob): Promise<void> {
    await Promise.all([
      unlinkIfPresent(this.#dataPath(this.#stagingRoot, staged.opaqueRef)),
      unlinkIfPresent(this.#descriptorPath(this.#stagingRoot, staged.opaqueRef)),
    ]);
  }

  /** Remove final ciphertext and metadata, reporting whether either file existed. */
  async deleteFinalized(blob: FinalizedArtifactBlob): Promise<boolean> {
    const dataPath = this.#dataPath(this.#finalRoot, blob.opaqueRef);
    const descriptorPath = this.#descriptorPath(
      this.#finalRoot,
      blob.opaqueRef,
    );
    let removed = false;
    try {
      await unlink(dataPath);
      removed = true;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    try {
      await unlink(descriptorPath);
      removed = true;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return removed;
  }

  /** Read both descriptor inventories without claiming their ciphertext has been verified. */
  async inventory(): Promise<ArtifactBlobInventory> {
    await this.#ensureRoots();
    const [staged, finalized] = await Promise.all([
      this.#readInventory(this.#stagingRoot, "staged"),
      this.#readInventory(this.#finalRoot, "finalized"),
    ]);
    return {
      staged: staged.map(descriptorToStaged),
      finalized: finalized.map(descriptorToFinalized),
    };
  }

  /** Return a bounded staged-descriptor page using an opaque-reference cursor. */
  async listStaged(
    request: ArtifactBlobPageRequest,
  ): Promise<ArtifactBlobPage<StagedArtifactBlob>> {
    validateBlobPageRequest(request);
    return this.#readInventoryPage(this.#stagingRoot, "staged", request).then(
      ({ descriptors, nextAfter }) => ({
        blobs: descriptors.map(descriptorToStaged),
        ...(nextAfter === undefined ? {} : { nextAfter }),
      }),
    );
  }

  /** Return a bounded finalized-descriptor page with its next opaque-reference cursor. */
  async listFinalized(
    request: ArtifactBlobPageRequest,
  ): Promise<ArtifactBlobPage<FinalizedArtifactBlob>> {
    validateBlobPageRequest(request);
    return this.#readInventoryPage(this.#finalRoot, "finalized", request).then(
      ({ descriptors, nextAfter }) => ({
        blobs: descriptors.map(descriptorToFinalized),
        ...(nextAfter === undefined ? {} : { nextAfter }),
      }),
    );
  }

  /** Read sorted descriptor files and require every entry to match the requested inventory state. */
  async #readInventory(
    root: string,
    state: StoredDescriptor["state"],
  ): Promise<StoredDescriptor[]> {
    const names = await readdir(root);
    const descriptors: StoredDescriptor[] = [];
    for (const name of names
      .filter((candidate) => candidate.endsWith(".json"))
      .sort()) {
      const opaqueRef = name.slice(0, -5);
      const descriptor = await this.#readDescriptor(root, opaqueRef);
      if (descriptor.state !== state) {
        throw new BlobStoreIntegrityError("blob inventory state mismatch");
      }
      descriptors.push(descriptor);
    }
    return descriptors;
  }

  /** Enumerate/sort descriptor names, then read only the selected page after the exclusive cursor. */
  async #readInventoryPage(
    root: string,
    state: StoredDescriptor["state"],
    request: ArtifactBlobPageRequest,
  ): Promise<{
    readonly descriptors: readonly StoredDescriptor[];
    readonly nextAfter?: string;
  }> {
    await this.#ensureRoots();

    const opaqueRefs = (await readdir(root))
      .filter((candidate) => candidate.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .filter(
        (opaqueRef) =>
          request.after === undefined || opaqueRef > request.after,
      )
      .sort();
    const selected = opaqueRefs.slice(0, request.limit);
    const descriptors: StoredDescriptor[] = [];
    for (const opaqueRef of selected) {
      const descriptor = await this.#readDescriptor(root, opaqueRef);
      if (descriptor.state !== state) {
        throw new BlobStoreIntegrityError("blob inventory state mismatch");
      }
      descriptors.push(descriptor);
    }
    const last =
      opaqueRefs.length > selected.length ? selected.at(-1) : undefined;
    return {
      descriptors,
      ...(last === undefined ? {} : { nextAfter: last }),
    };
  }

  /** Bind parsed metadata to its filename and validate boundary, digest, byte length and creation time. */
  async #readDescriptor(
    root: string,
    opaqueRef: string,
  ): Promise<StoredDescriptor> {
    const value: unknown = JSON.parse(
      await readFile(this.#descriptorPath(root, opaqueRef), "utf8"),
    );
    if (!isStoredDescriptor(value) || value.opaqueRef !== opaqueRef) {
      throw new BlobStoreIntegrityError("invalid blob descriptor");
    }
    validateOpaqueRef(opaqueRef);
    validateBoundary(value.boundary);
    if (
      !/^sha256:[a-f0-9]{64}$/i.test(value.digest) ||
      !Number.isSafeInteger(value.byteLength) ||
      value.byteLength < 0 ||
      !Number.isFinite(Date.parse(value.createdAt))
    ) {
      throw new BlobStoreIntegrityError("invalid blob descriptor bounds");
    }
    return value;
  }

  /** Require descriptor equality and exact ciphertext framing size before authenticating/decrypting the file. */
  async #decryptAt(
    root: string,
    blob: Pick<
      StagedArtifactBlob,
      "opaqueRef" | "digest" | "byteLength" | "boundary"
    >,
    key: Buffer,
  ): Promise<Buffer> {
    const descriptor = await this.#readDescriptor(root, blob.opaqueRef);
    if (
      descriptor.digest !== blob.digest ||
      descriptor.byteLength !== blob.byteLength ||
      canonicalBoundary(descriptor.boundary) !==
        canonicalBoundary(blob.boundary)
    ) {
      throw new BlobStoreIntegrityError("blob descriptor binding mismatch");
    }
    const path = this.#dataPath(root, blob.opaqueRef);
    const information = await stat(path);
    const expectedCiphertextBytes =
      MAGIC.byteLength + NONCE_BYTES + TAG_BYTES + blob.byteLength;
    if (
      !information.isFile() ||
      information.size !== expectedCiphertextBytes
    ) {
      throw new BlobStoreIntegrityError(
        "encrypted blob size does not match its authorized descriptor",
      );
    }
    return decrypt(await readFile(path), key);
  }

  /** Copy the resolved data-encryption key and require exactly 256 bits. */
  async #key(keyRef: string): Promise<Buffer> {
    const resolved = Buffer.from(await this.#keys.resolveKey(keyRef));
    if (resolved.byteLength !== 32) {
      resolved.fill(0);
      throw new BlobStoreIntegrityError("artifact DEK must be 256 bits");
    }
    return resolved;
  }

  /** Use a keyed address over canonical security boundary and stage/content identity, preventing cross-boundary deduplication. */
  #opaqueRef(
    key: Buffer,
    boundary: ArtifactSecurityBoundary,
    identity: string,
  ): string {
    return createHmac("sha256", key)
      .update(canonicalBoundary(boundary))
      .update("\0")
      .update(identity)
      .digest("hex");
  }

  /** Build a ciphertext filename only from a validated opaque hexadecimal reference. */
  #dataPath(root: string, opaqueRef: string): string {
    validateOpaqueRef(opaqueRef);
    return join(root, `${opaqueRef}.blob`);
  }

  /** Build a metadata filename only from a validated opaque hexadecimal reference. */
  #descriptorPath(root: string, opaqueRef: string): string {
    validateOpaqueRef(opaqueRef);
    return join(root, `${opaqueRef}.json`);
  }

  /** Create separate staging/final directories with restrictive requested modes where supported. */
  async #ensureRoots(): Promise<void> {
    await Promise.all([
      mkdir(this.#stagingRoot, { recursive: true, mode: 0o700 }),
      mkdir(this.#finalRoot, { recursive: true, mode: 0o700 }),
    ]);
  }
}

/** Encode magic, a fresh GCM nonce, authentication tag and ciphertext in the blob format. */
function encrypt(plaintext: Buffer, key: Buffer): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, nonce, tag, ciphertext]);
}

/** Validate framing and authenticate the GCM tag before returning the decrypted payload. */
function decrypt(payload: Buffer, key: Buffer): Buffer {
  if (
    payload.byteLength < MAGIC.byteLength + NONCE_BYTES + TAG_BYTES ||
    !payload.subarray(0, MAGIC.byteLength).equals(MAGIC)
  ) {
    throw new BlobStoreIntegrityError("invalid encrypted blob header");
  }
  const nonceStart = MAGIC.byteLength;
  const tagStart = nonceStart + NONCE_BYTES;
  const ciphertextStart = tagStart + TAG_BYTES;
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    payload.subarray(nonceStart, tagStart),
  );
  decipher.setAuthTag(payload.subarray(tagStart, ciphertextStart));
  return Buffer.concat([
    decipher.update(payload.subarray(ciphertextStart)),
    decipher.final(),
  ]);
}

/** Create without overwriting an existing file, sync its bytes and always close the handle. */
async function durableExclusiveWrite(path: string, bytes: Buffer): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Ignore only missing-file cleanup; permission and storage errors still propagate. */
async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/** Recognize ENOENT without treating other filesystem failures as absence. */
function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

/** Produce the prefixed SHA-256 content digest used by blob descriptors. */
function digestBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Require nonempty security-boundary coordinates and at least one classification. */
function validateBoundary(boundary: ArtifactSecurityBoundary): void {
  if (
    [
      boundary.tenantId,
      boundary.projectId,
      boundary.residency,
      boundary.encryptionKeyRef,
      boundary.retentionPolicyId,
    ].some((value) => value.length === 0) ||
    boundary.classification.length === 0
  ) {
    throw new BlobStoreIntegrityError("incomplete artifact security boundary");
  }
}

/** Require the fixed lowercase hexadecimal address format before filesystem path construction. */
function validateOpaqueRef(value: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw new BlobStoreIntegrityError("invalid opaque blob reference");
  }
}

/** Bound inventory pages to 1000 entries and require a correctly shaped cursor. */
function validateBlobPageRequest(request: ArtifactBlobPageRequest): void {
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 1_000 ||
    (request.after !== undefined && !/^[a-f0-9]{64}$/.test(request.after))
  ) {
    throw new TypeError("invalid artifact blob page request");
  }
}

/** Serialize every deduplication boundary coordinate with classification order normalized. */
function canonicalBoundary(boundary: ArtifactSecurityBoundary): string {
  return JSON.stringify({
    classification: [...boundary.classification].sort(),
    encryptionKeyRef: boundary.encryptionKeyRef,
    projectId: boundary.projectId,
    residency: boundary.residency,
    retentionPolicyId: boundary.retentionPolicyId,
    tenantId: boundary.tenantId,
  });
}

/** Project public staging metadata with a copied security boundary. */
function descriptorToStaged(
  descriptor: StoredDescriptor,
): StagedArtifactBlob {
  return {
    ingestionId: descriptor.ingestionId,
    opaqueRef: descriptor.opaqueRef,
    boundary: structuredClone(descriptor.boundary),
    digest: descriptor.digest,
    byteLength: descriptor.byteLength,
    createdAt: descriptor.createdAt,
  };
}

/** Require finalization metadata before exposing a final blob projection. */
function descriptorToFinalized(
  descriptor: StoredDescriptor,
): FinalizedArtifactBlob {
  if (descriptor.finalizedAt === undefined) {
    throw new BlobStoreIntegrityError("final descriptor has no finalization time");
  }
  return {
    ...descriptorToStaged(descriptor),
    finalizedAt: descriptor.finalizedAt,
  };
}

/** Compare final state, content and security boundary independently of ingestion identity. */
function sameFinalBlob(
  descriptor: StoredDescriptor,
  blob: FinalizedArtifactBlob,
): boolean {
  return (
    descriptor.state === "finalized" &&
    descriptor.digest === blob.digest &&
    descriptor.byteLength === blob.byteLength &&
    canonicalBoundary(descriptor.boundary) ===
      canonicalBoundary(blob.boundary)
  );
}

/** Check the descriptor’s basic runtime shape before deeper bounds and boundary validation. */
function isStoredDescriptor(value: unknown): value is StoredDescriptor {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<StoredDescriptor>;
  return (
    (candidate.state === "staged" || candidate.state === "finalized") &&
    typeof candidate.ingestionId === "string" &&
    typeof candidate.opaqueRef === "string" &&
    typeof candidate.digest === "string" &&
    typeof candidate.byteLength === "number" &&
    typeof candidate.createdAt === "string" &&
    typeof candidate.boundary === "object" &&
    candidate.boundary !== null
  );
}
