/** UI-160. Offer complete Studio files from a sealed submission without navigating the app to agent HTML. */
import type { OutputFileContent, OutputMediaContent } from "../core/workspace-tabs.js";

/** Only exact exported filenames are offered. Active content stays inert until opened separately by the user. */
export function StudioDownload({ file }: { readonly file: OutputFileContent | OutputMediaContent }) {
  const match = /^(?:output\/)?studio\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/(index\.html|drawing\.svg|model\.stl|recipe\.json|(?:document|lesson|presentation|dashboard)\.pdf)$/u.exec(file.relativePath);
  const name = match?.[1];
  if (!name || file.truncated) return null;
  const active = name === "index.html" || name === "drawing.svg";
  const download = () => {
    const bytes = "kind" in file ? file.bytes : new TextEncoder().encode(file.content);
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
  };
  return <div className="workspace-file__notice">
    <button type="button" onClick={download}>Download {name}</button>
    {active && <small> Only open this file in a browser if you trust its contents.</small>}
  </div>;
}
