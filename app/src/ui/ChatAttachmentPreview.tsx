/** Display attachment metadata and optionally fetch an image thumbnail through the supplied preview capability, revoking blob URLs on replacement or cleanup. */
import { useEffect, useRef, useState } from "react";
import type { ChatAttachmentReference } from "../core/chat-activity.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";

/** Keep admitted files visible and removable in either composer until the message is sent. */
export function PendingAttachments({ pending, uploading, failure, loadPreview, onRemove }: {
  readonly pending: readonly ChatAttachmentReference[];
  readonly uploading: boolean;
  readonly failure: string | undefined;
  readonly loadPreview: ((attachment: ChatAttachmentReference, signal?: AbortSignal) => Promise<Blob | undefined>) | undefined;
  readonly onRemove: ((attachmentId: string) => void) | undefined;
}) {
  if (!pending.length && !uploading && !failure) return null;
  return <div className="factory-chat__pending-attachments" aria-live="polite">
    {pending.length > 0 && <ul aria-label="Files ready to send">
      {pending.map(attachment => <ChatAttachmentPreview key={attachment.attachmentId} attachment={attachment}
        {...(loadPreview && { loadPreview })}
        {...(onRemove && { onRemove: () => onRemove(attachment.attachmentId) })} />)}
    </ul>}
    {uploading && <small>Uploading securely…</small>}
    {failure && <small role="alert">{failure}</small>}
  </div>;
}

/** Keep thumbnail ownership tied to attachment identity, digest and version; failed or unavailable previews retain the metadata card. */
export function ChatAttachmentPreview({
  attachment,
  loadPreview,
  onRemove,
}: {
  readonly attachment: ChatAttachmentReference;
  readonly loadPreview?: (
    attachment: ChatAttachmentReference,
    signal?: AbortSignal,
  ) => Promise<Blob | undefined>;
  readonly onRemove?: () => void;
}) {
  const kind = attachmentKind(attachment.detectedMediaType);
  const [previewUrl, setPreviewUrl] = useState<string>();
  const loadPreviewRef = useRef(loadPreview);
  loadPreviewRef.current = loadPreview;

  useEffect(() => {
    setPreviewUrl(undefined);
    if (kind.tone !== "image" || loadPreviewRef.current === undefined) return;
    const abort = new AbortController();
    let active = true;
    let objectUrl: string | undefined;
    void loadPreviewRef.current(attachment, abort.signal).then((blob) => {
      if (!active || blob === undefined || typeof URL.createObjectURL !== "function") {
        return;
      }
      objectUrl = URL.createObjectURL(blob);
      setPreviewUrl(objectUrl);
    }).catch(() => undefined);

    return () => {
      active = false;
      abort.abort();
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
    };
  }, [
    attachment.attachmentId,
    attachment.contentDigest,
    attachment.versionId,
    kind.tone,
  ]);
  return (
    <li
      className={`chat-attachment-preview chat-attachment-preview--${kind.tone}${
        previewUrl === undefined ? "" : " is-preview-ready"
      }`}
      aria-label={`${attachment.safeName}, ${kind.label}, ${formatByteLength(attachment.byteLength)}`}
    >
      {previewUrl === undefined ? (
        <span className="chat-attachment-preview__icon" aria-hidden="true">
          <FactoryIcon name={kind.icon} size={20} />
        </span>
      ) : (
        <span className="chat-attachment-preview__media" aria-hidden="true">
          <img
            src={previewUrl}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => {
              URL.revokeObjectURL(previewUrl);
              setPreviewUrl(undefined);
            }}
          />
        </span>
      )}
      <span className="chat-attachment-preview__details">
        <strong title={attachment.safeName}>{attachment.safeName}</strong>
        <small>
          {kind.label} · {formatByteLength(attachment.byteLength)}
        </small>
      </span>
      {onRemove !== undefined && (
        <button
          type="button"
          className="chat-attachment-preview__remove"
          aria-label={`Remove ${attachment.safeName}`}
          onClick={onRemove}
        >
          <FactoryIcon name="x" size={15} />
        </button>
      )}
    </li>
  );
}

/** Format the projected byte count in B, rounded-up KB or one-decimal MB for attachment chrome. */
export function formatByteLength(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** Choose display tone and icon from the detected media type, with a generic file fallback. */
function attachmentKind(mediaType: string): {
  readonly tone: "image" | "document" | "text" | "file";
  readonly label: string;
  readonly icon: "image" | "file" | "code";
} {
  const normalized = mediaType.toLowerCase();
  if (normalized.startsWith("image/")) {
    return { tone: "image", label: "Image", icon: "image" };
  }
  if (
    normalized === "application/pdf" ||
    normalized.includes("officedocument") ||
    normalized.includes("msword")
  ) {
    return { tone: "document", label: documentLabel(normalized), icon: "file" };
  }
  if (
    normalized.startsWith("text/") ||
    normalized.includes("json") ||
    normalized.includes("xml")
  ) {
    return { tone: "text", label: "Text", icon: "code" };
  }
  return { tone: "file", label: "File", icon: "file" };
}

/** Name recognized document families while leaving unknown document subtypes generically labeled. */
function documentLabel(mediaType: string): string {
  if (mediaType === "application/pdf") return "PDF";
  if (mediaType.includes("presentation")) return "Presentation";
  if (mediaType.includes("spreadsheet") || mediaType.includes("excel")) {
    return "Spreadsheet";
  }
  return "Document";
}
