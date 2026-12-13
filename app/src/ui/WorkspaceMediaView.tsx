/** Preview already-authorized file bytes as an image, submitted MP4 or lazily loaded PDF; this view does not fetch a host file or navigate to its path. */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { OutputMediaContent } from "../core/workspace-tabs.js";

const WorkspacePdfView = lazy(() => import("./WorkspacePdfView.js"));

/** UI-160: only selected-file bytes reach the view; browser credentials and native APIs do not. */
export default function WorkspaceMediaView({ file }: { readonly file: OutputMediaContent }) {
  if (file.mediaType === "model/stl") return <div className="workspace-tabs__state">
    <strong>3D printing model</strong>
    <p>Open the downloaded STL in a slicer set to millimetres. See drawing.svg for dimensions.</p>
  </div>;
  if (file.mediaType === "video/mp4") return <WorkspaceVideoView file={file} />;
  return file.mediaType === "application/pdf" ? (
    <Suspense fallback={<div className="workspace-tabs__state" role="status">Loading PDF viewer...</div>}>
      <WorkspacePdfView file={file} />
    </Suspense>
  ) : <WorkspaceImageView file={file} />;
}

/** The player sees only this submission's bytes. Stop playback and release the decoder when the selection closes. */
function WorkspaceVideoView({ file }: { readonly file: OutputMediaContent }) {
  const player = useRef<HTMLVideoElement>(null);
  // The artifact dialog may update the display name while retaining the same media bytes.
  const { bytes } = file;
  const [failed, setFailed] = useState<OutputMediaContent["bytes"]>();
  useEffect(() => {
    const video = player.current;
    if (video === null) return undefined;
    const url = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
    video.src = url;
    return () => {
      video.pause();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
    };
  }, [bytes, failed]);

  if (failed === bytes) return <div className="workspace-tabs__state" role="alert">
    Video preview unavailable. The MP4 may be damaged or use an unsupported codec.
  </div>;
  return (
    <div className="workspace-media">
      <div className="workspace-media__toolbar"><span>Video preview · Unverified file</span></div>
      <div className="workspace-media__viewport">
        <video ref={player} aria-label={file.relativePath} controls playsInline preload="metadata"
          controlsList="nodownload noremoteplayback" disableRemotePlayback disablePictureInPicture onError={() => setFailed(bytes)} />
      </div>
    </div>
  );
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
