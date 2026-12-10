/** ADR-350: screenshots from the agents' browser tests, kept by content digest so a phase review can show them after the checkout is gone. */

/** The image types a browser-test screenshot may have, detected from its bytes. */
export type ProjectEvidenceImageType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

/** One kept image: its SHA-256 (lowercase hex), detected type and size. */
export interface StoredProjectEvidence {
  readonly sha256: string;
  readonly mediaType: ProjectEvidenceImageType;
  readonly byteLength: number;
}

/** Immutable evidence images per project. The caller proves the project and the report that cites each image. */
export interface ProjectEvidenceStorePort {
  /**
   * Keeps one image whose bytes hash to `sha256`. Returns undefined, keeping nothing, when the bytes
   * are not a supported image, exceed `maxBytes` or do not match the digest.
   */
  keep(projectId: string, input: { readonly sha256: string; readonly bytes: Uint8Array; readonly maxBytes: number }): Promise<StoredProjectEvidence | undefined>;
  /** Reads a kept image after verifying it against its digest; undefined when it was never kept. */
  read(projectId: string, sha256: string): Promise<(StoredProjectEvidence & { readonly bytes: Uint8Array }) | undefined>;
  /** Removes the project's evidence as part of explicit project deletion. */
  deleteProject(projectId: string): Promise<void>;
}

/** The type of a supported screenshot from its leading bytes; undefined for anything else. */
export function projectEvidenceImageType(bytes: Uint8Array): ProjectEvidenceImageType | undefined {
  const starts = (...prefix: number[]) => bytes.length >= prefix.length && prefix.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes.length >= 12 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return undefined;
}

/** A content digest as the store names it: 64 lowercase hexadecimal characters. */
export function isProjectEvidenceDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}
