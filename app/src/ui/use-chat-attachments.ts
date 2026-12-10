/** Track admitted attachment references for the draft message without publishing them as chat until send succeeds. */

import { useState } from "react";
import type { ChatAttachmentReference } from "../core/chat-activity.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";

/** Manage pending references, upload status and count-limit feedback within the service's per-message limit (ADR-327; ten by default). */
export function useChatAttachments(
  uploadAttachment: ProjectCockpitCommands["uploadAttachment"],
  perMessage = 10,
) {
  const [pending, setPending] = useState<readonly ChatAttachmentReference[]>([]);
  const [uploading, setUploading] = useState(false);
  const [failure, setFailure] = useState<string>();

  /** Upload the selected batch sequentially, stop at an explicit refusal and retain admitted references after a normally completed loop. */
  const uploadFiles = async (files: readonly File[]): Promise<void> => {
    if (uploadAttachment === undefined || files.length === 0) return;
    const remaining = perMessage - pending.length;
    if (remaining <= 0 || files.length > remaining) {
      setFailure(`A message can include up to ${perMessage} files.`);
      return;
    }
    setUploading(true);
    setFailure(undefined);
    const admitted: ChatAttachmentReference[] = [];
    try {
      for (const file of files) {
        const attachment = await uploadAttachment(file);
        if (attachment === undefined) {
          setFailure(
            "One or more files were refused and were not shared with the team.",
          );
          break;
        }
        admitted.push(attachment);
      }
      if (admitted.length > 0) setPending((current) => [...current, ...admitted]);
    } finally {
      setUploading(false);
    }
  };

  return {
    pending,
    uploading,
    failure,
    uploadFiles,
    clear: () => setPending([]),
    remove: (attachmentId: string) =>

      setPending((current) =>
        current.filter((item) => item.attachmentId !== attachmentId)
      ),
  } as const;
}
