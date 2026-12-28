/** Copy only admitted input attachments into an assigned workspace with exact size/digest checks. Existing identical copies are reusable; inputs are excluded through trusted Git metadata. */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { ReviewedAssetBinding } from "../../domain/index.js";
import { reviewedVideoInputs } from "./reviewed-asset-materializer.js";
import { excludeWorktreePaths, type BoundGitWorktree } from "./bound-git-worktree.js";

import type {
  AgentWorkspaceInputAttachment,
  McpRequestContext,
  ProjectInputAttachmentReference,
  ProjectInputAttachmentStorePort,
} from "../../ports/index.js";

export interface MaterializeProjectInputsRequest {
  readonly projectId: string;
  readonly workspace: string;
  readonly gitWorktree?: BoundGitWorktree;
  readonly references: readonly ProjectInputAttachmentReference[];
  readonly coordinate:
    | { readonly kind: "message"; readonly messageId: string }
    | { readonly kind: "attachment" };
}

/**
 * Build a bounded, content-free diagnostic coordinate for an attachment copy.
 *
 * Message, attempt, and attachment identifiers are individually valid domain
 * coordinates but can exceed ADR-069's diagnostic identifier bound when joined.
 * Hashing the tuple keeps the operational record correlatable and deterministic
 * without placing the source identifiers or user content in diagnostic storage.
 */
export function projectInputMaterializationOperationId(
  actor: "manager" | "consultant",
  coordinateId: string,
  attachmentId: string,
): string {
  if (!coordinateId.trim() || !attachmentId.trim()) {
    throw new Error("PROJECT_INPUT_ATTACHMENT_DIAGNOSTIC_COORDINATE_INVALID");
  }
  const digest = createHash("sha256")
    .update(actor, "utf8")
    .update("\0", "utf8")
    .update(coordinateId, "utf8")
    .update("\0", "utf8")
    .update(attachmentId, "utf8")
    .digest("hex");
  return `${actor}-input:${digest}`;
}

/** Materialize each unique referenced attachment, verifying stored and installed bytes before returning workspace-relative coordinates. */
export async function materializeProjectInputs(
  store: Pick<ProjectInputAttachmentStorePort, "readBytes">,
  input: MaterializeProjectInputsRequest,
): Promise<readonly AgentWorkspaceInputAttachment[]> {
  const root = join(input.workspace, "inputs");
  await excludeWorktreePaths(input.workspace, ["/inputs/"], input.gitWorktree);
  const seen = new Set<string>();
  const materialized: AgentWorkspaceInputAttachment[] = [];
  for (const reference of input.references) {
    validateReference(reference);
    if (seen.has(reference.attachmentId)) {
      throw new Error("PROJECT_INPUT_ATTACHMENT_DUPLICATE");
    }
    seen.add(reference.attachmentId);
    const bytes = await store.readBytes({
      projectId: input.projectId,
      attachmentId: reference.attachmentId,
    });
    if (bytes === undefined) {
      throw new Error("PROJECT_INPUT_ATTACHMENT_UNAVAILABLE");
    }
    requireExpectedBytes(reference, bytes);
    const coordinate =
      input.coordinate.kind === "message"
        ? safeSegment(input.coordinate.messageId)
        : safeSegment(reference.attachmentId);
    // Two attachments in one message may share a display name. Give each copy
    // an ID-derived filename while retaining its extension for media input.
    const target = join(root, coordinate, uniqueWorkspaceName(reference));
    requireInside(input.workspace, target);
    await mkdir(dirname(target), { recursive: true });
    try {
      await writeFile(target, bytes, { flag: "wx" });
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      requireExpectedBytes(reference, await readFile(target));
    }
    requireExpectedBytes(reference, await readFile(target));
    materialized.push({
      ...reference,
      relativePath: relative(input.workspace, target).split(sep).join("/"),
    });
  }
  return materialized;
}

/**
 * Derive the local 3D launch manifest from one prepared Task. Reconstruct the attachment
 * coordinate even on recovery. Never accept a model path or enumerate the shared checkout.
 * The renderer rechecks each selected file against its digest before use.
 */
export function sceneImageInputs(
  workspace: string,
  attachments: readonly AgentWorkspaceInputAttachment[],
  assets: readonly ReviewedAssetBinding[],
): NonNullable<McpRequestContext["sceneInputs"]> {
  const images: Array<NonNullable<McpRequestContext["sceneInputs"]>[number]> = [];
  for (const attachment of attachments) {
    const { detectedMediaType, attachmentId, versionId, contentDigest, relativePath } = attachment;
    if (detectedMediaType !== "image/png" && detectedMediaType !== "image/jpeg") continue;
    validateReference(attachment);
    const revision = Number(versionId.split(":v")[1]);
    if (!Number.isSafeInteger(revision) || versionId !== attachmentId + ":v" + revision ||
        relativePath !== ["inputs", safeSegment(attachmentId), uniqueWorkspaceName(attachment)].join("/")) {
      throw new Error("PROJECT_INPUT_ATTACHMENT_REFERENCE_INVALID");
    }
    images.push({ assetId: attachmentId, revision, format: detectedMediaType === "image/png" ? "png" : "jpeg",
      sha256: contentDigest.slice("sha256:".length), path: join(workspace, relativePath) });
  }
  // Reuse the video renderer's approved implementation fence. Editing drafts and private game pins stay out.
  for (const { format, ...pin } of reviewedVideoInputs(workspace, assets)) {
    if (format === "png" || format === "jpg" || format === "jpeg") images.push({ ...pin, format });
  }
  return images;
}

/** Validate attachment/version/digest syntax and a single safe filename before constructing a target. */
function validateReference(reference: ProjectInputAttachmentReference): void {
  if (
    !/^attachment:[a-f0-9]{64}$/u.test(reference.attachmentId) ||
    !/^attachment:[a-f0-9]{64}:v[1-9][0-9]*$/u.test(reference.versionId) ||
    !/^sha256:[a-f0-9]{64}$/u.test(reference.contentDigest) ||
    reference.byteLength < 0 ||
    !Number.isSafeInteger(reference.byteLength) ||
    reference.safeName.length === 0 ||
    reference.safeName.length > 255 ||
    reference.safeName === "." ||
    reference.safeName === ".." ||
    reference.safeName.endsWith(".") ||
    isWindowsDeviceName(reference.safeName) ||
    /[\\/:*?"<>|\0]/u.test(reference.safeName)
  ) {
    throw new Error("PROJECT_INPUT_ATTACHMENT_REFERENCE_INVALID");
  }
}

/** Reject reserved Windows device stems even when a filename extension is present. */
function isWindowsDeviceName(name: string): boolean {
  const stem = name.split(".", 1)[0]!.toUpperCase();
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u.test(stem);
}

/** Require both the declared byte length and content digest for a copied attachment. */
function requireExpectedBytes(
  reference: ProjectInputAttachmentReference,
  bytes: Uint8Array,
): void {
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (bytes.byteLength !== reference.byteLength || digest !== reference.contentDigest) {
    throw new Error("PROJECT_INPUT_ATTACHMENT_INTEGRITY_FAILED");
  }
}

/** Reject a target that resolves to the workspace root or outside its relative subtree. */
function requireInside(workspace: string, target: string): void {
  const coordinate = relative(workspace, target);
  if (coordinate === "" || coordinate === ".." || coordinate.startsWith(`..${sep}`)) {
    throw new Error("PROJECT_INPUT_ATTACHMENT_TARGET_INVALID");
  }
}

/** Encode a nonempty opaque message/attachment coordinate as one directory segment. */
function safeSegment(value: string): string {
  if (!value.trim() || value.includes("\0")) {
    throw new Error("PROJECT_INPUT_ATTACHMENT_COORDINATE_INVALID");
  }
  return encodeURIComponent(value);
}

/** Preserve the media extension and fit a full attachment ID into one unique filename. */
function uniqueWorkspaceName(reference: ProjectInputAttachmentReference): string {
  const digest = reference.attachmentId.slice("attachment:".length);
  const dot = reference.safeName.lastIndexOf(".");
  const extension = dot > 0 ? reference.safeName.slice(dot) : "";
  const stem = dot > 0 ? reference.safeName.slice(0, dot) : reference.safeName;
  const available = 255 - digest.length - 1 - extension.length;
  if (available < 1) {
    // An unusually long extension cannot fit beside the digest. Keep the
    // unique identity even when the original suffix exceeds filename limits.
    return digest;
  }
  return `${stem.slice(0, available)}-${digest}${extension}`;
}

/** Recognize the exclusive-create replay case without swallowing other write failures. */
function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EEXIST"
  );
}
