/**
 * ADR-387: a Code mode file tab. Reads the file once into its editor session, then shows the editor, which loads on
 * demand. A current file reads as it is now; a Git snapshot reads at its exact commit and stays read-only.
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { projectRelativePath, validateProjectWorkspaceDirectory, type ProjectWorkspaceFileLocation, type ProjectWorkspaceFilesPort,
  type ProjectWorkspaceTextFile } from "../core/project-workspace-files.js";
import type { CodeDefinitionOutcome, CodeDefinitionRequest, CodeEditorSessions } from "./code-editor-sessions.js";
import { workspaceReadFailure, type WorkspaceReadFailure } from "./workspace-read-failure.js";
import { WorkspaceReadFailureIndicator } from "./WorkspaceReadFailureIndicator.js";

const ProjectCodeEditor = lazy(() => import("./ProjectCodeEditor.js"));

export interface ProjectCodeFileViewProps {
  readonly projectId: string;
  readonly projectName: string;
  readonly tabId: string;
  readonly relativePath: string;
  readonly workspaceRevision: string;
  readonly location?: ProjectWorkspaceFileLocation;
  readonly workspaceFiles: ProjectWorkspaceFilesPort;
  readonly sessions: CodeEditorSessions;
  readonly onFailure: (failure: WorkspaceReadFailure | undefined) => void;
  /** Move a Git snapshot tab whose revision is gone to the latest one, only when the human asks. */
  readonly onRevisionChange?: (path: string, previous: string, next: string) => void;
  readonly onDefinition?: (request: CodeDefinitionRequest) => Promise<CodeDefinitionOutcome>;
  readonly onReferences?: (identifier: string) => void;
}

/** UI-159/160/176: read through the authorized port, check the reply's shape, and keep the text in the file's session. */
export function ProjectCodeFileView({ projectId, projectName, tabId, relativePath, workspaceRevision, location, workspaceFiles,
  sessions, onFailure, onRevisionChange, onDefinition, onReferences }: ProjectCodeFileViewProps) {
  const [state, setState] = useState<{ readonly status: "loading" | "ready" } | { readonly status: "failed"; readonly failure: WorkspaceReadFailure }>(
    () => sessions.get(tabId) === undefined ? { status: "loading" } : { status: "ready" });
  const [reload, setReload] = useState(0);
  const [openLatest, setOpenLatest] = useState(false);
  const callbacks = useRef({ onFailure, onRevisionChange });
  callbacks.current = { onFailure, onRevisionChange };
  // A current file names the file; only a Git snapshot reads at its exact revision.
  const current = workspaceRevision.startsWith("folder:");

  useEffect(() => {
    if (sessions.get(tabId) !== undefined) { setState({ status: "ready" }); return; }
    const abort = new AbortController();
    setState({ status: "loading" });
    const failed = (error: unknown): void => {
      if (abort.signal.aborted) return;
      const failure = workspaceReadFailure(error, "file");
      setState({ status: "failed", failure });
      callbacks.current.onFailure(failure);
    };
    if (openLatest && !current) {
      // A snapshot whose revision is gone moves to the latest one only on the human's request.
      const request = { projectId, relativePath: "", signal: abort.signal };
      void Promise.resolve().then(() => workspaceFiles.listDirectory(request)).then((value) => {
        const latest = validateProjectWorkspaceDirectory(value, request);
        if (abort.signal.aborted) return;
        if (latest.workspaceRevision === workspaceRevision) failed(new Error("PROJECT_WORKSPACE_REVISION_UNAVAILABLE"));
        else callbacks.current.onRevisionChange?.(relativePath, workspaceRevision, latest.workspaceRevision);
      }).catch(failed);
      return () => abort.abort();
    }
    const read = current && workspaceFiles.readCurrentFile !== undefined
      ? workspaceFiles.readCurrentFile({ projectId, relativePath, signal: abort.signal })
      : workspaceFiles.readFile({ projectId, relativePath, workspaceRevision, signal: abort.signal });
    void Promise.resolve(read).then((file) => {
      if (abort.signal.aborted) return;
      if (!validFile(file, relativePath)) throw new Error("PROJECT_WORKSPACE_RESPONSE_INVALID");
      sessions.open({ key: tabId, relativePath, language: file.language, byteLength: file.byteLength, truncated: file.truncated,
        // A workspace that says nothing about editing keeps the file read-only.
        editing: file.editing ?? { editable: false, reason: "snapshot" },
        ...(file.sha256 === undefined ? {} : { baseSha256: file.sha256 }), initialText: file.content, dirty: false });
      setState({ status: "ready" });
      callbacks.current.onFailure(undefined);
    }).catch(failed);
    return () => abort.abort();
  }, [current, openLatest, projectId, relativePath, reload, sessions, tabId, workspaceFiles, workspaceRevision]);

  const session = state.status === "ready" ? sessions.get(tabId) : undefined;
  if (state.status === "failed") {
    const latest = state.failure.stale && !current && onRevisionChange !== undefined;
    return <div className="workspace-tabs__state workspace-tabs__state--failed" role="alert">
      <WorkspaceReadFailureIndicator failure={state.failure} />
      <strong>File unavailable</strong>
      <p>{state.failure.message}</p>
      {latest && <p>Open latest revision uses the current integrated revision, not a live branch checkout.</p>}
      <button type="button" onClick={() => {
        setOpenLatest((value) => value || latest);
        setReload((value) => value + 1);
      }}>{latest ? "Open latest revision" : "Try again"}</button>
    </div>;
  }
  if (session === undefined) return <div className="workspace-tabs__state" role="status">Opening {relativePath}...</div>;
  return <section className="workspace-file project-code-file">
    <CodeBreadcrumb projectName={projectName} relativePath={relativePath} />
    <Suspense fallback={<div className="workspace-tabs__state" role="status">Opening the editor…</div>}>
      <ProjectCodeEditor projectId={projectId} session={session} sessions={sessions} workspaceFiles={workspaceFiles}
        {...(location === undefined ? {} : { location })}
        {...(onDefinition === undefined ? {} : { onDefinition: (site) => onDefinition({ ...site, relativePath, workspaceRevision }) })}
        {...(onReferences === undefined ? {} : { onReferences })} />
    </Suspense>
  </section>;
}

/** The reply's shape, bounded as the read path promises: exact path, at most 1 MiB of text, short type labels. */
function validFile(file: ProjectWorkspaceTextFile, relativePath: string): boolean {
  return file !== null && typeof file === "object" && file.relativePath === relativePath && typeof file.content === "string" &&
    file.content.length <= 1_048_576 && typeof file.language === "string" && file.language.length <= 128 &&
    typeof file.mediaType === "string" && file.mediaType.length <= 128 && Number.isSafeInteger(file.byteLength) && file.byteLength >= 0 &&
    typeof file.truncated === "boolean" && (file.sha256 === undefined || /^[a-f0-9]{64}$/u.test(file.sha256));
}

/** UI-159/160: display-only location from an admitted relative path, never a host path or navigation grant. */
function CodeBreadcrumb({ projectName, relativePath }: { readonly projectName: string; readonly relativePath: string }) {
  const viewport = useRef<HTMLElement>(null);
  const segments = useMemo(() => {
    try { return [projectName, ...projectRelativePath(relativePath).split("/")]; }
    catch { return undefined; }
  }, [projectName, relativePath]);
  useEffect(() => {
    if (viewport.current !== null) viewport.current.scrollLeft = viewport.current.scrollWidth;
  }, [segments]);
  if (segments === undefined) return null;
  return <nav ref={viewport} className="project-code-workspace__breadcrumb" aria-label="File path" tabIndex={0} dir="ltr" title={segments.join(" › ")}>
    <ol>
      {segments.map((segment, index) => <li key={index}>
        {index > 0 && <span className="project-code-workspace__path-separator" aria-hidden="true">›</span>}
        <span aria-current={index === segments.length - 1 ? "page" : undefined}><bdi>{segment}</bdi></span>
      </li>)}
    </ol>
  </nav>;
}
