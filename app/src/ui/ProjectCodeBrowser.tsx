/** Browse working files or admitted Git revisions using bounded, lazy directory reads and identity-scoped caches. */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import {
  MAX_EXPANDED_PROJECT_DIRECTORIES,
  projectRelativePath,
  validateProjectWorkspaceDirectory,
  validateProjectWorkspaceBranches,
  projectWorkspaceBranchKey,
  type ProjectWorkspaceBranches,
  type ProjectWorkspaceDirectory,
  type ProjectWorkspaceEntry,
  type ProjectWorkspaceFilesPort,
  type ProjectCodeSearchScope,
} from "../core/project-workspace-files.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { projectWorkspaceFileTab } from "../core/workspace-tabs.js";
import { workspaceReadFailure, type WorkspaceReadFailure } from "./workspace-read-failure.js";
import { WorkspaceReadFailureIndicator } from "./WorkspaceReadFailureIndicator.js";
import { fileCommandFailureMessage } from "./code-editor-messages.js";
import "./project-code-browser.css";

const MAX_CACHED_ENTRIES = 5_000;
const MAX_CONCURRENT_LISTS = 4;

type DirectoryState = {
  readonly status: "loading" | "ready" | "failed";
  readonly value?: ProjectWorkspaceDirectory;
  readonly failure?: WorkspaceReadFailure;
};

interface ProjectCodeBrowserProps {
  readonly projectId: string;
  readonly projectName: string;
  readonly active: boolean;
  readonly client?: ProjectWorkspaceFilesPort;
  readonly expandedDirectories: readonly string[];
  readonly selectedPath?: string;
  readonly selectedRevision?: string;
  readonly fileFailures?: ReadonlyMap<string, WorkspaceReadFailure>;
  readonly refreshKey?: number;
  readonly onExpandedDirectoriesChange: (paths: readonly string[]) => void;
  readonly onOpenFile: (relativePath: string, workspaceRevision: string) => void;
  readonly onSearchScopeChange?: (scope: ProjectCodeSearchScope) => void;
  /** ADR-387: create an empty current file and open it; delete one; whether one holds unsaved edits. */
  readonly onCreateFile?: (relativePath: string, workspaceRevision: string) => Promise<void>;
  readonly onDeleteFile?: (relativePath: string, workspaceRevision: string) => Promise<void>;
  readonly fileEdited?: (relativePath: string, workspaceRevision: string) => boolean;
}

/** UI-101/105/160: lazy, read-only workspace navigation, separate from agent output. */
export default function ProjectCodeBrowser({
  projectId, projectName, active, client, expandedDirectories, selectedPath, selectedRevision: activeFileRevision,
  fileFailures, refreshKey, onExpandedDirectoriesChange, onOpenFile, onSearchScopeChange, onCreateFile, onDeleteFile, fileEdited,
}: ProjectCodeBrowserProps) {
  const [, redraw] = useReducer((value: number) => value + 1, 0);
  const [refresh, setRefresh] = useState(0);
  const identity = useMemo(() => ({}), [client, projectId]);
  const [choice, setChoice] = useState<{ readonly identity: object; readonly key: string }>();
  const branchState = useMemo(() => ({
    status: "idle" as "idle" | "loading" | "ready" | "failed",
    value: undefined as ProjectWorkspaceBranches | undefined,
    request: undefined as AbortController | undefined,
  }), [identity, refresh, refreshKey]);
  const currentBranches = useRef(branchState);
  currentBranches.current = branchState;
  const branchChoice = choice?.identity === identity ? choice.key : undefined;
  const folderView = client?.listFolderDirectory !== undefined && (branchChoice === undefined || branchChoice === "folder");
  const selectedBranch = folderView ? undefined : branchChoice === undefined ? branchState.value?.branches[0]
    : branchState.value?.branches.find((branch) => projectWorkspaceBranchKey(branch) === branchChoice);
  const selectedRevision = selectedBranch?.commitSha;
  const branchesAvailable = folderView || client?.listBranches === undefined || (branchState.status === "ready" && selectedRevision !== undefined);
  const searchLabel = selectedBranch === undefined ? "Working tree" : `${selectedBranch.name} · ${selectedBranch.kind} · ${selectedBranch.commitSha.slice(0, 8)}`;
  useEffect(() => {
    if (active) onSearchScopeChange?.({ label: searchLabel, ready: branchesAvailable,
      ...(selectedRevision === undefined ? {} : { workspaceRevision: selectedRevision }) });
  }, [active, branchesAvailable, onSearchScopeChange, searchLabel, selectedRevision]);

  useEffect(() => () => branchState.request?.abort(), [branchState]);

  useEffect(() => {
    if (!active || client?.listBranches === undefined || branchState.status !== "idle") return;
    const abort = new AbortController();
    branchState.request = abort;
    branchState.status = "loading";
    redraw();
    void Promise.resolve().then(() => client.listBranches!({ projectId, signal: abort.signal })).then((value) => {
      if (abort.signal.aborted || currentBranches.current !== branchState) return;
      branchState.value = validateProjectWorkspaceBranches(value);
      branchState.status = "ready";
    }).catch(() => {
      if (!abort.signal.aborted && currentBranches.current === branchState) branchState.status = "failed";
    }).finally(() => { if (!abort.signal.aborted && currentBranches.current === branchState) redraw(); });
  });
  // A changed project, adapter or explicit refresh gets a new cache synchronously.
  // Late responses from the prior identity cannot paint even one stale render.
  const cache = useMemo(() => ({
    directories: new Map<string, DirectoryState>(),
    requests: new Map<string, AbortController>(),
    entryCount: 0,
  }), [client, projectId, refresh, refreshKey, branchState, selectedRevision, folderView]);
  const currentCache = useRef(cache);
  currentCache.current = cache;
  const tree = useRef<HTMLUListElement>(null);
  const [focusedPath, setFocusedPath] = useState<string>();
  const expanded = useMemo(() => new Set(expandedDirectories), [expandedDirectories]);
  // ADR-387: the new-file field, a deletion waiting for confirmation, and what the last file command came to.
  const [creating, setCreating] = useState<{ readonly path: string }>();
  const [deleting, setDeleting] = useState<string>();
  const [fileCommand, setFileCommand] = useState<{ readonly pending: boolean; readonly notice?: string }>({ pending: false });
  // Files change only among the current files; Git snapshots stay as they were.
  const canCreate = onCreateFile !== undefined && folderView;
  const canDelete = onDeleteFile !== undefined && folderView;

  useEffect(() => () => {
    for (const abort of cache.requests.values()) abort.abort();
    cache.requests.clear();
  }, [cache]);

  /** Read one validated directory page under request/cache limits, retaining prior entries on failure and rejecting stale cache responses. */
  const loadDirectory = useCallback(async (relativePath: string, cursor?: string) => {
    if (client === undefined || !branchesAvailable || cache.requests.has(relativePath) ||
        cache.requests.size >= MAX_CONCURRENT_LISTS || cache.entryCount >= MAX_CACHED_ENTRIES) return;
    const previous = cache.directories.get(relativePath)?.value;
    const workspaceRevision = cache.directories.get("")?.value?.workspaceRevision ?? selectedRevision;
    if (relativePath !== "" && workspaceRevision === undefined) return;
    const abort = new AbortController();
    cache.requests.set(relativePath, abort);
    cache.directories.set(relativePath, { status: "loading", ...(previous === undefined ? {} : { value: previous }) });
    redraw();
    try {
      const request = { projectId, relativePath,
        ...(workspaceRevision === undefined ? {} : { workspaceRevision }),
        ...(cursor === undefined ? {} : { cursor }), signal: abort.signal };
      const page = validateProjectWorkspaceDirectory(await (folderView ? client.listFolderDirectory!(request) : client.listDirectory(request)), request);
      if (abort.signal.aborted || currentCache.current !== cache) return;
      const retained = cursor === undefined ? [] : previous?.entries ?? [];
      const paths = new Set(retained.map((entry) => entry.relativePath));
      if (page.entries.some((entry) => paths.has(entry.relativePath)) ||
          (cursor !== undefined && page.nextCursor === cursor) ||
          cache.entryCount - (previous?.entries.length ?? 0) + retained.length + page.entries.length > MAX_CACHED_ENTRIES) {
        throw new Error("PROJECT_WORKSPACE_PAGE_INVALID");
      }
      const value = { ...page, entries: [...retained, ...page.entries] };
      cache.entryCount += value.entries.length - (previous?.entries.length ?? 0);
      cache.directories.set(relativePath, { status: "ready", value });
    } catch (error: unknown) {
      if (!abort.signal.aborted && currentCache.current === cache) {
        cache.directories.set(relativePath, { status: "failed", failure: workspaceReadFailure(error, "folder"),
          ...(previous === undefined ? {} : { value: previous }) });
      }
    } finally {
      cache.requests.delete(relativePath);
      if (!abort.signal.aborted && currentCache.current === cache) redraw();
    }
  }, [cache, client, projectId, branchesAvailable, selectedRevision, folderView]);

  // Restore only paths whose parents have just been listed for this exact project.
  // Collapsed/unvisited directories and file bodies are never prefetched.
  useEffect(() => {
    if (!active || client === undefined || !branchesAvailable) return;
    if (!cache.directories.has("")) { void loadDirectory(""); return; }

    /** Load expanded descendants only after their parent directory is present in the current cache. */
    const visit = (path: string): void => {
      for (const entry of cache.directories.get(path)?.value?.entries ?? []) {
        if (entry.kind !== "directory" || !expanded.has(entry.relativePath)) continue;
        if (!cache.directories.has(entry.relativePath)) void loadDirectory(entry.relativePath);
        else visit(entry.relativePath);
      }
    };
    visit("");
  });

  /** Focus a rendered tree row by its relative path without constructing a CSS selector from the path. */
  const focusRow = (path: string | undefined): void => {
    if (path === undefined) return;
    const target = Array.from(tree.current?.querySelectorAll<HTMLLIElement>("[role=treeitem]") ?? [])
      .find((row) => row.dataset["path"] === path);
    target?.focus();
  };

  /** Change one expansion flag within the limit while keeping descendant state for later reopening. */
  const toggleDirectory = (path: string): void => {
    if (expanded.has(path)) {
      // Keep descendants' expansion state for reopening, but restore a visible tab stop.
      if (focusedPath?.startsWith(`${path}/`)) setFocusedPath(path);

      onExpandedDirectoriesChange(expandedDirectories.filter((entry) => entry !== path));
    } else if (expandedDirectories.length < MAX_EXPANDED_PROJECT_DIRECTORIES) {
      onExpandedDirectoriesChange([...expandedDirectories, path]);
    }
  };

  /** Whether a listed path is a folder. */
  const isDirectory = (path: string): boolean => [...cache.directories.values()]
    .some((directory) => directory.value?.entries.some((entry) => entry.relativePath === path && entry.kind === "directory") === true);

  /** Open the new-file field in a folder: the one asked for, the focused folder, or the focused file's folder. */
  const startNewFile = (directory?: string): void => {
    const base = directory ?? (focusedPath === undefined ? "" : isDirectory(focusedPath) ? focusedPath : focusedPath.split("/").slice(0, -1).join("/"));
    setCreating({ path: base === "" ? "" : `${base}/` });
    setDeleting(undefined);
    setFileCommand({ pending: false });
  };

  /** Create the named file, show its folders, and open it; a refusal stays beside the field. */
  const create = async (value: string): Promise<void> => {
    const revision = cache.directories.get("")?.value?.workspaceRevision;
    if (onCreateFile === undefined || revision === undefined) return;
    let path: string;
    try {
      path = projectRelativePath(value.trim());
      if (path.split("/").some((part) => [".git", ".orchestra"].includes(part.toLowerCase()))) throw new Error("PROJECT_WORKSPACE_PATH_INVALID");
    } catch {
      setFileCommand({ pending: false, notice: fileCommandFailureMessage("PROJECT_WORKSPACE_PATH_INVALID", "create") });
      return;
    }
    setFileCommand({ pending: true });
    try {
      await onCreateFile(path, revision);
      const folders = path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"));
      const shown = [...new Set([...expandedDirectories, ...folders])].slice(0, MAX_EXPANDED_PROJECT_DIRECTORIES);
      if (shown.length !== expandedDirectories.length) onExpandedDirectoriesChange(shown);
      setCreating(undefined);
      setFileCommand({ pending: false });
    } catch (error: unknown) {
      setFileCommand({ pending: false, notice: fileCommandFailureMessage(error instanceof Error ? error.message : "", "create") });
    }
  };

  /** Delete the confirmed file; a refusal says why and leaves it in place. */
  const remove = async (path: string): Promise<void> => {
    const revision = cache.directories.get("")?.value?.workspaceRevision;
    if (onDeleteFile === undefined || revision === undefined) return;
    setFileCommand({ pending: true });
    try {
      await onDeleteFile(path, revision);
      setDeleting(undefined);
      setFileCommand({ pending: false });
    } catch (error: unknown) {
      setFileCommand({ pending: false, notice: fileCommandFailureMessage(error instanceof Error ? error.message : "", "delete") });
    }
  };

  /** Expand a directory or open a file pinned to the revision reported by the root listing. */
  const activate = (entry: ProjectWorkspaceEntry): void => {
    if (entry.kind === "directory") toggleDirectory(entry.relativePath);
    else onOpenFile(entry.relativePath, root!.value!.workspaceRevision);
  };

  /** Apply tree keyboard navigation to the active row, including parent/child traversal and label-prefix search. */
  const keyDown = (event: KeyboardEvent<HTMLLIElement>, entry: ProjectWorkspaceEntry): void => {
    if (event.target !== event.currentTarget) return;
    const rows = Array.from(tree.current?.querySelectorAll<HTMLLIElement>("[role=treeitem]") ?? []);
    const index = rows.indexOf(event.currentTarget);
    let target: HTMLLIElement | undefined;
    switch (event.key) {
      case "ArrowDown": target = rows[Math.min(index + 1, rows.length - 1)]; break;
      case "ArrowUp": target = rows[Math.max(index - 1, 0)]; break;
      case "Home": target = rows[0]; break;
      case "End": target = rows.at(-1); break;
      case "Enter": case " ": activate(entry); break;
      case "Delete":
        if (entry.kind !== "file" || !canDelete) return;
        setCreating(undefined);
        setFileCommand({ pending: false });
        setDeleting(entry.relativePath);
        break;
      case "ArrowRight":
        if (entry.kind !== "directory") return;
        if (!expanded.has(entry.relativePath)) toggleDirectory(entry.relativePath);
        else if (rows[index + 1]?.dataset["path"]?.startsWith(`${entry.relativePath}/`)) target = rows[index + 1];
        break;
      case "ArrowLeft":
        if (entry.kind === "directory" && expanded.has(entry.relativePath)) toggleDirectory(entry.relativePath);
        else focusRow(entry.relativePath.split("/").slice(0, -1).join("/"));
        break;
      default:
        if (event.key.length !== 1 || event.ctrlKey || event.altKey || event.metaKey || event.key === " ") return;
        target = [...rows.slice(index + 1), ...rows.slice(0, index + 1)]
          .find((row) => row.getAttribute("aria-label")?.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()));
    }
    event.preventDefault();
    target?.focus();
  };

  const root = cache.directories.get("");
  const refreshInFlight = active && client !== undefined &&
    (branchState.status === "loading" || (root === undefined && branchesAvailable) || root?.status === "loading");
  const visiblePaths: string[] = [];

  /** Flatten currently visible cached paths to select a valid single keyboard tab stop. */
  const collectPaths = (path: string): void => {
    for (const entry of cache.directories.get(path)?.value?.entries ?? []) {
      visiblePaths.push(entry.relativePath);
      if (entry.kind === "directory" && expanded.has(entry.relativePath)) collectPaths(entry.relativePath);
    }
  };
  collectPaths("");
  const tabStop = focusedPath !== undefined && visiblePaths.includes(focusedPath) ? focusedPath : visiblePaths[0];

  /** Render cached children with revision-scoped failures, expansion state, pagination and explicit retry controls. */
  const directoryContents = (path: string, level: number): React.ReactNode => {
    const directory = cache.directories.get(path);
    return <>
      {(directory?.value?.entries ?? []).map((entry) => {
        const failure = entry.kind === "directory" ? cache.directories.get(entry.relativePath)?.failure
          : root?.value === undefined ? undefined : fileFailures?.get(projectWorkspaceFileTab(entry.relativePath, root.value.workspaceRevision).id);
        return (
        <li key={entry.relativePath} role="treeitem" data-path={entry.relativePath}
            aria-label={entry.name} title={failure === undefined ? entry.relativePath : `${entry.relativePath}\n${failure.detail}`} aria-level={level}
            aria-description={failure?.message}
            aria-expanded={entry.kind === "directory" ? expanded.has(entry.relativePath) : undefined}
            aria-selected={entry.kind === "file" && selectedPath === entry.relativePath &&
              (activeFileRevision === undefined || activeFileRevision === root?.value?.workspaceRevision ||
                // ADR-387: a current-file tab names the file, whichever folder snapshot opened it.
                (activeFileRevision.startsWith("folder:") && root?.value?.workspaceRevision.startsWith("folder:") === true))}
            tabIndex={tabStop === entry.relativePath ? 0 : -1}
            onFocus={(event) => { if (event.target === event.currentTarget) setFocusedPath(entry.relativePath); }}
            onKeyDown={(event) => keyDown(event, entry)}
            onClick={(event) => {
              if ((event.target as HTMLElement).closest('[role="treeitem"]') !== event.currentTarget ||
                  (event.target as HTMLElement).closest("button") !== null) return;
              event.stopPropagation();
              event.currentTarget.focus();
              activate(entry);
            }}>
          <div className="project-code-browser__entry" style={{ "--tree-depth": level - 1 } as CSSProperties}>
            <span className={`project-code-browser__chevron${expanded.has(entry.relativePath) ? " is-expanded" : ""}`} aria-hidden="true">
              {entry.kind === "directory" ? "›" : ""}
            </span>
            <FactoryIcon name={entry.kind === "directory" ? "folder" : "file"} size={15} />
            <span className="project-code-browser__name">{entry.name}</span>
            {failure !== undefined && <WorkspaceReadFailureIndicator failure={failure} />}
            {entry.kind === "directory" && canCreate && <button type="button" tabIndex={-1} className="project-code-browser__row-action"
              aria-label={`New file in ${entry.name}`} title="New file in this folder"
              onClick={(event) => { event.stopPropagation(); startNewFile(entry.relativePath); }}><FactoryIcon name="plus" size={13} /></button>}
            {entry.kind === "file" && canDelete && <button type="button" tabIndex={-1} className="project-code-browser__row-action"
              aria-label={`Delete ${entry.name}`} title="Delete (Del)"
              onClick={(event) => { event.stopPropagation(); setCreating(undefined); setFileCommand({ pending: false }); setDeleting(entry.relativePath); }}>
              <FactoryIcon name="trash" size={13} /></button>}
          </div>
          {entry.kind === "directory" && expanded.has(entry.relativePath) && (
            <ul role="group" aria-label={entry.name}>{directoryContents(entry.relativePath, level + 1)}</ul>
          )}
        </li>
      ); })}
      {directory === undefined && cache.entryCount >= MAX_CACHED_ENTRIES ? (
        <li role="none" className="project-code-browser__folder-state">File browser limit reached.</li>
      ) : directory === undefined || directory.status === "loading" ? (
        <li role="none" className="project-code-browser__folder-state"><span role="status">Loading…</span></li>
      ) : directory.status === "failed" ? (
        <li role="none" className="project-code-browser__folder-state">
          {/* One line and its action; the reason stays in the marker's tooltip. */}
          {directory.failure !== undefined && <WorkspaceReadFailureIndicator failure={directory.failure} />}
          <span role="alert">Couldn’t load {path === "" ? "files" : "this folder"}.</span>
          <button type="button" onClick={() => directory.failure?.stale
            ? setRefresh((value) => value + 1)
            : void loadDirectory(path, directory.value?.nextCursor)}>{directory.failure?.stale ? "Refresh files" : "Retry"}</button>
        </li>
      ) : directory.value?.entries.length === 0 ? (
        <li role="none" className="project-code-browser__folder-state">{path === "" ? "No files in this workspace yet." : "Empty folder"}</li>
      ) : directory.value?.nextCursor !== undefined ? (
        <li role="none" className="project-code-browser__folder-state">
          <button type="button" disabled={cache.entryCount >= MAX_CACHED_ENTRIES}
            onClick={() => void loadDirectory(path, directory.value?.nextCursor)}>Load more</button>
        </li>
      ) : null}
    </>;
  };

  return <section className="project-code-browser" aria-label="Project files">
    <header className="project-code-browser__header">
      {/* The rail already names the project; this row labels the files and holds their actions. */}
      <strong title={`${projectName} files`}>Files</strong>
      {canCreate && <button type="button" aria-label="New file" title="New file" disabled={cache.directories.get("")?.value === undefined}
        onClick={() => startNewFile()}><FactoryIcon name="plus" size={14} /></button>}
      <button type="button" aria-label="Collapse all folders" title="Collapse all folders"
        disabled={expandedDirectories.length === 0} onClick={() => onExpandedDirectoriesChange([])}>
        <FactoryIcon name="minus" size={14} />
      </button>
      <button type="button" aria-label="Refresh project files" title="Refresh project files"
        aria-busy={refreshInFlight} disabled={client === undefined || refreshInFlight}
        onClick={() => setRefresh((value) => value + 1)}>
        <span className={`project-code-browser__refresh-icon${refreshInFlight ? " is-active" : ""}`} aria-hidden="true">
          <FactoryIcon name="refresh" size={14} />
        </span>
      </button>
    </header>
    {creating !== undefined && <form className="project-code-browser__new-file" onSubmit={(event) => {
      event.preventDefault();
      void create(new FormData(event.currentTarget).get("path")?.toString() ?? "");
    }}>
      <input name="path" aria-label="New file name" placeholder="folder/file.ts" defaultValue={creating.path} autoFocus
        autoComplete="off" spellCheck={false} maxLength={1024} disabled={fileCommand.pending}
        onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setCreating(undefined); setFileCommand({ pending: false }); } }} />
      <button type="submit" disabled={fileCommand.pending}>Create</button>
      <button type="button" disabled={fileCommand.pending} onClick={() => { setCreating(undefined); setFileCommand({ pending: false }); }}>Cancel</button>
    </form>}
    {deleting !== undefined && <div className="project-code-browser__confirm" role="alertdialog" aria-label={`Delete ${deleting}`}>
      <p>Delete {deleting} from the project folder?{root?.value !== undefined && fileEdited?.(deleting, root.value.workspaceRevision) === true
        ? " Its unsaved edits are lost too." : ""}</p>
      <button type="button" disabled={fileCommand.pending} onClick={() => void remove(deleting)}>Delete</button>
      <button type="button" disabled={fileCommand.pending} onClick={() => { setDeleting(undefined); setFileCommand({ pending: false }); }}>Cancel</button>
    </div>}
    {fileCommand.notice !== undefined && <p className="project-code-browser__notice" role="alert">{fileCommand.notice}</p>}
    {refreshInFlight && <div className="project-code-browser__refresh-status" role="status" aria-live="polite">
      {refresh === 0 ? "Loading repository files…" : "Refreshing repository files…"}
    </div>}
    {client?.listBranches !== undefined && <div className="project-code-browser__branches">
      <select aria-label="Code branch revision" title={folderView
        ? "Files in the existing Git repository, including uncommitted changes. Refresh to load changes."
        : `Submitted snapshots, not live checkouts.${selectedRevision === undefined ? "" : ` Commit ${selectedRevision.slice(0, 8)}.`}`} value={folderView ? "folder" : selectedBranch === undefined ? "" : projectWorkspaceBranchKey(selectedBranch)}
        disabled={!folderView && (branchState.status !== "ready" || branchState.value?.branches.length === 0)}
        onChange={(event) => {
          if ((event.target.value === "folder" && client.listFolderDirectory !== undefined) || branchState.value?.branches.some((branch) => projectWorkspaceBranchKey(branch) === event.target.value)) {
            setChoice({ identity, key: event.target.value });
            setFocusedPath(undefined);
          }
        }}>
        {client.listFolderDirectory !== undefined && <option value="folder">Current files</option>}
        {!folderView && selectedBranch === undefined && <option value="" disabled>{branchState.status === "failed" ? "Branches unavailable"
          : branchState.status !== "ready" ? "Loading branches…" : branchChoice === undefined ? "No admitted branches" : "Select an available revision"}</option>}
        {branchState.value?.branches.map((branch) => <option key={projectWorkspaceBranchKey(branch)} value={projectWorkspaceBranchKey(branch)}>
          {branch.name} · {branch.kind} · {branch.commitSha.slice(0, 8)}
        </option>)}
      </select>
      {branchState.status === "failed" && <p role="alert">Couldn’t load branches.{" "}
        <button type="button" onClick={() => setRefresh((value) => value + 1)}>Retry</button></p>}
      {!folderView && branchState.status === "ready" && selectedBranch === undefined && <p role="status">{branchChoice === undefined
        ? "No revision to browse yet." : "That revision is no longer listed. Pick another; open files stay as they are."}</p>}
    </div>}
    {client === undefined ? (
      <div className="project-code-browser__unavailable" role="status">
        <FactoryIcon name="folder" size={24} />
        <strong>Workspace files unavailable</strong>
        <p>The project workspace isn’t connected yet.</p>
      </div>
    ) : branchesAvailable ? (
      <ul ref={tree} role="tree" aria-label={`${projectName} files`} className="project-code-browser__tree">
        {directoryContents("", 1)}
      </ul>
    ) : null}
    {cache.entryCount >= MAX_CACHED_ENTRIES && <p className="project-code-browser__notice">File browser limit reached. Refresh to browse a different folder.</p>}
    {expandedDirectories.length >= MAX_EXPANDED_PROJECT_DIRECTORIES && <p className="project-code-browser__notice">Collapse a folder to expand another.</p>}
  </section>;
}
