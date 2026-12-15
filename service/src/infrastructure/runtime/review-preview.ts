/** UI-159/160: isolate the browser assets of one submitted Git revision for a human playtest.
 * Never serve a checkout, follow symlinks, run the build or grant the page access to unrelated files.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix } from "node:path";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";
import { readGitBlobBatches } from "./git-blob-batch.js";
import { hardenedGitArguments, hardenedGitEnvironment } from "./hardened-git.js";

// The managed static listener inventories at most 512 paths. Only its inventoried files
// may be copied. The depth bound also limits sequential Git calls for chains of imports.
const MAX_FILES = 512;
const MAX_LEVELS = 32;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const WEB_ASSET = /\.(?:css|m?js|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|mp3|ogg|wav|webm|mp4)$/iu;
const PRIVATE_NAME = /(?:^|[._ -])(?:secrets?|credentials?|private|passwords?|tokens?|api[_-]?keys?|service[_-]?accounts?|id_rsa|id_ed25519|node_modules)(?:[._ -]|$)/iu;
const PRIVATE_CONTENT = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[opsu]_[A-Za-z0-9]{30,}|(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)["']?\s*[:=]\s*["']?[A-Za-z0-9_-]{16,}/iu;

interface ReviewBlob { readonly path: string; readonly objectId: string; readonly sizeBytes: number }

function refuse(reason: string): never { throw new Error("DELIVERY_PREVIEW_REVIEW_" + reason); }

/** Portable path segments only. No hidden files, device names, NTFS streams or alias spellings. */
function safePath(path: string): boolean {
  // Design tokens are common CSS assets. This exception never admits token data or scripts.
  return path.length <= 512 && path.split("/").every(part =>
    /^[A-Za-z0-9_@-][A-Za-z0-9_.@ -]{0,159}$/u.test(part) && !/[. ]$/u.test(part) &&
    !/^(?:con|aux|prn|nul|com\d|lpt\d)(?:\.|$)/iu.test(part) && (!PRIVATE_NAME.test(part) || (/\.css$/iu.test(path) && /^(?:tokens|tokens\.css)$/iu.test(part))));
}

/** Old Preview receipts carry a project and a digest, but no launch descriptor.
 * Reopen only self-contained static sites with one root entry, never a server package or a mixed output tree. */
export function canReopenStaticPreview(files: readonly { readonly path: string; readonly bytes: Buffer }[]): boolean {
  return files.length <= MAX_FILES && files.some(file => file.path === "index.html") &&
    files.every(({ path, bytes }) => safePath(path) &&
      (path === "index.html" || WEB_ASSET.test(path) || /\.(?:glb|txt)$/iu.test(path)) &&
      !PRIVATE_CONTENT.test(bytes.toString("latin1")));
}

/** Read only Git object metadata and bytes. The submitted SHA, never HEAD, anchors every lookup. */
async function git(repositoryRoot: string, deadline: number, args: string[], maxBuffer: number, input?: Buffer): Promise<Buffer> {
  const timeout = deadline - Date.now();
  if (timeout <= 0) refuse("TIMEOUT");
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile("git", [...hardenedGitArguments(["-C", repositoryRoot, "--literal-pathspecs", ...args])], {
      encoding: "buffer", maxBuffer, windowsHide: true, shell: false, timeout,
      env: hardenedGitEnvironment(process.env),
    }, (error, stdout) => error === null ? resolve(stdout) : reject(error));
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  }).catch(() => refuse(Date.now() >= deadline ? "TIMEOUT" : "GIT_UNAVAILABLE"));
}

/** Look up only the referenced paths. Unrelated project history and directory size cost no reads. */
async function blobs(repositoryRoot: string, deadline: number, commit: string, prefix: string, paths: string[]): Promise<ReviewBlob[]> {
  const files: ReviewBlob[] = [];
  // Bound both the command line on Windows and the size of Git's response.
  for (let i = 0; i < paths.length; i += 20) {
    const requested = paths.slice(i, i + 20).map(path => prefix + path);
    const tree = await git(repositoryRoot, deadline, ["ls-tree", "-l", "-z", "--full-tree", commit + "^{commit}", "--", ...requested], 32_768);
    for (const record of tree.toString("utf8").split("\0")) {
      if (!record) continue;
      const match = /^(?:100644|100755) blob ([a-f0-9]+) +(\d+)\t(.+)$/u.exec(record);
      if (!match || !SHA.test(match[1]!) || !requested.includes(match[3]!)) refuse("ASSET_INVALID");
      files.push({ path: match[3]!.slice(prefix.length), objectId: match[1]!, sizeBytes: Number(match[2]) });
    }
  }
  return files;
}

/** Discover literal browser dependencies only. Never interpret source code, templates or scripts. */
function* references(path: string, source: string): Generator<string> {
  const html = /\.html?$/iu.test(path);
  if (html) {
    for (const tag of source.matchAll(/<(?:link|script|img|source|video|audio)\b[^<>]{1,4096}>/giu)) {
      for (const attr of tag[0].matchAll(/\s(?:src|href|poster)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>]+))/giu)) {
        yield (attr[1] ?? attr[2] ?? attr[3])!;
      }
    }
  }
  if (html || /\.css$/iu.test(path)) {
    for (const ref of source.matchAll(/(?:\burl\(\s*["']?|@import\s+["'])([^\s"')]{1,512})/giu)) yield ref[1]!;
  }
  if (html || /\.m?js$/iu.test(path)) {
    for (const ref of source.matchAll(/\b(?:import(?:\s*\()?|from|new\s+(?:URL|Worker|Audio)\()\s*["']([./][^'"\r\n]{1,511})["']/gu)) yield ref[1]!;
  }
}

/** Resolve relative imports within the page's own subtree. Never expand a URL to a filesystem root. */
function localAsset(parent: string, reference: string): string | undefined {
  const raw = reference.split(/[?#]/u, 1)[0]!;
  if (!raw || raw.startsWith("//") || raw.includes(":") || raw.includes("\\") || raw.length > 512) return undefined;
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return undefined; }
  if (!WEB_ASSET.test(decoded)) return undefined;
  const path = posix.normalize(decoded.startsWith("/") ? decoded.slice(1) : posix.join(posix.dirname(parent), decoded));
  return safePath(path) ? path : undefined;
}

/** Stage one bounded, self-contained page. The caller owns disposal after the listener has closed. */
export async function prepareReviewPreview(input: {
  readonly repositoryRoot: string;
  readonly commitSha: string;
  readonly entryPoint: string;
  readonly limits?: AdjustableLimitsPort;
}): Promise<{ root: string; dispose: () => Promise<void> }> {
  const { repositoryRoot, commitSha, entryPoint, limits = DEFAULT_ADJUSTABLE_LIMITS } = input;
  if (!isAbsolute(repositoryRoot) || /^[\\/]{2}/u.test(repositoryRoot) || !SHA.test(commitSha) ||
      !safePath(entryPoint) || !/\.html?$/iu.test(entryPoint)) refuse("INPUT_INVALID");
  const fileLimit = limitAmount(limits, "previewAssetMegabytes");
  const deadline = Date.now() + limitAmount(limits, "previewReadinessSeconds");
  let remaining = limitAmount(limits, "checkoutTreeMegabytes");
  const entry = posix.basename(entryPoint);
  const prefix = entryPoint.slice(0, -entry.length);
  const root = await mkdtemp(join(tmpdir(), "orchestra-review-"));
  let cleanup: Promise<void> | undefined;
  const dispose = () => cleanup ??= rm(root, { recursive: true, force: true, maxRetries: 3 });
  try {
    const selected = new Set([entry]);
    let pending = [entry];
    for (let level = 0; pending.length > 0; level++) {
      if (level >= MAX_LEVELS) refuse("LIMIT");
      const files = await blobs(repositoryRoot, deadline, commitSha, prefix, pending);
      const present = new Set(files.map(file => file.path));
      // A missing optional image or font can fall back, but an incomplete program is not playable.
      if (pending.some(path => !present.has(path) && /\.(?:html?|css|m?js)$/iu.test(path))) refuse("ASSET_MISSING");
      pending = [];
      for (const file of files) {
        if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes > fileLimit || file.sizeBytes > remaining) refuse("LIMIT");
        remaining -= file.sizeBytes;
      }
      for await (const { file, bytes } of readGitBlobBatches(files,
        (batch, size) => git(repositoryRoot, deadline, ["cat-file", "--batch"], size, batch), fileLimit)) {
        if (PRIVATE_CONTENT.test(bytes.toString("latin1"))) refuse("PRIVATE_CONTENT");
        if (/\.(?:html?|m?js|css)$/iu.test(file.path)) {
          const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          for (const reference of references(file.path, source)) {
            const path = localAsset(file.path, reference);
            if (!path || selected.has(path)) continue;
            if (selected.size >= MAX_FILES) refuse("LIMIT");
            selected.add(path);
            pending.push(path);
          }
        }
        const destination = join(root, file.path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, bytes, { flag: "wx" });
      }
    }
    return { root, dispose };
  } catch (error) {
    await dispose();
    if (error instanceof Error && /^DELIVERY_PREVIEW_REVIEW_[A-Z_]+$/u.test(error.message)) throw error;
    refuse("ASSET_INVALID");
  }
}
