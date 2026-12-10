/** Build manifest-ordered gzip runtime packs and validate their metadata and HTTPS download coordinates. */

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

export const RUNTIME_PACK_SCHEMA_VERSION = "orchestra.acp-runtime.v4";

const PACKS = Object.freeze([
  { id: "agent-core", fileName: "agent-core.pack.gz" },
  { id: "managed-mcp", fileName: "managed-mcp.pack.gz" },
]);

/**
 * ADR-416: Codex and Claude Code run from the person's own installs, so the staged runtime leaves out the @openai/codex
 * package with its platform binaries and the Claude Agent SDK's platform binaries. The SDK package itself stays:
 * claude-agent-acp loads it.
 */
export function excludedRuntimeDependency(relativePath) {
  const normalized = relativePath.replaceAll("\\", "/");
  return /(?:^|\/)node_modules\/@openai\/codex(?:-(?:linux|darwin|win32)-[^/]+)?(?:\/|$)/u.test(normalized) ||
    /(?:^|\/)node_modules\/@anthropic-ai\/claude-agent-sdk-(?:linux|darwin|win32)-[^/]+(?:\/|$)/u.test(normalized);
}

/** Keep independently useful heavyweight capabilities in independently fetched packs. */
export function runtimePackId(relativePath) { return /^(runtime-tools|browser-runtime|desktop-runtime|managed-mcp)\//u.test(relativePath) || relativePath.startsWith("node_modules/@playwright/") || relativePath.startsWith("node_modules/playwright") || relativePath.startsWith("node_modules/chrome-devtools-mcp/") ? "managed-mcp" : "agent-core"; }

/** Write each required pack exclusively, then record its compressed size and digest; callers supply ordered file metadata. */
export async function buildRuntimePacks(runtimeRoot, packageRoot, files) {
  await mkdir(packageRoot, { recursive: true });
  const packs = [];
  for (const descriptor of PACKS) {
    const entries = files.filter((entry) => entry.pack === descriptor.id);
    if (entries.length === 0) {
      throw new Error(`RUNTIME_DEPENDENCY_PACK_EMPTY:${descriptor.id}`);
    }
    const destination = path.join(packageRoot, descriptor.fileName);
    await pipeline(
      Readable.from(packBytes(runtimeRoot, entries)),
      createGzip({ level: 9, mtime: 0 }),
      createWriteStream(destination, { flags: "wx" }),
    );
    const metadata = await stat(destination);
    packs.push({
      ...descriptor,
      sizeBytes: metadata.size,
      sha256: await sha256File(destination),
    });
  }
  return packs;
}

/** Bind validated pack filenames beneath an explicit HTTPS directory without credentials, query or fragment. */
export function bindRuntimePackUrls(manifest, baseUrl) {
  const parsedBase = new URL(baseUrl);
  if (
    parsedBase.protocol !== "https:" ||
    parsedBase.username !== "" ||
    parsedBase.password !== "" ||
    parsedBase.search !== "" ||
    parsedBase.hash !== "" ||
    (parsedBase.port !== "" && parsedBase.port !== "443")
  ) throw new Error("runtimePackBaseUrl must be an exact HTTPS directory URL");
  if (!parsedBase.pathname.endsWith("/")) {
    throw new Error("runtimePackBaseUrl must end with /");
  }
  validateRuntimePackManifest(manifest, false);
  return {
    ...manifest,
    packs: manifest.packs.map((pack) => ({
      ...pack,
      downloadUrl: new URL(pack.fileName, parsedBase).href,
    })),
  };
}

/** Validate required pack identities, sizes, digest shapes, URL policy and unique file entries; this does not inspect payload bytes. */
export function validateRuntimePackManifest(manifest, requireDownloadUrls = true) {
  if (
    manifest?.schemaVersion !== RUNTIME_PACK_SCHEMA_VERSION ||
    !Array.isArray(manifest.packs) ||
    !Array.isArray(manifest.files) ||
    manifest.packs.length !== PACKS.length ||
    manifest.files.length === 0
  ) throw new Error("RUNTIME_DEPENDENCY_MANIFEST_INVALID");
  const packIds = new Set();
  for (const pack of manifest.packs) {
    if (
      typeof pack?.id !== "string" ||
      !PACKS.some((expected) =>
        expected.id === pack.id && expected.fileName === pack.fileName) ||
      packIds.has(pack.id) ||
      !Number.isSafeInteger(pack.sizeBytes) ||
      pack.sizeBytes <= 0 ||
      !/^[0-9a-f]{64}$/u.test(pack.sha256 ?? "") ||
      (requireDownloadUrls && typeof pack.downloadUrl !== "string")
    ) throw new Error("RUNTIME_DEPENDENCY_MANIFEST_INVALID");
    if (typeof pack.downloadUrl === "string") {
      const rebound = bindUrlForValidation(pack.downloadUrl);
      if (!rebound.pathname.endsWith(`/${pack.fileName}`)) {
        throw new Error("RUNTIME_DEPENDENCY_MANIFEST_INVALID");
      }
    }
    packIds.add(pack.id);
  }
  const paths = new Set();
  const fileCounts = new Map();
  for (const entry of manifest.files) {
    if (
      typeof entry?.path !== "string" ||
      entry.path.length === 0 ||
      entry.path.includes("\\") ||
      entry.path.split("/").some((part) => part === "" || part === "." || part === "..") ||
      paths.has(entry.path) ||
      !packIds.has(entry.pack) ||
      !Number.isSafeInteger(entry.sizeBytes) ||
      entry.sizeBytes < 0 ||
      !/^[0-9a-f]{64}$/u.test(entry.sha256 ?? "")
    ) throw new Error("RUNTIME_DEPENDENCY_MANIFEST_INVALID");
    paths.add(entry.path);
    fileCounts.set(entry.pack, (fileCounts.get(entry.pack) ?? 0) + 1);
  }
  if (manifest.packs.some((pack) => !fileCounts.has(pack.id))) {
    throw new Error("RUNTIME_DEPENDENCY_MANIFEST_INVALID");
  }
  return manifest;
}

/** Parse a pack URL and reject non-HTTPS, credential-bearing, nonstandard-port or decorated coordinates. */
function bindUrlForValidation(value) {
  const parsed = new URL(value);
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.port !== "" && parsed.port !== "443")
  ) throw new Error("RUNTIME_DEPENDENCY_MANIFEST_INVALID");
  return parsed;
}

/** Concatenate file bytes in manifest order; the external manifest supplies file boundaries and hashes. */
async function* packBytes(runtimeRoot, entries) {
  for (const entry of entries) {
    const source = path.join(runtimeRoot, ...entry.path.split("/"));
    for await (const chunk of createReadStream(source)) yield chunk;
  }
}

/** Hash a file as a stream and propagate read failures to the packaging caller. */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const digest = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.on("end", () => resolve(digest.digest("hex")));
  });
}
