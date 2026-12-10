/** ADR-350: browser-test screenshots under hashed project directories, named by their SHA-256. Writes install a complete file atomically; reads verify size, digest and type before returning bytes. */
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isProjectEvidenceDigest,
  projectEvidenceImageType,
  type ProjectEvidenceStorePort,
  type StoredProjectEvidence,
} from "../../ports/index.js";

/** No kept screenshot is read beyond the largest size a person may allow (ADR-327). */
const MAX_READ_BYTES = 64 * 1024 * 1024;

/** Immutable, content-addressed images. Callers prove project authority and the report that cites each image. */
export class FileProjectEvidenceStore implements ProjectEvidenceStorePort {
  /** Retain the configured evidence root; nothing is created until an image is kept. */
  constructor(readonly root: string) {}
  /** Map project identity to a fixed hexadecimal directory component rather than a caller-supplied path. */
  #directory(projectId: string): string {
    return join(this.root, createHash("sha256").update(projectId).digest("hex"));
  }
  /** Keep a supported image whose bytes match its digest; a concurrent identical write reuses the winner. */
  async keep(projectId: string, input: { readonly sha256: string; readonly bytes: Uint8Array; readonly maxBytes: number }): Promise<StoredProjectEvidence | undefined> {
    const { sha256, bytes } = input;
    if (!isProjectEvidenceDigest(sha256) || bytes.byteLength < 1 || bytes.byteLength > Math.min(input.maxBytes, MAX_READ_BYTES)) return undefined;
    const mediaType = projectEvidenceImageType(bytes);
    if (mediaType === undefined || createHash("sha256").update(bytes).digest("hex") !== sha256) return undefined;
    const directory = this.#directory(projectId);
    await mkdir(directory, { recursive: true });
    if ((await lstat(directory)).isSymbolicLink()) throw new Error("PROJECT_EVIDENCE_PATH_REFUSED");
    const target = join(directory, sha256);
    const temporary = join(directory, `${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: "wx" });
      // Link the complete file into place; an existing winner with the same digest is verified instead.
      try { await link(temporary, target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (await this.read(projectId, sha256) === undefined) throw new Error("PROJECT_EVIDENCE_CHANGED");
      }
    } finally { await rm(temporary, { force: true }); }
    return { sha256, mediaType, byteLength: bytes.byteLength };
  }
  /** Read a kept image, rejecting links, changed bytes and anything that is no longer a supported image. */
  async read(projectId: string, sha256: string): Promise<(StoredProjectEvidence & { readonly bytes: Uint8Array }) | undefined> {
    if (!isProjectEvidenceDigest(sha256)) return undefined;
    const path = join(this.#directory(projectId), sha256);
    const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (metadata === undefined) return undefined;
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 1 || metadata.size > MAX_READ_BYTES) throw new Error("PROJECT_EVIDENCE_CHANGED");
    const bytes = new Uint8Array(await readFile(path));
    const mediaType = projectEvidenceImageType(bytes);
    if (bytes.byteLength !== metadata.size || mediaType === undefined || createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new Error("PROJECT_EVIDENCE_CHANGED");
    }
    return { sha256, mediaType, byteLength: bytes.byteLength, bytes };
  }
  /** Remove this project's hashed evidence directory when its owner authorizes cleanup. */
  async deleteProject(projectId: string): Promise<void> {
    await rm(this.#directory(projectId), { recursive: true, force: true });
  }
}
