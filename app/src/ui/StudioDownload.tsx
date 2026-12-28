/** UI-160. Offer complete Studio files from a sealed submission without navigating the app to agent HTML. */
import { studioRecipeForFile } from "@orchestra/schemas/wire/artifact-review";
import type { OutputFileContent, OutputMediaContent } from "../core/workspace-tabs.js";

/** Download completed Studio bytes only on request. Keep the blob available through the browser’s click handling. */
export function downloadStudioFile(name: string, bytes: BlobPart) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  try {
    const link = document.createElement("a");
    link.download = name;
    link.href = url;
    link.click();
  } finally {
    // Chromium may consume the URL after the click handler returns.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** Only exact exported filenames are offered. Active content stays inert until opened separately by the user. */
export function StudioDownload({ file }: { readonly file: OutputFileContent | OutputMediaContent }) {
  const path = file.relativePath.replace(/^output\//u, "");
  if (file.truncated || !studioRecipeForFile(path)) return null;
  const name = path.split("/").at(-1)!;
  const active = name === "index.html" || name === "drawing.svg";
  const download = () => {
    const bytes = "kind" in file ? file.bytes : new TextEncoder().encode(file.content);
    downloadStudioFile(name, bytes);
  };
  return <div className="workspace-file__notice">
    <button type="button" onClick={download}>Download {name}</button>
    {active && <small> Only open this file in a browser if you trust its contents.</small>}
  </div>;
}
