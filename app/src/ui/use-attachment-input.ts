/** Native file selection, clipboard and drag events shared by Chat and the initial project brief. */
import { useRef, useState, type ChangeEvent, type HTMLAttributes, type RefObject } from "react";

/** Leave text editing to the browser. Only file transfers are consumed, even while sending is blocked. */
export function useAttachmentInput(canAttach: boolean, selectFiles: (files: readonly File[]) => void,
  editor: RefObject<HTMLTextAreaElement | null>) {
  const picker = useRef<HTMLInputElement>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const events: HTMLAttributes<HTMLElement> = {
    onPaste(event) {
      const files = filesFromTransfer(event.clipboardData, "clipboard");
      if (!files.length) return;
      event.preventDefault();
      if (canAttach) selectFiles(files);
    },
    onDragEnter(event) {
      if (!transferContainsFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (canAttach) setDraggingFiles(true);
    },
    onDragOver(event) {
      if (!transferContainsFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = canAttach ? "copy" : "none";
    },
    onDragLeave(event) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      setDraggingFiles(false);
    },
    onDrop(event) {
      setDraggingFiles(false);
      const files = filesFromTransfer(event.dataTransfer, "drop");
      if (!files.length) return;
      event.preventDefault();
      if (canAttach) selectFiles(files);
    },
  };
  const fileInput = {
    ref: picker, type: "file", className: "sr-only", tabIndex: -1, multiple: true,
    "aria-label": "Attach files", disabled: !canAttach,
    onChange(event: ChangeEvent<HTMLInputElement>) {
      if (!canAttach) return;
      const files = Array.from(event.currentTarget.files ?? []);
      event.currentTarget.value = "";
      if (files.length) selectFiles(files);
      editor.current?.focus();
    },
  };
  return { events, fileInput, draggingFiles, chooseFiles: () => picker.current?.click() };
}

type AttachmentTransferSource = "clipboard" | "drop";

/** Prefer the transfer’s file list, fall back to file items and assign names only to unnamed clipboard files. */
function filesFromTransfer(
  transfer: DataTransfer,
  source: AttachmentTransferSource,
): readonly File[] {
  const directFiles = Array.from(transfer.files ?? []);
  const files =
    directFiles.length > 0
      ? directFiles
      : Array.from(transfer.items ?? [])
          .filter((item) => item.kind === "file")
          .map((item) => item.getAsFile())
          .filter((file): file is File => file !== null);

  return source === "clipboard"
    ? files.map((file, index) => namedClipboardFile(file, index))
    : files;
}

/** Detect file-bearing drag data before allowing the composer to consume the gesture. */
function transferContainsFiles(transfer: DataTransfer): boolean {
  return (
    Array.from(transfer.types ?? []).includes("Files") ||
    (transfer.files?.length ?? 0) > 0 ||
    Array.from(transfer.items ?? []).some((item) => item.kind === "file")
  );
}

/** Preserve named files and create a metadata-preserving wrapper only when a pasted file needs a display name. */
function namedClipboardFile(file: File, index: number): File {
  if (file.name.trim().length > 0) return file;
  const extension = clipboardExtension(file.type);
  const kind = file.type.startsWith("image/") ? "image" : "file";
  const safeName = `pasted-${kind}-${index + 1}${extension ? "." + extension : ""}`;
  return new File([file], safeName, {
    type: file.type,
    lastModified: file.lastModified,
  });
}

/** Give nameless clipboard documents a useful extension. The service still verifies their bytes. */
function clipboardExtension(mediaType: string): string | undefined {
  switch (mediaType.toLowerCase().split(";")[0]) {
    case "application/pdf": return "pdf";
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document": return "docx";
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": return "xlsx";
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation": return "pptx";
    case "text/plain": return "txt";
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
      return "bmp";
    default:
      return undefined;
  }
}
