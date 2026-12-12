/**
 * ADR-407: one catalog type's artifacts in a dialog, opened from the menu bar's Artifacts menu. Each artifact
 * shows once, at its latest version, with its title, summary, who saved it, when and its version; search and
 * a media kind narrow the list on the service's side (ADR-316 step 2). Markdown, text and JSON read in place,
 * images, PDFs and delivered videos preview in place, and a deliverable lists its files. The catalog projects the entries
 * (UI-157); this draws them and changes nothing.
 */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ProjectArtifactEntry, ProjectArtifactRead, ProjectArtifactType } from "@orchestra/schemas/wire/artifacts";
import type { ProjectArtifactMedia, ProjectWorkspaceFilesPort } from "../core/project-workspace-files.js";
import type { OutputMediaContent, ProjectArtifactCitation } from "../core/workspace-tabs.js";
import { formatCommittedInstant } from "./committed-instant.js";
import { ConversationMarkdown } from "./ConversationMarkdown.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import type { ReportLinkOpeners } from "./LinkedProjectReport.js";
import "./project-artifacts.css";

// An image, PDF or delivered video opens with the workspace's media view, loaded only when one opens.
const WorkspaceMediaView = lazy(() => import("./WorkspaceMediaView.js"));

/** A catalog type as the Artifacts menu names it, with what it holds. */
export interface ArtifactFolder {
  readonly type: ProjectArtifactType;
  readonly label: string;
  readonly holds: string;
}

/** The media kinds a list narrows to. */
const MEDIA: readonly { readonly value: ProjectArtifactMedia | ""; readonly label: string }[] = [
  { value: "", label: "All kinds" }, { value: "image", label: "Images" }, { value: "document", label: "Documents" },
  { value: "data", label: "Data" }, { value: "other", label: "Other" },
];

/** Media the preview draws as itself. */
const PREVIEW_MEDIA: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "application/pdf"]);

/** A delivered file that previews as itself, by its extension; the service checks its bytes. */
const previewsAsMedia = (path: string): boolean => /\.(?:png|jpe?g|gif|pdf|mp4)$/iu.test(path);

/** Who saved it, when, and its version; a deliverable also says how many files it holds. */
function meta(artifact: ProjectArtifactEntry): string {
  const files = artifact.files === undefined ? "" : ` · ${artifact.files} ${artifact.files === 1 ? "file" : "files"}`;
  return `${artifact.savedBy === "human" ? "You" : "Agent"} · ${formatCommittedInstant(artifact.savedAt)} · version ${artifact.version}${files}`;
}

/** One type's artifacts, with its search, media kind and pages; an entry opens in the preview above the list. */
export default function ProjectArtifactList({ projectId, client, folder, onClose, ...openers }: ReportLinkOpeners & {
  readonly projectId: string;
  readonly client: ProjectWorkspaceFilesPort;
  readonly folder: ArtifactFolder;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [opened, setOpened] = useState<ProjectArtifactEntry>();
  const [text, setText] = useState("");
  const [media, setMedia] = useState<ProjectArtifactMedia | "">("");
  // A search or a media kind starts again from its first page; the pages and the cursor belong to the query they were read for.
  const query = text.trim();
  const key = `${query}\n${media}`;
  const [cursor, setCursor] = useState<{ readonly key: string; readonly after: string }>();
  const after = cursor?.key === key ? cursor.after : undefined;
  const [pages, setPages] = useState<{ readonly key: string; readonly artifacts: readonly ProjectArtifactEntry[]; readonly next?: string }>();
  const shown = pages?.key === key ? pages : undefined;
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const element = dialog.current;
    if (element !== null && !element.open) element.showModal();
  }, []);
  useEffect(() => {
    if (client.listArtifacts === undefined) return undefined;
    const abort = new AbortController();
    setFailed(false);
    void client.listArtifacts({ projectId, type: folder.type, ...(query === "" ? {} : { text: query }), ...(media === "" ? {} : { media }),
      ...(after === undefined ? {} : { after }), signal: abort.signal }).then((result) => {
      if (abort.signal.aborted) return;
      setPages((previous) => ({ key, artifacts: after === undefined || previous?.key !== key ? result.artifacts : [...previous.artifacts, ...result.artifacts],
        ...(result.next === undefined ? {} : { next: result.next }) }));
    }, () => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [projectId, client, folder.type, key, after, retry]);
  const label = folder.label.toLowerCase();
  return createPortal(
    <>
      {/* On the document's body, so no workspace styles reach an artifact's content. */}
      <dialog ref={dialog} className="project-artifacts" aria-label={folder.label} data-type={folder.type} onCancel={onClose}>
        <header>
          <div>
            <h2>{folder.label}</h2>
            <p>{folder.holds}</p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose}><FactoryIcon name="x" size={16} /></button>
        </header>
        <div className="project-artifacts__filters">
          <input type="search" value={text} maxLength={120} placeholder={`Search ${label}`} aria-label={`Search ${label}`}
            onChange={(event) => setText(event.target.value)} />
          <select value={media} aria-label={`Kind of ${label}`} onChange={(event) => setMedia(event.target.value as ProjectArtifactMedia | "")}>
            {MEDIA.map(({ value, label: name }) => <option key={value} value={value}>{name}</option>)}
          </select>
        </div>
        {failed ? <p role="alert">Couldn’t load {folder.label}. <button type="button" onClick={() => setRetry((value) => value + 1)}>Retry</button></p>
          : shown === undefined ? <p role="status">Loading…</p>
          : shown.artifacts.length === 0 ? <p>{query === "" && media === "" ? `No ${label} yet.` : `No ${label} match.`}</p>
          : <ul>{shown.artifacts.map((artifact) => (
            <li key={artifact.id}>
              <button type="button" className="project-artifacts__entry" onClick={() => setOpened(artifact)}>
                <span className="project-artifacts__title">{artifact.title}</span>
                {artifact.summary !== undefined && <span className="project-artifacts__summary">{artifact.summary}</span>}
                <span className="project-artifacts__meta">{meta(artifact)}</span>
              </button>
            </li>
          ))}</ul>}
        {shown?.next !== undefined && !failed && (
          <button type="button" className="project-artifacts__more" onClick={() => setCursor({ key, after: shown.next! })}>More…</button>
        )}
      </dialog>
      {opened !== undefined && <ArtifactPreview key={opened.id} projectId={projectId} client={client} artifact={opened} onClose={() => setOpened(undefined)} {...openers} />}
    </>,
    document.body,
  );
}

/** What an opened artifact reads as: its content or selected media. */
export type ArtifactPreviewContent = { readonly read: ProjectArtifactRead } | { readonly media: OutputMediaContent };

/** Read the addressed file through the catalog's existing text or media route. */
export async function readArtifactPreview(client: ProjectWorkspaceFilesPort, projectId: string, citation: ProjectArtifactCitation,
  signal: AbortSignal, inputMediaType?: string): Promise<ArtifactPreviewContent | null> {
  const request = { projectId, ...citation, signal };
  const isInput = citation.id.startsWith("input:");
  const media = async () => {
    const file = await client.readArtifactMedia?.(request);
    return file === undefined ? null : { media: file };
  };
  if (citation.path !== undefined ? previewsAsMedia(citation.path) : isInput && PREVIEW_MEDIA.has(inputMediaType ?? "")) return media();
  const read = await client.readArtifact?.(request);
  signal.throwIfAborted();
  if (read === undefined) return null;
  return isInput && PREVIEW_MEDIA.has(read.artifact.mediaType ?? "") ? media() : { read };
}

/** Reads an artifact, or one file a deliverable holds, while it is open: undefined while reading, null when it cannot be read. */
function useArtifactContent(client: ProjectWorkspaceFilesPort, projectId: string, artifact: ProjectArtifactEntry, path: string | undefined) {
  const [loaded, setLoaded] = useState<ArtifactPreviewContent | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setLoaded(undefined);
    const abort = new AbortController();
    void readArtifactPreview(client, projectId, { id: artifact.id, ...(path === undefined ? {} : { path }) }, abort.signal,
      artifact.mediaType).then((value) => { if (!abort.signal.aborted) setLoaded(value); }, () => { if (!abort.signal.aborted) setLoaded(null); });
    return () => abort.abort();
  }, [client, projectId, artifact.id, artifact.mediaType, path, attempt]);
  return { loaded, retry: () => setAttempt((value) => value + 1) };
}

/** One artifact in a dialog above its list, drawn by what it is. */
function ArtifactPreview({ projectId, client, artifact, onClose, ...openers }: ReportLinkOpeners & {
  readonly projectId: string;
  readonly client: ProjectWorkspaceFilesPort;
  readonly artifact: ProjectArtifactEntry;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  // A deliverable opens on its files; one of them opens in place.
  const [path, setPath] = useState<string>();
  const { loaded, retry } = useArtifactContent(client, projectId, artifact, path);
  useEffect(() => {
    const element = dialog.current;
    if (element !== null && !element.open) element.showModal();
  }, []);
  return (
    <dialog ref={dialog} className="project-artifacts__preview" aria-label={artifact.title} onCancel={onClose}>
      <header>
        <div>
          <h2>{path ?? artifact.title}</h2>
          <p>{path === undefined ? meta(artifact) : artifact.title}</p>
        </div>
        <button type="button" aria-label="Close" onClick={onClose}><FactoryIcon name="x" size={16} /></button>
      </header>
      {path !== undefined && <button type="button" className="project-artifacts__back" onClick={() => setPath(undefined)}>All files</button>}
      {loaded === undefined ? <p role="status">Opening…</p>
        : loaded === null ? <p role="alert">Couldn’t open this artifact. <button type="button" onClick={retry}>Retry</button></p>
        : "media" in loaded ? (
          <Suspense fallback={<p role="status">Opening…</p>}>
            <WorkspaceMediaView file={{ ...loaded.media, relativePath: path ?? artifact.title }} />
          </Suspense>
        ) : <ArtifactContent read={loaded.read} markdown={(path === undefined ? artifact.mediaType : loaded.read.mediaType) === "text/markdown"} onOpenFile={setPath} {...openers} />}
    </dialog>
  );
}

/** An artifact's text, files or note, as the service read it. */
export function ArtifactContent({ read, markdown, onOpenFile, ...openers }: ReportLinkOpeners & { readonly read: ProjectArtifactRead; readonly markdown: boolean; readonly onOpenFile: (path: string) => void }) {
  if (read.files !== undefined) {
    return (
      <>
        <ul className="project-artifacts__files">
          {read.files.map((file) => <li key={file}><button type="button" onClick={() => onOpenFile(file)}>{file}</button></li>)}
        </ul>
        {read.filesOmitted !== undefined && <p>{read.filesOmitted} more {read.filesOmitted === 1 ? "file is" : "files are"} not listed.</p>}
      </>
    );
  }
  if (read.content !== undefined) {
    return (
      <>
        {markdown ? <ConversationMarkdown source={read.content} whole {...openers} /> : <pre>{read.content}</pre>}
        {read.truncated === true && <p>Only the beginning is shown.</p>}
      </>
    );
  }
  return <p>This file can’t be previewed here.</p>;
}
