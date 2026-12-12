/** Compose Code search, file tabs and optional Git history in the central workspace, keeping contextual chat tabs separate. */
import {
  validateProjectWorkspaceSearchResponse,
  type ProjectWorkspaceFilesPort,
  type ProjectCodeSearchScope,
  type ProjectWorkspaceSearchResponse,
} from "../core/project-workspace-files.js";
import { useEffect, useRef, useState } from "react";
import type { GitCommitHistoryEntry, ProjectGitChangesPort } from "../core/project-git-changes.js";
import { PROJECT_CODE_SEARCH_TAB, type WorkspaceTab } from "../core/workspace-tabs.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import ProjectCodeSearch, { type ProjectCodeSearchRequest } from "./ProjectCodeSearch.js";
import { ProjectCodeQuickOpen } from "./ProjectCodeQuickOpen.js";
import { WorkspaceTabPane } from "./WorkspaceTabPane.js";
import { ProjectCommitHistory } from "./ProjectCommitHistory.js";
import { saveFailureMessage } from "./code-editor-messages.js";
import type { CodeDefinitionOutcome, CodeDefinitionRequest } from "./code-editor-sessions.js";
import type { useWorkspaceSidebar } from "./use-workspace-sidebar.js";
import "./project-code-workspace.css";

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** Closing a tab with unsaved edits: asking, saving, or a save that did not go through. */
type Closing = { readonly tabId: string; readonly saving?: boolean; readonly problem?: { readonly code: string } | "changed" };

/**
 * UI-159/160/176: current files open in editors and Git snapshots read-only, with optional Git history; only
 * commit-backed file revisions pin the history lookup. An edited tab never closes without the human's choice.
 */
export default function ProjectCodeWorkspace({ projectId, projectName, visible, files, workspaceFiles, searchScope, gitChangesClient, historyOpen = false }: {
  readonly projectId: string;
  readonly projectName: string;
  readonly visible: boolean;
  readonly files: ReturnType<typeof useWorkspaceSidebar>["files"];
  readonly workspaceFiles?: ProjectWorkspaceFilesPort;
  readonly searchScope?: ProjectCodeSearchScope;
  readonly gitChangesClient?: ProjectGitChangesPort;
  readonly historyOpen?: boolean;
}) {
  const [historyDiff, setHistoryDiff] = useState<{
    readonly projectId: string;
    readonly originTabId: string | undefined;
    readonly tab: Extract<WorkspaceTab, { readonly kind: "historyDiff" }>;
    readonly active: boolean;
  }>();
  const [searchRequest, setSearchRequest] = useState<ProjectCodeSearchRequest>();
  const [closing, setClosing] = useState<Closing>();
  const [quickOpen, setQuickOpen] = useState(false);
  const requests = useRef(0);
  const active = files.tabs.find(({ id }) => id === files.activeTabId);
  const selectedPath = active?.kind === "file" ? active.relativePath : undefined;
  const revision = active?.kind === "file" && COMMIT.test(active.workspaceRevision ?? "") ? active.workspaceRevision : undefined;
  const currentDiff = historyDiff?.projectId === projectId ? historyDiff : undefined;
  const diffActive = currentDiff?.active === true && currentDiff.originTabId === files.activeTabId;
  /** Show the search tab, optionally with a search the editor asked for. */
  const showSearch = (request?: Omit<ProjectCodeSearchRequest, "nonce">): void => {
    if (request !== undefined) setSearchRequest({ ...request, nonce: ++requests.current });
    setHistoryDiff(previous => previous === undefined ? previous : { ...previous, active: false });
    files.activate(PROJECT_CODE_SEARCH_TAB.id);
  };
  useEffect(() => {
    if (!visible) return;
    /** Ctrl+Shift+F searches and Ctrl+P opens quick open, only while this surface is visible. */
    const keyDown = (event: globalThis.KeyboardEvent): void => {
      const key = event.key.toLocaleLowerCase();
      if (key === "p" && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        setQuickOpen(true);
        return;
      }
      if (key !== "f" || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return;
      event.preventDefault();
      setHistoryDiff(previous => previous === undefined ? previous : { ...previous, active: false });
      files.activate(PROJECT_CODE_SEARCH_TAB.id);
      window.setTimeout(() => document.querySelector<HTMLInputElement>('[aria-label="Search project code"]')?.focus(), 0);
    };
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, [files.activate, visible]);
  useEffect(() => { if (!visible) setQuickOpen(false); }, [visible]);
  const tabs = [PROJECT_CODE_SEARCH_TAB, ...files.tabs, ...(currentDiff === undefined ? [] : [currentDiff.tab])];
  const activeTabId = diffActive ? currentDiff.tab.id : files.activeTabId ?? PROJECT_CODE_SEARCH_TAB.id;
  /** A commit selection opens one reusable center tab; the right panel remains history navigation. */
  const openHistoryDiff = ({ revision: selectedRevision, entry, path }: {
    readonly revision: string; readonly entry: GitCommitHistoryEntry; readonly path?: string;
  }) => setHistoryDiff({ projectId, originTabId: files.activeTabId, active: true,
    tab: { id: "project-code:commit-diff", kind: "historyDiff", title: `Changes ${entry.commitSha.slice(0, 8)}`,
      revision: selectedRevision, entry, ...(path === undefined ? {} : { path }) } });

  /**
   * ADR-387: F12 asks where the name under the cursor is declared, at the file's own revision. One answer opens there;
   * the name's own declaration lists its references instead; several answers list in the search tab.
   */
  const goToDefinition = async (request: CodeDefinitionRequest): Promise<CodeDefinitionOutcome> => {
    if (workspaceFiles?.searchFolder === undefined) return "failed";
    const commit = COMMIT.test(request.workspaceRevision) ? request.workspaceRevision : undefined;
    const site = { relativePath: request.relativePath, line: request.line, column: request.column };
    const search = { projectId, kind: "definitions" as const, query: request.identifier, site, signal: new AbortController().signal,
      ...(commit === undefined ? {} : { workspaceRevision: commit }) };
    let response: ProjectWorkspaceSearchResponse;
    try { response = validateProjectWorkspaceSearchResponse(await workspaceFiles.searchFolder(search), search); }
    catch { return "failed"; }
    const found = response.results.flatMap((result) => result.kind === "definition" ? [result] : []);
    const only = found.length === 1 ? found[0] : undefined;
    if (found.length === 0) return "none";
    if (only !== undefined && !(only.relativePath === site.relativePath && only.line === site.line && only.column === site.column)) {
      files.openProjectFile(only.relativePath, response.workspaceRevision, { line: only.line, column: only.column });
      return "opened";
    }
    showSearch(only !== undefined ? { kind: "references", query: request.identifier, ...(commit === undefined ? {} : { workspaceRevision: commit }) }
      : { kind: "definitions", query: request.identifier, site, ...(commit === undefined ? {} : { workspaceRevision: commit }) });
    return "listed";
  };
  /** Shift+F12 lists references of the name, at the active file's revision. */
  const findReferences = (identifier: string): void => {
    showSearch({ kind: "references", query: identifier, ...(revision === undefined ? {} : { workspaceRevision: revision }) });
  };

  /** Close a tab, first asking about unsaved edits. */
  const close = (tabId: string): void => {
    if (tabId === currentDiff?.tab.id) { setHistoryDiff(undefined); return; }
    if (files.editorSessions.isDirty(tabId)) { setClosing({ tabId }); return; }
    files.close(tabId);
  };
  const closingTab = closing === undefined ? undefined : files.tabs.find(({ id }) => id === closing.tabId);
  /** Save, then close; a refused save keeps the tab open and says why. */
  const saveAndClose = async (tabId: string): Promise<void> => {
    const save = files.editorSessions.get(tabId)?.save;
    setClosing({ tabId, saving: true });
    const outcome = save === undefined ? { status: "failed" as const, code: "PROJECT_WORKSPACE_READ_ONLY" } : await save();
    if (outcome.status === "saved") { setClosing(undefined); files.close(tabId); return; }
    setClosing({ tabId, problem: outcome.status === "changed" ? "changed" : { code: outcome.code } });
  };

  return <section className="project-code-workspace" aria-label="Project code" hidden={!visible}>
    <h1 className="sr-only">Project code</h1>
    <WorkspaceTabPane presentation="code" projectId={projectId} projectName={projectName}
      tabs={tabs} activeTabId={activeTabId} gitChanges={gitChangesClient}
      editorSessions={files.editorSessions} onCodeDefinition={goToDefinition} onCodeReferences={findReferences}
      searchContent={<ProjectCodeSearch projectId={projectId}
        {...(searchScope === undefined ? {} : { scope: searchScope })}
        {...(searchRequest === undefined ? {} : { request: searchRequest })}
        active={visible && activeTabId === PROJECT_CODE_SEARCH_TAB.id} client={workspaceFiles}
        onOpenResult={files.openProjectFile}>
        <section className="project-code-workspace__empty">
          <FactoryIcon name="code" size={36} />
          <h2>Project code</h2>
          <p>Select a file from the tree or search the project folder.</p>
          <span>Ctrl+P opens a file · Ctrl+S saves · F12 goes to a definition · Esc then Tab leaves the editor</span>
        </section>
      </ProjectCodeSearch>}
      {...(workspaceFiles === undefined ? {} : { workspaceFiles })}
      onWorkspaceFileFailure={files.onFileFailure} onWorkspaceFileRevisionChange={files.onFileRevisionChange}
      onActivate={(tabId) => {
        if (tabId === currentDiff?.tab.id) setHistoryDiff({ ...currentDiff, originTabId: files.activeTabId, active: true });
        else { setHistoryDiff(previous => previous === undefined ? previous : { ...previous, active: false }); files.activate(tabId); }
      }}
      onClose={close} onOpenEvidence={() => undefined} />
    {historyOpen && visible && <ProjectCommitHistory projectId={projectId} client={gitChangesClient}
      selectedCommitSha={diffActive && currentDiff.tab.path === selectedPath ? currentDiff.tab.entry.commitSha : undefined}
      onSelectDiff={openHistoryDiff}
      {...(selectedPath === undefined ? {} : { selectedPath, onOpenFile: files.openProjectFile })}
      {...(revision === undefined ? {} : { revision })} />}
    {closing !== undefined && closingTab !== undefined && <div className="project-code-workspace__confirm" role="alertdialog"
      aria-label={`Unsaved changes in ${closingTab.title}`}>
      <p>{closing.problem === "changed" ? <><strong>{closingTab.title}</strong> changed on disk after you opened it. Show it to compare versions before saving.</>
        : closing.problem !== undefined ? <>Couldn’t save <strong>{closingTab.title}</strong>. {saveFailureMessage(closing.problem.code)}</>
          : <>Save your changes to <strong>{closingTab.title}</strong> before closing?</>}</p>
      {closing.problem === "changed"
        ? <button type="button" onClick={() => { setClosing(undefined); files.activate(closing.tabId); }}>Show file</button>
        : <button type="button" disabled={closing.saving === true} onClick={() => void saveAndClose(closing.tabId)}>{closing.saving === true ? "Saving…" : "Save"}</button>}
      <button type="button" disabled={closing.saving === true} onClick={() => { setClosing(undefined); files.close(closing.tabId); }}>Don’t save</button>
      <button type="button" disabled={closing.saving === true} onClick={() => setClosing(undefined)}>Cancel</button>
    </div>}
    {quickOpen && visible && <ProjectCodeQuickOpen projectId={projectId}
      {...(workspaceFiles === undefined ? {} : { client: workspaceFiles })}
      {...(searchScope?.workspaceRevision === undefined ? {} : { workspaceRevision: searchScope.workspaceRevision })}
      openFiles={files.tabs.flatMap((tab) => tab.kind === "file" && tab.source === "projectWorkspace"
        ? [{ relativePath: tab.relativePath, workspaceRevision: tab.workspaceRevision }] : [])}
      {...(active?.kind === "file" && active.source === "projectWorkspace"
        ? { activeFile: { relativePath: active.relativePath, workspaceRevision: active.workspaceRevision } } : {})}
      onOpen={files.openProjectFile} onClose={() => setQuickOpen(false)} />}
  </section>;
}
