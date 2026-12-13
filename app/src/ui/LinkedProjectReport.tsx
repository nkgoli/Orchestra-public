/** UI-120/173: explicitly opened project reports read through the service; a link never opens a local OS path. */
import { lazy, Suspense, useEffect, useState } from "react";
import type { ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import type { LinkedDocumentTarget, OutputFileContent, ProjectArtifactCitation } from "../core/workspace-tabs.js";
import { ArtifactContent, readArtifactPreview, type ArtifactPreviewContent } from "./ProjectArtifactList.js";
import { ConversationMarkdown } from "./ConversationMarkdown.js";
import "./project-artifacts.css";

const WorkspaceMediaView = lazy(() => import("./WorkspaceMediaView.js"));

/** Navigation remains an explicit capability, separately from the content returned by the service. */
export interface ReportLinkOpeners {
  readonly onOpenLink?: (href: string) => void;
  readonly onOpenArtifact?: (artifact: ProjectArtifactCitation) => void;
  readonly onOpenSavedFile?: (reference: string) => void;
}

type Loaded = { readonly kind: "artifact"; readonly preview: ArtifactPreviewContent }
  | { readonly kind: "savedFile"; readonly file: OutputFileContent };

/** One lazy, cancellable preview for a chat citation, including links in the report itself. */
export default function LinkedProjectReport({ projectId, client, target, ...openers }: ReportLinkOpeners & {
  readonly projectId: string;
  readonly client: ProjectWorkspaceFilesPort;
  readonly target: LinkedDocumentTarget;
}) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ readonly key: string; readonly value: Loaded | null }>();
  const reference = target.kind === "artifact" ? target.id : target.reference;
  const kind = target.kind;
  const path = target.kind === "artifact" ? target.path : undefined;
  const key = JSON.stringify([projectId, kind, reference, path, attempt]);
  const loaded = result?.key === key ? result.value : undefined;
  useEffect(() => {
    const abort = new AbortController();
    void Promise.resolve().then(async (): Promise<Loaded | null> => {
      abort.signal.throwIfAborted();
      if (kind === "artifact") {
        const preview = await readArtifactPreview(client, projectId, { id: reference, ...(path === undefined ? {} : { path }) }, abort.signal);
        return preview === null ? null : { kind, preview };
      }
      if (client.readLinkedFile === undefined) return null;
      return { kind, file: await client.readLinkedFile({ projectId, reference, signal: abort.signal }) };
    }).then((value) => { if (!abort.signal.aborted) setResult({ key, value }); },
      () => { if (!abort.signal.aborted) setResult({ key, value: null }); });
    return () => abort.abort();
  }, [client, projectId, kind, reference, path, attempt, key]);
  const title = loaded?.kind === "artifact" ? path ?? ("read" in loaded.preview
    ? loaded.preview.videoPath ?? loaded.preview.read.artifact.title : "Artifact preview")
    : loaded?.kind === "savedFile" ? loaded.file.relativePath.split("/").at(-1) ?? "Saved report"
      : kind === "savedFile" ? reference.split("/").at(-1) ?? "Saved report" : path ?? "Artifact";
  return (
    <article className="workspace-document" aria-label={title}>
      <h2>{title}</h2>
      {path !== undefined && openers.onOpenArtifact !== undefined &&
        <button type="button" className="project-artifacts__back" onClick={() => openers.onOpenArtifact?.({ id: reference })}>All files</button>}
      {loaded === undefined ? <p role="status">Opening file…</p>
        : loaded === null ? <p role="alert">Couldn’t open this file. <button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</button></p>
          : loaded.kind === "artifact" ? ("media" in loaded.preview
            ? <Suspense fallback={<p role="status">Opening file…</p>}><WorkspaceMediaView file={loaded.preview.media} /></Suspense>
            : <ArtifactContent preview={loaded.preview} client={client} projectId={projectId}
              markdown={(path === undefined ? loaded.preview.read.artifact.mediaType : loaded.preview.read.mediaType) === "text/markdown"}
              onOpenFile={(file) => openers.onOpenArtifact?.({ id: reference, path: file })} {...openers} />)
            : <>
              {loaded.file.mediaType === "text/markdown" ? <ConversationMarkdown source={loaded.file.content} whole {...openers} /> : <pre>{loaded.file.content}</pre>}
              {loaded.file.truncated && <p>Only the beginning is shown.</p>}
            </>}
    </article>
  );
}
