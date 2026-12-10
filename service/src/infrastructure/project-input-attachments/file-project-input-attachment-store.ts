/** Project chat attachment storage with actor-bound replay IDs, safe display names and media admission. Bodies are installed before metadata; callers authorize project access before using this adapter. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, opendir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type {
  ProjectInputAttachmentReference,
  ProjectInputAttachmentStorePort,
  StoredProjectInputAttachment,
} from "../../ports/index.js";
import { MAX_PROJECT_INPUT_ATTACHMENT_BYTES } from "../../ports/index.js";

const TEXT_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cs", ".css", ".csv", ".go", ".h", ".hpp",
  ".java", ".js", ".json", ".jsx", ".kt", ".log", ".md", ".mjs", ".py",
  ".rb", ".rs", ".sql", ".swift", ".toml", ".ts", ".tsx", ".txt", ".xml",
  ".yaml", ".yml",
]);
const MEDIA_BY_EXTENSION = new Map<string, string>([
  [".gif", "image/gif"], [".jpeg", "image/jpeg"], [".jpg", "image/jpeg"],
  [".png", "image/png"], [".webp", "image/webp"], [".pdf", "application/pdf"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
]);
/**
 * ADR-336: programs and scripts Windows runs on their own stay out; any other file is kept, as a plain file when its type
 * is not recognized. The list follows the types Outlook blocks outright (programs, scripts, installers, shortcuts, help
 * files, consoles and disk images Windows mounts), plus app packages and shell files that act when opened. `.js` and `.py`
 * stay readable source code (TEXT_EXTENSIONS).
 */
const REJECTED_EXTENSIONS = new Set([
  ".ade", ".adp", ".app", ".appcontent-ms", ".application", ".appref-ms", ".appx", ".appxbundle", ".asp", ".aspx",
  ".asx", ".bas", ".bat", ".bgi", ".cab", ".cdxml", ".cer", ".chm", ".cmd", ".cnt", ".com", ".cpl", ".crt", ".csh",
  ".der", ".diagcab", ".dll", ".exe", ".fxp", ".gadget", ".grp", ".hlp", ".hpj", ".hta", ".htc", ".img", ".inf",
  ".ins", ".iso", ".isp", ".its", ".jar", ".jnlp", ".jse", ".ksh", ".library-ms", ".lnk", ".mad", ".maf", ".mag",
  ".mam", ".maq", ".mar", ".mas", ".mat", ".mau", ".mav", ".maw", ".mcf", ".mda", ".mdb", ".mde", ".mdt", ".mdw",
  ".mdz", ".msc", ".msh", ".msh1", ".msh1xml", ".msh2", ".msh2xml", ".mshxml", ".msi", ".msix", ".msixbundle", ".msp",
  ".mst", ".msu", ".ops", ".osd", ".pcd", ".pif", ".pl", ".plg", ".prf", ".prg", ".printerexport", ".ps1", ".ps1xml",
  ".ps2", ".ps2xml", ".psc1", ".psc2", ".psd1", ".psdm1", ".psm1", ".pst", ".pyc", ".pyo", ".pyw", ".pyz", ".pyzw",
  ".reg", ".scf", ".scr", ".sct", ".searchconnector-ms", ".settingcontent-ms", ".shb", ".shs", ".theme", ".tmp",
  ".url", ".vb", ".vbe", ".vbp", ".vbs", ".vhd", ".vhdx", ".vsmacros", ".vsw", ".webpnp", ".website", ".ws", ".wsb",
  ".wsc", ".wsf", ".wsh", ".xbap", ".xll", ".xnk",
]);
/** Archives, HTML, SVG, other formats and contradictory type/signature pairs: kept, never previewed, rendered or sent to a model as media. */
const PLAIN_FILE = "application/octet-stream";

/** Carry a stable attachment admission, identity or integrity failure code. */
export class ProjectInputAttachmentError extends Error {

  /** Retain the typed attachment reason for transport mapping. */
  constructor(readonly code: string) {
    super(code);
    this.name = "ProjectInputAttachmentError";
  }
}

/** Persist admitted attachment bodies/metadata and resolve only the source actor’s references for chat. */
export class FileProjectInputAttachmentStore
  implements ProjectInputAttachmentStorePort
{
  readonly #root: string;
  readonly #maxBytes: () => number;

  /** Retain the installation-managed attachment root; ADR-327: the largest file follows the human's attachment size. */
  constructor(root: string, maxBytes: () => number = () => MAX_PROJECT_INPUT_ATTACHMENT_BYTES) {
    this.#root = root;
    this.#maxBytes = maxBytes;
  }

  /** Create a project directory addressed by the hash of its ID. */
  async ensureProject(projectId: string): Promise<string> {
    const directory = join(this.#root, sha256(new TextEncoder().encode(projectId)));
    await mkdir(directory, { recursive: true });
    return directory;
  }

  /** List admitted metadata for the exact project/source actor, enforcing a count bound and deterministic chronological order. */
  async list(projectId: string, sourceActorId: string): Promise<readonly StoredProjectInputAttachment[]> {
    const directory = await this.ensureProject(projectId);
    const items: StoredProjectInputAttachment[] = [];
    for await (const entry of await opendir(directory)) {
      if (!entry.isDirectory() || !/^attachment_[a-f0-9]{64}$/u.test(entry.name)) continue;
      const metadata = await readMetadata(join(directory, entry.name, "metadata.json"));
      if (metadata?.projectId === projectId && metadata.sourceActorId === sourceActorId && metadata.admissionState === "admitted") items.push(metadata);
      if (items.length >= 10_000) throw new ProjectInputAttachmentError("ATTACHMENT_LIST_LIMIT");
    }
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.attachmentId.localeCompare(b.attachmentId));
  }

  /** Validate size/name/media, recover a matching replay receipt, then install content followed by admitted metadata. */
  async admit(input: {
    readonly projectId: string;
    readonly sourceActorId: string;
    readonly idempotencyKey: string;
    readonly displayName: string;
    readonly declaredMediaType?: string;
    readonly bytes: Uint8Array;
    readonly createdAt: string;
  }): Promise<StoredProjectInputAttachment> {
    if (input.bytes.byteLength === 0) throw new ProjectInputAttachmentError("ATTACHMENT_EMPTY");
    if (input.bytes.byteLength > this.#maxBytes()) {
      throw new ProjectInputAttachmentError("ATTACHMENT_TOO_LARGE");
    }
    const safeName = safeFileName(input.displayName);
    const detectedMediaType = detectMediaType(safeName, input.bytes);
    const contentDigest = `sha256:${sha256(input.bytes)}`;
    const projectKey = sha256(new TextEncoder().encode(input.projectId));
    const attachmentId = `attachment:${sha256(new TextEncoder().encode(
      `${input.projectId}\0${input.sourceActorId}\0${input.idempotencyKey}`,
    ))}`;
    const versionId = `${attachmentId}:v1`;
    const directory = join(this.#root, projectKey, attachmentId.replaceAll(":", "_"));
    const metadataPath = join(directory, "metadata.json");
    const blobPath = join(directory, `${contentDigest.slice(7)}.bin`);
    const metadata: StoredProjectInputAttachment = {
      attachmentId,
      versionId,
      projectId: input.projectId,
      sourceActorId: input.sourceActorId,
      safeName,
      detectedMediaType,
      byteLength: input.bytes.byteLength,
      contentDigest,
      createdAt: input.createdAt,
      admissionState: "admitted",
    };
    const existing = await readMetadata(metadataPath);
    if (existing !== undefined) {
      if (
        existing.contentDigest !== contentDigest ||
        existing.safeName !== safeName ||
        existing.projectId !== input.projectId ||
        existing.sourceActorId !== input.sourceActorId
      ) {
        throw new ProjectInputAttachmentError("ATTACHMENT_IDEMPOTENCY_CONFLICT");
      }
      return existing;
    }
    await mkdir(directory, { recursive: true });
    const tempBlob = `${blobPath}.${randomUUID()}.tmp`;
    const tempMetadata = `${metadataPath}.${randomUUID()}.tmp`;
    await writeFile(tempBlob, input.bytes, { flag: "wx" });
    await rename(tempBlob, blobPath);
    await writeFile(tempMetadata, `${JSON.stringify(metadata)}\n`, { flag: "wx" });
    await rename(tempMetadata, metadataPath);
    return metadata;
  }

  /** Resolve only admitted references owned by the requesting source actor in this project. */
  async resolveForMessage(input: {
    readonly projectId: string;
    readonly sourceActorId: string;
    readonly attachmentIds: readonly string[];
  }): Promise<readonly ProjectInputAttachmentReference[]> {
    const projectKey = sha256(new TextEncoder().encode(input.projectId));
    const result: ProjectInputAttachmentReference[] = [];
    for (const attachmentId of input.attachmentIds) {
      if (!/^attachment:[a-f0-9]{64}$/u.test(attachmentId)) {
        throw new ProjectInputAttachmentError("ATTACHMENT_NOT_FOUND");
      }
      const metadata = await readMetadata(join(
        this.#root,
        projectKey,
        attachmentId.replaceAll(":", "_"),
        "metadata.json",
      ));
      if (
        metadata === undefined ||
        metadata.projectId !== input.projectId ||
        metadata.sourceActorId !== input.sourceActorId ||
        metadata.admissionState !== "admitted"
      ) {
        throw new ProjectInputAttachmentError("ATTACHMENT_NOT_FOUND");
      }
      result.push(reference(metadata));
    }
    return result;
  }

  /** Read by project/attachment identity and verify the stored content digest; caller authority is enforced before this byte access. */
  async readBytes(input: {
    readonly projectId: string;
    readonly attachmentId: string;
  }): Promise<Uint8Array | undefined> {
    if (!/^attachment:[a-f0-9]{64}$/u.test(input.attachmentId)) return undefined;
    const projectKey = sha256(new TextEncoder().encode(input.projectId));
    const directory = join(
      this.#root,
      projectKey,
      input.attachmentId.replaceAll(":", "_"),
    );
    const metadata = await readMetadata(join(directory, "metadata.json"));
    if (metadata?.projectId !== input.projectId) return undefined;
    const bytes = await readFile(join(directory, `${metadata.contentDigest.slice(7)}.bin`));
    if (`sha256:${sha256(bytes)}` !== metadata.contentDigest) {
      throw new ProjectInputAttachmentError("ATTACHMENT_INTEGRITY_FAILED");
    }
    return bytes;
  }

  /** Remove only the digest-addressed project attachment directory. */
  async deleteProject(projectId: string): Promise<void> {
    const projectKey = sha256(new TextEncoder().encode(projectId));
    // The target is always one fixed-length digest child of the configured root;
    // neither a project name nor an unresolved path reaches the destructive call.
    await rm(join(this.#root, projectKey), { recursive: true, force: true });
  }
}

/** Expose stable attachment metadata without storage paths or owner identity. */
function reference(value: StoredProjectInputAttachment): ProjectInputAttachmentReference {
  return {
    attachmentId: value.attachmentId,
    versionId: value.versionId,
    safeName: value.safeName,
    detectedMediaType: value.detectedMediaType,
    byteLength: value.byteLength,
    contentDigest: value.contentDigest,
  };
}

/** Decode stored metadata, treating only missing files as absence; corruption and I/O errors propagate. */
async function readMetadata(path: string): Promise<StoredProjectInputAttachment | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as StoredProjectInputAttachment;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Normalize the display name and reject path separators, control characters and reserved filename forms. */
function safeFileName(value: string): string {
  const name = value.normalize("NFC").trim();
  if (
    name.length === 0 || name.length > 255 || name.includes("\0") ||
    /[\\/:*?"<>|\u0000-\u001f]/u.test(name) || name === "." || name === ".." ||
    name.endsWith(".") || isWindowsDeviceName(name)
  ) {
    throw new ProjectInputAttachmentError("ATTACHMENT_NAME_INVALID");
  }
  return name;
}

/** Reject reserved device stems even when the display name includes an extension. */
function isWindowsDeviceName(name: string): boolean {
  const stem = name.split(".", 1)[0]!.toUpperCase();
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u.test(stem);
}

/** Refuse programs by extension; otherwise validate UTF-8 text or expected binary signatures independently of declared MIME type, keeping anything else as a plain file. */
function detectMediaType(name: string, bytes: Uint8Array): string {
  const extension = extname(name).toLowerCase();
  if (REJECTED_EXTENSIONS.has(extension)) {
    throw new ProjectInputAttachmentError("ATTACHMENT_TYPE_REFUSED");
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    // Text in another encoding, such as UTF-16 from Notepad, reaches agents as a file they can read with their own tools.
    if (bytes.includes(0)) return PLAIN_FILE;
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return PLAIN_FILE;
    }
    return extension === ".json" ? "application/json" : "text/plain";
  }
  const media = MEDIA_BY_EXTENSION.get(extension);
  return media !== undefined && matchesSignature(extension, bytes) ? media : PLAIN_FILE;
}

/** Check supported magic bytes and OOXML package-name markers; this is admission screening, not a complete document parser. */
function matchesSignature(extension: string, bytes: Uint8Array): boolean {

  /** Compare the required magic prefix without reading beyond a short input buffer. */
  const starts = (...prefix: number[]) => prefix.every((value, index) => bytes[index] === value);
  if (extension === ".png") return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (extension === ".jpg" || extension === ".jpeg") return starts(0xff, 0xd8, 0xff);
  if (extension === ".gif") return starts(0x47, 0x49, 0x46, 0x38);
  if (extension === ".webp") return starts(0x52, 0x49, 0x46, 0x46) &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  if (extension === ".pdf") return starts(0x25, 0x50, 0x44, 0x46, 0x2d);
  if (![".docx", ".xlsx", ".pptx"].includes(extension) || !starts(0x50, 0x4b)) {
    return false;
  }
  // OOXML is ZIP-based, so the ZIP signature alone would admit an archive merely
  // renamed to .docx/.xlsx/.pptx. Central-directory entry names remain visible
  // even when content is compressed and provide a bounded structural discriminator.
  const packageIndex = Buffer.from(bytes).toString("latin1");
  const expectedRoot = extension === ".docx"
    ? "word/"
    : extension === ".xlsx"
      ? "xl/"
      : "ppt/";
  return packageIndex.includes("[Content_Types].xml") &&
    packageIndex.includes(expectedRoot);
}

/** Hash content and identity preimages into fixed hexadecimal storage coordinates. */
function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
