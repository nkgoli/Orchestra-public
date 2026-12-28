/** P10IMAGEGEN-01: save one validated generated image inside the exact Task workspace. */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { GeneratedImage } from "./openrouter-image-client.js";
import { isGeneratedPicturePath } from "../../domain/index.js";
import { MAX_CHAT_IMAGE_BYTES } from "../../ports/index.js";

export async function saveGeneratedImage(workspaceRoot: string, image: GeneratedImage,
  id: () => string = randomUUID): Promise<{ path: string; digest: string; bytes: number; mediaType: string }> {
  const workspace = await realpath(workspaceRoot);
  const directory = resolve(workspace, "generated-images");
  try { await mkdir(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = await lstat(directory);
  const actual = await realpath(directory);
  const beneath = relative(workspace, actual);
  if (!stat.isDirectory() || stat.isSymbolicLink() || beneath.startsWith("..") || isAbsolute(beneath))
    throw new Error("IMAGE_WORKSPACE_PATH_INVALID");
  const name = id();
  if (!/^[0-9a-f-]{36}$/u.test(name)) throw new Error("IMAGE_OUTPUT_ID_INVALID");
  const filename = `image-${name}${image.extension}`;
  const path = join(actual, filename);
  const handle = await open(path, "wx", 0o600);
  try { await handle.writeFile(image.bytes); } catch (error) {
    await handle.close(); await unlink(path).catch(() => undefined); throw error;
  }
  await handle.close();
  return { path: `generated-images/${filename}`, digest: createHash("sha256").update(image.bytes).digest("hex"),
    bytes: image.bytes.length, mediaType: image.mediaType };
}

/** Read only a successful generated receipt, checking exact path, content identity and Task-workspace containment before gallery publication. */
export async function readGeneratedImageReceipt(workspaceRoot: string,
  receipt: { readonly path: string; readonly digest: string; readonly bytes: number; readonly mediaType: string },
  maximumBytes = MAX_CHAT_IMAGE_BYTES): Promise<Buffer> {
  const expectedType = receipt.path.endsWith(".png") ? "image/png" : receipt.path.endsWith(".jpg") ? "image/jpeg" : "image/webp";
  if (!isGeneratedPicturePath(receipt.path) ||
      !/^[a-f0-9]{64}$/u.test(receipt.digest) || !Number.isSafeInteger(receipt.bytes) || receipt.bytes < 1 ||
      receipt.bytes > Math.min(MAX_CHAT_IMAGE_BYTES, maximumBytes) || receipt.mediaType !== expectedType) throw new Error("IMAGE_GALLERY_RECEIPT_INVALID");
  const workspace = await realpath(workspaceRoot);
  const directory = resolve(workspace, "generated-images");
  const directoryStat = await lstat(directory);
  const actualDirectory = await realpath(directory);
  const tail = relative(workspace, actualDirectory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || tail.length === 0 || tail.startsWith("..") || isAbsolute(tail)) {
    throw new Error("IMAGE_GALLERY_RECEIPT_INVALID");
  }
  const target = resolve(workspace, receipt.path);
  const admitted = await lstat(target);
  const actual = await realpath(target);
  if (!admitted.isFile() || admitted.isSymbolicLink() || relative(actualDirectory, actual) !== receipt.path.slice("generated-images/".length) ||
      admitted.size !== receipt.bytes) throw new Error("IMAGE_GALLERY_RECEIPT_INVALID");
  const handle = await open(actual, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.ino !== admitted.ino || before.dev !== admitted.dev || before.size !== receipt.bytes) throw new Error("IMAGE_GALLERY_RECEIPT_INVALID");
    const bytes = Buffer.alloc(receipt.bytes + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    const content = bytes.subarray(0, offset);
    if (offset !== receipt.bytes || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        createHash("sha256").update(content).digest("hex") !== receipt.digest) throw new Error("IMAGE_GALLERY_RECEIPT_INVALID");
    return content;
  } finally { await handle.close(); }
}
