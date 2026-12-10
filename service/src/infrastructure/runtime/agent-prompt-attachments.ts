/** Project verified workspace images into the provider-neutral ACP prompt contract. Documents remain workspace files. */
import type { AgentPromptAttachment } from "../../domain/index.js";
import type { AgentWorkspaceInputAttachment } from "../../ports/index.js";

const IMAGE_MEDIA_TYPES = new Set<AgentPromptAttachment["mediaType"]>([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

/** Keep only admitted image types and retain their integrity-bound workspace coordinates. */
export function imagePromptAttachments(
  attachments: readonly AgentWorkspaceInputAttachment[],
): readonly AgentPromptAttachment[] | undefined {
  const images = attachments.flatMap((attachment) => {
    if (!attachment.detectedMediaType.startsWith("image/")) return [];
    if (!IMAGE_MEDIA_TYPES.has(attachment.detectedMediaType as AgentPromptAttachment["mediaType"])) {
      throw new Error("AGENT_PROMPT_IMAGE_MEDIA_TYPE_UNSUPPORTED");
    }
    return [{
      relativePath: attachment.relativePath,
      mediaType: attachment.detectedMediaType as AgentPromptAttachment["mediaType"],
      byteLength: attachment.byteLength,
      contentDigest: attachment.contentDigest,
    }];
  });
  return images.length === 0 ? undefined : images;
}
