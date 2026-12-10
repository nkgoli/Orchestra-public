/** Display the committed reply target and optional attachment as quoted context, preserving the explicit unavailable-message state. */
import type { ChatReplyPreview as ReplyPreview } from "../core/chat-activity.js";
import { ChatAttachmentPreview } from "./ChatAttachmentPreview.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";

/** A quote is source context, never executable content or a completion claim. */
export function ChatReplyPreview({ preview, composing = false, loadAttachmentPreview }: {
  readonly preview: ReplyPreview;
  readonly composing?: boolean;
  readonly loadAttachmentPreview?: ProjectCockpitCommands["loadAttachmentPreview"];
}) {
  return <blockquote className="chat-reply-preview" aria-label={composing ? "Reply target" : "Reply to original message"}>
    {preview.unavailable === true ? <span className="chat-reply-preview__excerpt">Original message is unavailable.</span> : <>
      <div className="chat-reply-preview__body">
        <div className="chat-reply-preview__byline">
          <strong>{composing ? "Replying to " : ""}{preview.senderName}</strong>
          <time dateTime={preview.committedAt} title={preview.committedAt}>{new Date(preview.committedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
        </div>
        <span className="chat-reply-preview__excerpt">{preview.excerpt || (preview.attachment ? preview.attachment.safeName : "Message")}</span>
      </div>
      {preview.attachment && <ul className="chat-reply-preview__attachment" aria-label="Original attachment">
        <ChatAttachmentPreview attachment={preview.attachment} loadPreview={loadAttachmentPreview} />
      </ul>}
    </>}
  </blockquote>;
}
