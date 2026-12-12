/** Track admitted attachment references for the draft message without publishing them as chat until send succeeds. */

import { useSyncExternalStore } from "react";
import type { HumanChatDraftSource } from "./human-chat-draft.js";
import type { ChatAttachmentReference } from "../core/chat-activity.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";

/** Manage pending references, upload status and count-limit feedback within the service's per-message limit (ADR-327; ten by default). */
export function useChatAttachments(
  draft: HumanChatDraftSource,
  uploadAttachment: ProjectCockpitCommands["uploadAttachment"],
  perMessage = 10,
  maxBytes?: number,
) {
  const { attachments: pending, uploading, uploadFailure } = useSyncExternalStore(draft.subscribeDelivery, draft.getDelivery);
  const invalid = pending.length > perMessage || (maxBytes !== undefined && pending.some(file => file.byteLength > maxBytes));
  const failure = invalid ? "These files exceed the current project limits. Remove files before sending." : uploadFailure;
  const setFailure = (message: string) => draft.patchDelivery({ uploadFailure: message });

  /** Upload the selected batch sequentially, stop at an explicit refusal and retain admitted references after a normally completed loop. */
  const uploadFiles = async (files: readonly File[]): Promise<void> => {
    const current = draft.getDelivery();
    if (!uploadAttachment || !files.length || current.uploading || current.sending || current.replyTo) return;
    const remaining = perMessage - current.attachments.length;
    if (remaining <= 0 || files.length > remaining) {
      setFailure(`A message can include up to ${perMessage} files.`);
      return;
    }
    draft.patchDelivery({ uploading: true, uploadFailure: undefined });
    const admitted: ChatAttachmentReference[] = [];
    try {
      for (const file of files) {
        const attachment = await uploadAttachment(file);
        if (!draft.getDelivery().uploading) return;
        if (attachment === undefined) {
          setFailure(
            "One or more files were refused and were not shared with the team.",
          );
          break;
        }
        admitted.push(attachment);
      }
    } catch {
      if (draft.getDelivery().uploading) setFailure("Some files could not be uploaded. Check the attached files before sending.");
    } finally {
      if (draft.getDelivery().uploading) draft.patchDelivery({ uploading: false, attachments: [...draft.getDelivery().attachments, ...admitted] });
    }
  };

  return {
    pending,
    uploading,
    failure,
    invalid,
    uploadFiles,
    canIncludeFrame: (frame: File) => pending.length < perMessage && (maxBytes === undefined || frame.size <= maxBytes),
    clear: () => draft.patchDelivery({ attachments: [], uploadFailure: undefined }),
    remove: (attachmentId: string) => draft.patchDelivery({
      attachments: draft.getDelivery().attachments.filter(item => item.attachmentId !== attachmentId),
      uploadFailure: undefined,
    }),
  } as const;
}
