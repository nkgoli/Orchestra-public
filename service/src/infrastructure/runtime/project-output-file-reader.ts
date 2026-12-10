/** Read bounded text/media previews beneath a caller-authorized project, attempt or submitted-output root. Resolve path containment and reject unsupported file formats before returning content. */
import { lstat, open, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort, type SubmittedOutputReference } from "../../domain/index.js";

// ADR-327: the text preview (1 MiB) and media (30 MiB) bounds are the human's outputPreviewMegabytes and outputMediaMegabytes.
// ADR-488: WebP too, as image models often return it and designs show it.
const MEDIA_TYPES = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"], [".pdf", "application/pdf"],
]);
const ALLOWED_EXTENSIONS: ReadonlyMap<string, readonly [string, string]> =
  new Map([
    [".css", ["text/css", "css"]],
    [".csv", ["text/csv", "text"]],
    [".tsv", ["text/tab-separated-values", "text"]],
    [".html", ["text/html", "html"]],
    [".js", ["text/javascript", "javascript"]],
    [".json", ["application/json", "json"]],
    [".jsx", ["text/jsx", "jsx"]],
    [".log", ["text/plain", "text"]],
    [".md", ["text/markdown", "markdown"]],
    [".mjs", ["text/javascript", "javascript"]],
    [".svg", ["image/svg+xml", "xml"]],
    [".ts", ["text/typescript", "typescript"]],
    [".tsx", ["text/tsx", "tsx"]],
    [".txt", ["text/plain", "text"]],
  ]);

/** Expose stable preview refusal codes without including file contents. */
export class ProjectOutputFileError extends Error {
  override readonly name = "ProjectOutputFileError";
  readonly code: string;

  /** Preserve the preview failure code for transport/UI handling. */
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** UI-160/166: bounded reads beneath the authorized project or exact attempt root. */
export class ProjectOutputFileReader {
  readonly #rootFor: (
    projectId: string,
    attemptId?: string,
    output?: SubmittedOutputReference,
  ) => string | undefined | Promise<string | undefined>;
  readonly #limits: AdjustableLimitsPort;

  /** Delegate root authorization to the injected project/attempt/output binding resolver; the size bounds are read at each read. */
  constructor(rootFor: (
    projectId: string,
    attemptId?: string,
    output?: SubmittedOutputReference,
  ) => string | undefined | Promise<string | undefined>, limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS) {
    this.#rootFor = rootFor;
    this.#limits = limits;
  }

  /** Select one authorized root and require a contained regular file, rejecting a symlink at the requested leaf. */
  async #resolve(projectId: string, relativePath: string, attemptId?: string, output?: SubmittedOutputReference) {
    validateRelativePath(relativePath);
    if (attemptId !== undefined && output !== undefined) throw new ProjectOutputFileError("OUTPUT_FILE_PATH_REFUSED");
    const configuredRoot = await this.#rootFor(projectId, attemptId, output);
    if (configuredRoot === undefined) {
      throw new ProjectOutputFileError("OUTPUT_FILE_ROOT_UNAVAILABLE");
    }
    const root = await realpath(configuredRoot).catch(() => {
      throw new ProjectOutputFileError("OUTPUT_FILE_ROOT_UNAVAILABLE");
    });
    const candidate = resolve(root, relativePath);
    if (!isInside(root, candidate)) {
      throw new ProjectOutputFileError("OUTPUT_FILE_PATH_REFUSED");
    }
    const candidateMetadata = await lstat(candidate).catch(() => {
      throw new ProjectOutputFileError("OUTPUT_FILE_NOT_FOUND");
    });
    if (candidateMetadata.isSymbolicLink()) {
      throw new ProjectOutputFileError("OUTPUT_FILE_PATH_REFUSED");
    }
    const resolved = await realpath(candidate).catch(() => {
      throw new ProjectOutputFileError("OUTPUT_FILE_NOT_FOUND");
    });
    if (!isInside(root, resolved)) {
      throw new ProjectOutputFileError("OUTPUT_FILE_PATH_REFUSED");
    }
    const metadata = await lstat(resolved);
    if (!metadata.isFile()) {
      throw new ProjectOutputFileError("OUTPUT_FILE_PATH_REFUSED");
    }
    return { root, resolved, metadata };
  }

  /** Read complete bounded media with file-identity/change checks and validate its signature/dimensions. */
  async readMedia(projectId: string, relativePath: string, attemptId?: string, output?: SubmittedOutputReference) {
    const { resolved, metadata: admitted } = await this.#resolve(projectId, relativePath, attemptId, output);
    const mediaType = MEDIA_TYPES.get(extname(resolved).toLowerCase());
    if (mediaType === undefined) {
      throw new ProjectOutputFileError("OUTPUT_FILE_FORMAT_UNSUPPORTED");
    }
    const handle = await open(resolved, "r");
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile()) throw new ProjectOutputFileError("OUTPUT_FILE_PATH_REFUSED");
      if (metadata.ino !== admitted.ino || metadata.dev !== admitted.dev) {
        throw new ProjectOutputFileError("OUTPUT_FILE_CHANGED");
      }
      if (metadata.size > limitAmount(this.#limits, "outputMediaMegabytes")) {
        throw new ProjectOutputFileError("OUTPUT_FILE_TOO_LARGE");
      }
      // Read one extra byte: an actively written file must never become a truncated preview.
      const bytes = Buffer.alloc(metadata.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const result = await handle.read(bytes, length, bytes.length - length, length);
        if (result.bytesRead === 0) break;
        length += result.bytesRead;
      }
      const after = await handle.stat();
      if (length !== metadata.size || after.size !== metadata.size || after.mtimeMs !== metadata.mtimeMs) {
        throw new ProjectOutputFileError("OUTPUT_FILE_CHANGED");
      }
      const content = bytes.subarray(0, length);
      if (!matchesMedia(content, mediaType)) {
        throw new ProjectOutputFileError("OUTPUT_FILE_FORMAT_UNSUPPORTED");
      }
      return { content, mediaType };
    } finally {
      await handle.close();
    }
  }

  /** Return a bounded text prefix with explicit truncation metadata; reject NUL-containing or unsupported formats. */
  async read(projectId: string, relativePath: string, attemptId?: string, output?: SubmittedOutputReference) {
    const { root, resolved, metadata } = await this.#resolve(projectId, relativePath, attemptId, output);
    const format = ALLOWED_EXTENSIONS.get(extname(resolved).toLocaleLowerCase());
    if (format === undefined) {
      throw new ProjectOutputFileError("OUTPUT_FILE_FORMAT_UNSUPPORTED");
    }
    const previewBytes = limitAmount(this.#limits, "outputPreviewMegabytes");
    const byteLimit = Math.min(metadata.size, previewBytes + 1);
    const bytes = Buffer.alloc(byteLimit);
    const handle = await open(resolved, "r");
    try {
      const result = await handle.read(bytes, 0, byteLimit, 0);
      const bounded = bytes.subarray(0, result.bytesRead);
      if (bounded.includes(0)) {
        throw new ProjectOutputFileError("OUTPUT_FILE_FORMAT_UNSUPPORTED");
      }
      return {
        relativePath: relative(root, resolved).split(sep).join("/"),
        content: bounded.subarray(0, previewBytes).toString("utf8"),
        mediaType: format[0],
        language: format[1],
        byteLength: metadata.size,
        truncated: metadata.size > previewBytes,
      };
    } finally {
      await handle.close();
    }
  }
}

/** Screen supported media headers and image dimensions; this is not a full document/image decoder. */
function matchesMedia(bytes: Buffer, mediaType: string): boolean {
  switch (mediaType) {
    case "image/png": return bytes.length >= 24
      && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      && bytes.subarray(12, 16).toString("ascii") === "IHDR"
      && boundedDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    case "image/jpeg": return boundedJpeg(bytes);
    case "image/gif": return bytes.length >= 10 && /^GIF8[79]a$/u.test(bytes.subarray(0, 6).toString("ascii"))
      && boundedDimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
    case "image/webp": return boundedWebp(bytes);
    case "application/pdf": return /^%PDF-\d\.\d/u.test(bytes.subarray(0, 8).toString("ascii"));
    default: return false;
  }
}

/** Cap image width, height and total pixels before exposing a preview. */
function boundedDimensions(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= 16_384 && height <= 16_384 && width * height <= 16_000_000;
}

/**
 * ADR-488: a WebP's RIFF header and its first chunk's canvas, checked against the same bounds: the extended header (VP8X) gives
 * the canvas, a lossless image (VP8L) packs 14-bit sizes after its signature, and a lossy one (VP8) gives them after its start code.
 */
function boundedWebp(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") return false;
  switch (bytes.toString("ascii", 12, 16)) {
    case "VP8X": return bytes.length >= 30 && boundedDimensions(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
    case "VP8L": {
      if (bytes.length < 25 || bytes[20] !== 0x2f) return false;
      const bits = bytes.readUInt32LE(21);
      return boundedDimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    case "VP8 ": return bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a
      && boundedDimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
    default: return false;
  }
}

/** Walk JPEG marker lengths to a supported frame header and check its dimensions before image data. */
function boundedJpeg(bytes: Buffer): boolean {
  if (bytes[0] !== 255 || bytes[1] !== 216) return false;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset++] !== 255) return false;
    while (bytes[offset] === 255) offset += 1;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xDA || marker === 0xD9 || offset + 2 > bytes.length) return false;
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    if (marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker)) {
      return length >= 8 && boundedDimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
    }
    offset += length;
  }
  return false;
}

/** Reject absolute, drive-qualified or traversing paths before resolving the requested preview file. */
function validateRelativePath(value: string): void {
  if (
    value.length === 0 ||
    value.length > 1_024 ||
    value.includes("\0") ||
    isAbsolute(value) ||
    /^[A-Za-z]:/u.test(value) ||
    value
      .replaceAll("\\", "/")
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new ProjectOutputFileError("OUTPUT_FILE_PATH_REFUSED");
  }
}

/** Require a strict descendant path rather than the root itself or a sibling. */
function isInside(root: string, candidate: string): boolean {
  const remainder = relative(root, candidate);
  return (
    remainder.length > 0 &&
    remainder !== ".." &&
    !remainder.startsWith(`..${sep}`) &&
    !isAbsolute(remainder)
  );
}
