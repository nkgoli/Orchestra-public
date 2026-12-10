/** Load integrity-bound image prompt attachments from one assigned ACP workspace. */
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { turnLimits } from "./runtime-limits.js";

const IMAGE_MEDIA_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
/** ADR-327: the turn carries the person's attachment limits (10 files, 25 MiB each and 100 MiB in all by default). */
const DEFAULT_LIMITS = Object.freeze(turnLimits(undefined));
/**
 * Encoded attachment bytes one provider-proxied turn may carry: three quarters of the 16 MiB provider request bound,
 * leaving room for the conversation. Images stay in the conversation, so a larger one would fail every later request.
 */
export const PROVIDER_ATTACHMENT_ENCODED_BYTES = 12 * 1024 * 1024;

/** The base64 size of the attachments a turn names, from their declared byte lengths. */
export function encodedAttachmentBytes(descriptors) {
  if (!Array.isArray(descriptors)) return 0;
  return descriptors.reduce((total, descriptor) => total +
    (Number.isSafeInteger(descriptor?.byteLength) && descriptor.byteLength > 0 ? Math.ceil(descriptor.byteLength / 3) * 4 : 0), 0);
}

/** Resolve, verify and encode admitted image bytes without accepting arbitrary host paths. */
export async function loadPromptAttachments(cwd, descriptors, limits = DEFAULT_LIMITS) {
  if (descriptors === undefined) return undefined;
  if (!Array.isArray(descriptors) || descriptors.length < 1 || descriptors.length > limits.attachmentCount) {
    throw coded("ACP_RUNTIME_PROMPT_ATTACHMENTS_INVALID");
  }
  const root = await realpath(cwd);
  const seen = new Set();
  let total = 0;
  const attachments = [];
  for (const descriptor of descriptors) {
    validateDescriptor(descriptor, seen, limits.attachmentBytes);
    const target = path.resolve(root, ...descriptor.relativePath.split("/"));
    const actual = await realpath(target).catch(() => {
      throw coded("ACP_RUNTIME_PROMPT_ATTACHMENT_UNAVAILABLE");
    });
    if (!within(root, actual)) throw coded("ACP_RUNTIME_PROMPT_ATTACHMENT_OUTSIDE_WORKSPACE");
    const metadata = await stat(actual);
    if (!metadata.isFile() || metadata.size !== descriptor.byteLength) {
      throw coded("ACP_RUNTIME_PROMPT_ATTACHMENT_INTEGRITY_FAILED");
    }
    total += metadata.size;
    if (total > limits.attachmentTotalBytes) throw coded("ACP_RUNTIME_PROMPT_ATTACHMENTS_TOO_LARGE");
    const bytes = await readFile(actual);
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (digest !== descriptor.contentDigest) {
      throw coded("ACP_RUNTIME_PROMPT_ATTACHMENT_INTEGRITY_FAILED");
    }
    attachments.push({ mediaType: descriptor.mediaType, data: bytes.toString("base64") });
  }
  return attachments;
}

/** Validate the control-plane descriptor before touching the filesystem. */
function validateDescriptor(value, seen, maximumBytes) {
  if (
    typeof value !== "object" || value === null || Array.isArray(value) ||
    typeof value.relativePath !== "string" || value.relativePath.length < 1 || value.relativePath.length > 4_096 ||
    value.relativePath.includes("\0") || value.relativePath.includes("\\") || value.relativePath.startsWith("/") ||
    /^[A-Za-z]:/u.test(value.relativePath) ||
    value.relativePath.split("/").some(segment => segment === "" || segment === "." || segment === "..") ||
    !IMAGE_MEDIA_TYPES.has(value.mediaType) ||
    !Number.isSafeInteger(value.byteLength) || value.byteLength < 1 || value.byteLength > maximumBytes ||
    !/^sha256:[a-f0-9]{64}$/u.test(value.contentDigest) || seen.has(value.relativePath)
  ) {
    throw coded("ACP_RUNTIME_PROMPT_ATTACHMENT_INVALID");
  }
  seen.add(value.relativePath);
}

/** Compare canonical paths by segments rather than vulnerable string prefixes. */
function within(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Attach a closed machine-readable cause without exposing path or content. */
function coded(code) {
  return Object.assign(new Error(code), { code });
}
