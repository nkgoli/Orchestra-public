/** Preview already-authorized file bytes as an image or lazily loaded PDF; this view does not fetch a host file or navigate to its path. */
import { lazy, Suspense, useEffect, useState } from "react";
import type { OutputMediaContent } from "../core/workspace-tabs.js";

const WorkspacePdfView = lazy(() => import("./WorkspacePdfView.js"));

/** UI-160: only selected-file bytes reach the view; browser credentials and native APIs do not. */
export default function WorkspaceMediaView({ file }: { readonly file: OutputMediaContent }) {
  return file.mediaType === "application/pdf" ? (
    <Suspense fallback={<div className="workspace-tabs__state" role="status">Loading PDF viewer...</div>}>
      <WorkspacePdfView file={file} />
    </Suspense>
  ) : <WorkspaceImageView file={file} />;
}

/** Own and revoke a blob URL for the selected image, resetting decode errors and fit mode when the file changes. */
function WorkspaceImageView({ file }: { readonly file: OutputMediaContent }) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [actualSize, setActualSize] = useState(false);

  useEffect(() => {
    const next = URL.createObjectURL(new Blob([file.bytes], { type: file.mediaType }));
    setUrl(next);
    setFailed(false);
    setActualSize(false);

    return () => URL.revokeObjectURL(next);
  }, [file]);
  if (failed) return <div className="workspace-tabs__state" role="alert">Image preview unavailable. The image may be incomplete or damaged.</div>;
  return (
    <div className="workspace-media">
      <div className="workspace-media__toolbar">
        <span>Image preview · Unverified file</span>
        <button type="button" onClick={() => setActualSize((value) => !value)}>{actualSize ? "Fit image" : "Actual size"}</button>
      </div>
      <div className={`workspace-media__viewport${actualSize ? " workspace-media__viewport--actual" : ""}`}>
        {url !== undefined && <img src={url} alt={file.relativePath} onError={() => setFailed(true)} />}
      </div>
    </div>
  );
}
