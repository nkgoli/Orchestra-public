/** Read bounded text/media previews beneath a caller-authorized project, attempt or submitted-output root. Resolve path containment and reject unsupported file formats before returning content. */
import { isStudioRecipePath, parseStudioRecipe, STUDIO_RECIPE_BYTES, studioFiles } from "@orchestra/schemas/wire/artifact-review";
import { lstat, open, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort, type SubmittedOutputReference } from "../../domain/index.js";

// ADR-327: the text preview (1 MiB) and media (30 MiB) bounds are the human's outputPreviewMegabytes and outputMediaMegabytes.
// ADR-488: WebP too, as image models often return it and designs show it.
const MEDIA_TYPES = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"], [".pdf", "application/pdf"], [".mp4", "video/mp4"],
]);
// Studio CAD emits at most 12 × 12 cells with a 64-segment bore and 16 segments per outer cell edge.
const MAX_STUDIO_STL_BYTES = 84 + 50 * (12 * 12 * 64 * 6 + 4 * 12 * 16 * 2);
const STUDIO_STL_HEADER = Buffer.alloc(80);
STUDIO_STL_HEADER.write("Orchestra Studio | dimensions in mm");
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
    [".vtt", ["text/vtt", "text"]],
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
    return this.#readBoundedMedia(projectId, relativePath, attemptId, output);
  }

  /** A sealed Studio recipe is the only JSON review input. CAD and active documents stay download-only. */
  async readReviewFile(projectId: string, relativePath: string, output: SubmittedOutputReference) {
    if (!output || (!isStudioRecipePath(relativePath) && !/\.(?:glb|png|jpe?g|wav|ogg|mp4)$/iu.test(relativePath))) {
      throw new ProjectOutputFileError("OUTPUT_FILE_FORMAT_UNSUPPORTED");
    }
    return this.#readBoundedMedia(projectId, relativePath, undefined, output, true);
  }

  async #readBoundedMedia(projectId: string, relativePath: string, attemptId?: string, output?: SubmittedOutputReference, review = false) {
    const { resolved, metadata: admitted } = await this.#resolve(projectId, relativePath, attemptId, output);
    const extension = extname(resolved).toLowerCase();
    const mediaType = output && !review && extension === ".stl" ? "model/stl" :
      review && isStudioRecipePath(relativePath) ? "application/json" :
      review && extension === ".glb" ? "model/gltf-binary" :
      review && extension === ".wav" ? "audio/wav" : review && extension === ".ogg" ? "audio/ogg" : MEDIA_TYPES.get(extension);
    // Video decoding is reserved for a sealed Task submission, never a live attempt or legacy project root.
    if (mediaType === undefined || (mediaType === "video/mp4" && output === undefined)) {
      throw new ProjectOutputFileError("OUTPUT_FILE_FORMAT_UNSUPPORTED");
    }
    const handle = await open(resolved, "r");
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile()) throw new ProjectOutputFileError("OUTPUT_FILE_PATH_REFUSED");
      if (metadata.ino !== admitted.ino || metadata.dev !== admitted.dev) {
        throw new ProjectOutputFileError("OUTPUT_FILE_CHANGED");
      }
      if (metadata.size > limitAmount(this.#limits, "outputMediaMegabytes") ||
          (mediaType === "application/json" && metadata.size > STUDIO_RECIPE_BYTES) ||
          (mediaType === "model/stl" && metadata.size > MAX_STUDIO_STL_BYTES)) {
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
      if (mediaType === "application/json") {
        // Derive only the required basenames from the exact reviewed bytes. The service checks the sealed manifest.
        try { return { content, mediaType, studioFiles: studioFiles(parseStudioRecipe(content)) }; }
        catch { throw new ProjectOutputFileError("OUTPUT_FILE_FORMAT_UNSUPPORTED"); }
      }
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
    const extension = extname(resolved).toLowerCase();
    const format = ALLOWED_EXTENSIONS.get(extension);
    if (format === undefined || (extension === ".vtt" && output === undefined)) {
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
    case "video/mp4": return boundedMp4(bytes);
    case "audio/wav": return waveAudio(bytes);
    case "audio/ogg": return oggAudio(bytes);
    case "model/gltf-binary": return selfContainedModel(bytes);
    case "model/stl": return studioStl(bytes);
    case "application/pdf": return /^%PDF-\d\.\d/u.test(bytes.subarray(0, 8).toString("ascii"));
    default: return false;
  }
}

/** Match Studio’s fixed binary STL layout, including the zero-padded header and unused attribute words. */
function studioStl(bytes: Buffer): boolean {
  if (bytes.length < 134 || !bytes.subarray(0, 80).equals(STUDIO_STL_HEADER) ||
      bytes.length !== 84 + bytes.readUInt32LE(80) * 50) return false;
  for (let face = 84; face < bytes.length; face += 50) {
    if (bytes.readUInt16LE(face + 48) !== 0) return false;
    // A unit normal followed by three vertices in the positive 500 mm construction volume.
    for (let offset = 0; offset < 48; offset += 4) {
      const value = bytes.readFloatLE(face + offset);
      if (!Number.isFinite(value) || (offset < 12 ? Math.abs(value) > 1 : value < 0 || value > 500)) return false;
    }
  }
  return true;
}

/** Inspect the declared audio format without decoding untrusted sample data or accepting a renamed non-audio file. */
function waveAudio(bytes: Buffer): boolean {
  if (bytes.length < 44 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString("latin1", 8, 12) !== "WAVE") return false;
  let format = false;
  for (let start = 12, chunks = 0; start + 8 <= bytes.length && chunks < 1024; chunks++) {
    const kind = bytes.toString("latin1", start, start + 4), length = bytes.readUInt32LE(start + 4);
    start += 8;
    if (start + length > bytes.length) return false;
    if (kind === "fmt ") {
      if (length < 16 || ![1, 3, 65534].includes(bytes.readUInt16LE(start))) return false;
      const channels = bytes.readUInt16LE(start + 2), rate = bytes.readUInt32LE(start + 4);
      format = channels >= 1 && channels <= 8 && rate >= 8000 && rate <= 192000;
    }
    if (kind === "data") return format && length > 0;
    start += length + (length % 2);
  }
  return false;
}

/** Only admit an audio identification packet at the start of a Vorbis or Opus stream. */
function oggAudio(bytes: Buffer): boolean {
  if (bytes.length < 36 || bytes.toString("latin1", 0, 4) !== "OggS" || bytes[4] !== 0 || bytes[5] !== 2 || !bytes[26]) return false;
  const packet = 27 + bytes[26];
  if (packet + bytes[27]! > bytes.length) return false;
  return (bytes[27]! >= 19 && bytes.toString("latin1", packet, packet + 8) === "OpusHead") ||
    (bytes[27]! >= 30 && bytes[packet] === 1 && bytes.toString("latin1", packet + 1, packet + 7) === "vorbis");
}

/**
 * Screen MP4 container metadata before handing the file to the browser decoder. Inspect only the file type,
 * movie and track headers. Skip encoded samples and bound the total number of box headers examined.
 * Files fitting the media limit need only ordinary 32-bit box sizes.
 */
function boundedMp4(bytes: Buffer): boolean {
  let remaining = 4_096;
  function boxes(data: Buffer): { type: string; body: Buffer }[] | undefined {
    const result = [];
    for (let at = 0; at < data.length;) {
      if (--remaining < 0 || at + 8 > data.length) return undefined;
      const size = data.readUInt32BE(at);
      if (size < 8 || size > data.length - at) return undefined;
      result.push({ type: data.toString("latin1", at + 4, at + 8), body: data.subarray(at + 8, at + size) });
      at += size;
    }
    return result;
  }
  const file = boxes(bytes), brand = file?.[0];
  if (file === undefined || brand?.type !== "ftyp" || brand.body.length < 8 || brand.body.length % 4 !== 0 ||
      !/^(?:isom|iso[2-9]|mp4[12]|avc1)$/u.test(brand.body.toString("latin1", 0, 4)) ||
      !file.some(({ type, body }) => type === "mdat" && body.length > 0)) return false;
  const movies = file.filter(({ type }) => type === "moov");
  if (movies.length !== 1) return false;
  const movie = boxes(movies[0]!.body);
  if (movie === undefined) return false;
  let video = false;
  for (const track of movie) {
    if (track.type !== "trak") continue;
    const fields = boxes(track.body);
    const media = fields?.find(({ type }) => type === "mdia");
    const handler = media && boxes(media.body)?.find(({ type }) => type === "hdlr");
    if (handler === undefined) return false;
    if (handler.body.toString("latin1", 8, 12) !== "vide") continue;
    const header = fields?.find(({ type }) => type === "tkhd")?.body;
    if (header === undefined || !((header[0] === 0 && header.length === 84) || (header[0] === 1 && header.length === 96))) return false;
    // Track width and height are the last two 16.16 fixed-point values of a v0/v1 track header.
    if (!boundedDimensions(header.readUInt32BE(header.length - 8) / 65536, header.readUInt32BE(header.length - 4) / 65536)) return false;
    video = true;
  }
  return video;
}

/** The review viewer accepts GLB 2 only. External buffers, image URLs and embedded URI handlers are never needed. */
function selfContainedModel(bytes: Buffer): boolean {
  if (bytes.length < 24 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a) return false;
  const end = 20 + bytes.readUInt32LE(12);
  if (end > bytes.length || end % 4 !== 0) return false;
  if (end < bytes.length && (end + 8 > bytes.length || bytes.readUInt32LE(end + 4) !== 0x004e4942 ||
    bytes.readUInt32LE(end) !== bytes.length - end - 8 || bytes.length % 4 !== 0)) return false;
  try {
    const model = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(20, end)), (key, value: unknown) => {
      if (key === "uri") throw new Error("External resources are not available");
      return value;
    }) as { asset?: { version?: string }; meshes?: unknown[]; nodes?: unknown[] };
    return model.asset?.version === "2.0" && Array.isArray(model.meshes) && model.meshes.length > 0 &&
      Array.isArray(model.nodes) && model.nodes.length > 0;
  } catch {
    return false;
  }
}

/** Cap frame width, height and total pixels before exposing a preview. */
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
