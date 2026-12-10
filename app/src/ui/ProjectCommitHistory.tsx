/** Browse service-provided commit history and parent-checked diffs for a project or file; pagination retains the revision returned by the first page. */
import { useEffect, useState } from "react";
import { validateCommitHistory, validateCommitHistoryDiff, type GitCommitHistory, type GitCommitHistoryEntry, type ProjectGitChangesPort } from "../core/project-git-changes.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { GitDiffContent } from "./GitDiffContent.js";
import "./git-diff-view.css";

/** UI-159/160: repository ancestry through authenticated, revision-pinned pages. */
export function ProjectCommitHistory(props: { readonly projectId: string; readonly client?: ProjectGitChangesPort;
  readonly selectedPath?: string; readonly revision?: string;
  readonly selectedCommitSha?: string;
  readonly onOpenFile?: (path: string, workspaceRevision: string) => void;
  readonly onSelectDiff?: (selection: { readonly revision: string; readonly entry: GitCommitHistoryEntry; readonly path?: string }) => void }) {
  return <HistoryPanel key={JSON.stringify([props.projectId, props.selectedPath, props.revision])} {...props} />;
}

/** Load validated history pages in service order; project, path or revision changes remount the panel. */
function HistoryPanel({ projectId, client, selectedPath, revision, selectedCommitSha, onOpenFile, onSelectDiff }: Parameters<typeof ProjectCommitHistory>[0]) {
  const [page, setPage] = useState<{ readonly revision?: string; readonly offset: number; readonly retry: number }>({ ...(revision === undefined ? {} : { revision }), offset: 0, retry: 0 });
  const [history, setHistory] = useState<GitCommitHistory>();
  const [entries, setEntries] = useState<readonly GitCommitHistoryEntry[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  useEffect(() => {
    const abort = new AbortController();
    setStatus("loading");
    const options = { ...(page.revision === undefined ? {} : { revision: page.revision }), offset: page.offset,
      ...(selectedPath === undefined ? {} : { path: selectedPath }) };
    if (client?.readHistory === undefined) { setStatus("failed"); return () => abort.abort(); }
    void client.readHistory(projectId, abort.signal, options).then(value => {
      if (abort.signal.aborted) return;
      const result = validateCommitHistory(value, options);
      setHistory(result);
      setEntries(previous => page.offset === 0 ? result.entries : [...previous, ...result.entries]);
      setStatus("ready");
    }).catch(() => { if (!abort.signal.aborted) setStatus("failed"); });
    return () => abort.abort();
  }, [projectId, client, selectedPath, page]);
  const title = selectedPath === undefined ? "Project commits" : "File commits";
  return <aside className="project-commit-history" aria-label={title}>
    <header>
      <div><FactoryIcon name="code" size={16} /><h2>{title}</h2></div><span>Read-only</span>
      {selectedPath !== undefined && <code title={selectedPath}>{selectedPath}</code>}
    </header>
    <div className="project-commit-history__list">
      {entries.map(entry => <article key={entry.commitSha}>
        <button type="button" onClick={() => selectedPath !== undefined && onOpenFile !== undefined
          ? onOpenFile(selectedPath, entry.commitSha) : history !== undefined && onSelectDiff?.({ revision: history.revision, entry,
            ...(selectedPath === undefined ? {} : { path: selectedPath }) })}
          aria-pressed={selectedPath !== undefined && onOpenFile !== undefined ? undefined : selectedCommitSha === entry.commitSha}
          title={selectedPath !== undefined && onOpenFile !== undefined
            ? `Open ${selectedPath} at ${entry.commitSha}` : `Show diff for ${entry.commitSha}`}>
          <code>{entry.commitSha.slice(0, 8)}</code><span>{entry.subject || "Untitled commit"}</span>
        </button>
        <small>{entry.author} · <time dateTime={entry.committedAt}>{new Date(entry.committedAt).toLocaleString()}</time></small>
      </article>)}
      {status === "loading" && <p role="status">Loading commits…</p>}
      {status === "failed" && <p role="alert">Commit history could not be loaded.
        {client?.readHistory !== undefined && <button type="button" onClick={() => setPage(previous => ({ ...previous, retry: previous.retry + 1 }))}>Retry history</button>}
      </p>}
      {status === "ready" && entries.length === 0 && <p role="status">{selectedPath === undefined ? "No commits are available." : "No commits changed this file."}</p>}
      {status === "ready" && history?.nextOffset !== undefined && <button type="button" onClick={() => setPage({ revision: history.revision, offset: history.nextOffset!, retry: 0 })}>Load older commits</button>}
    </div>
  </aside>;
}

/** Load the selected commit patch and require its parent to match the history entry before rendering untrusted text. */
export function CommitDiff({ projectId, revision, entry, client, path }: {
  readonly projectId: string; readonly revision: string; readonly entry: GitCommitHistoryEntry;
  readonly client: ProjectGitChangesPort | undefined; readonly path?: string;
}) {
  const [lines, setLines] = useState<readonly string[]>();
  const [omitted, setOmitted] = useState(0);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setLines(undefined); setOmitted(0); setFailed(false);
    if (client?.readHistoryDiff === undefined) { setFailed(true); return () => abort.abort(); }
    void client.readHistoryDiff(projectId, revision, entry.commitSha, abort.signal, path).then(value => {
      if (abort.signal.aborted) return;
      const diff = validateCommitHistoryDiff(value, { revision, commitSha: entry.commitSha, ...(path === undefined ? {} : { path }) });
      if (diff.parentCommit !== entry.parentCommit) throw new Error("PROJECT_GIT_REVIEW_RESPONSE_INVALID");
      setOmitted(diff.omittedFiles ?? 0);
      setLines(diff.patch.match(/[^\n]*\n|[^\n]+$/gu) ?? []);
    }).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [projectId, revision, entry, path, client, retry]);
  return <section className="git-diff-view" aria-label={path === undefined ? "Commit diff" : `Diff for ${path}`}>
    {failed ? <div className="git-diff-view__state"><p role="alert">This diff is unavailable or exceeds the review limit.</p>
      <button type="button" onClick={() => setRetry(value => value + 1)}>Retry diff</button></div>
      : lines === undefined ? <p role="status">Loading diff…</p>
        : <>
          {omitted > 0 ? <p className="git-diff-view__note" role="note">{omitted === 1 ? "1 file is" : `${omitted} files are`} left out: private, or the changes look like they contain a credential.</p> : null}
          {lines.length === 0 ? omitted > 0 ? null : <p role="status">No textual changes in this selection.</p>
            : <GitDiffContent lines={lines} provenance="Untrusted repository content"
              {...(path === undefined ? {} : { path })} />}
        </>}
  </section>;
}
