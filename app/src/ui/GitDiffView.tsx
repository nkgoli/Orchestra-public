/** Load a bounded diff for an exact candidate and commit pair; stale or mismatched responses cannot appear under a different review header. */
import { useContext, useEffect, useMemo, useState } from "react";
import type { GitDiff, ProjectGitChangesPort } from "../core/project-git-changes.js";
import { gitChangePath } from "../core/project-git-changes.js";
import { CodeReviewContext } from "./code-review-context.js";
import { ReviewNotes, useReviewDraft } from "./CodeFeedback.js";
import { GitDiffContent } from "./GitDiffContent.js";
import "./git-diff-view.css";

const MAX_DIFF_BYTES = 1_048_576;
const MAX_DIFF_LINES = 20_000;

/** An immutable review coordinate, optional file selection and the admitted Git read port. */
export interface GitDiffViewProps {
  readonly projectId: string;
  readonly candidateId: string;
  readonly baseCommit: string;
  readonly commitSha: string;
  readonly path?: string;
  readonly client?: ProjectGitChangesPort;
}

type DiffRead = { readonly request: GitDiffViewProps } & (
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly lines: readonly string[] }
  | { readonly status: "failed"; readonly message: string }
);

/** UI-123/159/160: inert, exact-candidate review through the authenticated Git port. */
export function GitDiffView({ projectId, candidateId, baseCommit, commitSha, path, client }: GitDiffViewProps) {
  const request = useMemo(() => ({ projectId, candidateId, baseCommit, commitSha, path, client }),
    [projectId, candidateId, baseCommit, commitSha, path, client]);
  const [read, setRead] = useState<DiffRead>({ request, status: "loading" });
  const [retry, setRetry] = useState(0);
  // A new coordinate/client hides old content during render, before effect cleanup.
  const current = read.request === request ? read : { status: "loading" as const };

  const scope = useContext(CodeReviewContext);
  const changes = scope?.projectId === projectId ? scope.changes : undefined;
  const change = changes?.find(item => item.candidateId === candidateId && item.baseCommit === baseCommit && item.commitSha === commitSha);
  const latest = change && changes?.filter(item => item.workItemId === change.workItemId && !item.revertedBy)
    .reduce((a, b) => a.sealedAt > b.sealedAt ? a : b, change);
  const stale = change?.revertedBy ? "This change was reverted. Review the active version before sending."
    : (change?.laterMerges ?? 0) > 0 || (change && latest && latest.candidateId !== candidateId) ? "A newer submission is available. Review its lines before sending." : undefined;
  const reviewKey = JSON.stringify([projectId, change?.workItemId, candidateId, baseCommit, commitSha]);
  const draft = useReviewDraft(change ? scope : undefined, reviewKey);
  const reviewTitle = change && "Task " + change.workItemId + " · " + commitSha.slice(0, 8);
  const actions = change && scope && draft && reviewTitle && <>
    {stale ? <span role="status">{stale} {latest && latest !== change &&
      <button type="button" onClick={() => scope.open(latest)}>Open latest</button>}</span>
      : <span>Choose a line number to add a note</span>}
    <ReviewNotes key={reviewKey} draft={draft} title={reviewTitle} stale={stale}
      reference={["Task " + change.workItemId, "Candidate " + candidateId, "Base " + baseCommit, "Commit " + commitSha].join("\n")} />
  </>;

  const reviewContext = <>
    <span className="git-diff-view__readonly">Read-only</span>
    <span className="git-diff-view__provenance">Untrusted repository content</span>
    <span className="git-diff-view__revisions" aria-label="Compared commits">
      Base <code title={baseCommit}>{baseCommit.slice(0, 8)}</code>
      <span aria-label="to">→</span>
      Commit <code title={commitSha}>{commitSha.slice(0, 8)}</code>
    </span>
    {actions}
    {scope && change && <ChangedFiles key={JSON.stringify([reviewKey, path])} request={request} open={file => scope.open(change, file)} />}
    {path !== undefined && <span className="git-diff-view__path" title={path}>{path}</span>}
  </>;

  useEffect(() => {
    const abort = new AbortController();
    let active = true;
    setRead({ request, status: "loading" });
    if (request.client === undefined) {
      setRead({ request, status: "failed", message: "Git review is unavailable in this session." });
    } else {
      const port = request.client;

      void (async () => {
        const diff = await port.readDiff(request.projectId, request.candidateId, abort.signal, request.path);
        if (!active || abort.signal.aborted) return;
        const lines = validatedDiffLines(diff, request);
        setRead({ request, status: "ready", lines });
      })().catch((error: unknown) => {
        if (active && !abort.signal.aborted) {
          setRead({ request, status: "failed", message: diffFailureMessage(error) });
        }
      });
    }

    return () => { active = false; abort.abort(); };
  }, [request, retry]);

  return (
    <section className="git-diff-view" aria-label={path === undefined ? "Git changes review" : `Diff for ${path}`}>
      {current.status === "loading" ? (
        <>
          <div className="git-diff-view__context" aria-label="Review context">{reviewContext}</div>
          <div className="git-diff-view__state" role="status">Loading diff…</div>
        </>
      ) : current.status === "failed" ? (
        <>
          <div className="git-diff-view__context" aria-label="Review context">{reviewContext}</div>
          <div className="git-diff-view__state">
            <p role="alert">{current.message}</p>
            {client !== undefined && <button type="button" onClick={() => setRetry((value) => value + 1)}>Retry diff</button>}
          </div>
        </>
      ) : current.lines.length === 0 ? (
        <>
          <div className="git-diff-view__context" aria-label="Review context">{reviewContext}</div>
          <div className="git-diff-view__state" role="status">No textual changes in this selection.</div>
        </>
      ) : (
        <GitDiffContent lines={current.lines} requestedPath={path} draft={stale ? undefined : draft} reviewContext={<span className="git-diff-view__review-context">{reviewContext}</span>} />
      )}
    </section>
  );
}

/** Require candidate, commits and path to match the request, then split within byte and line limits while preserving original newline bytes. */
function validatedDiffLines(diff: GitDiff, request: GitDiffViewProps): readonly string[] {
  // Injected test/adaptor ports must obey the same immutable-coordinate and size
  // fences as the HTTP client. Never display a different candidate under this header.
  if (diff === null || typeof diff !== "object" || Array.isArray(diff)
    || diff.candidateId !== request.candidateId || diff.baseCommit !== request.baseCommit
    || diff.commitSha !== request.commitSha || diff.path !== request.path || typeof diff.patch !== "string") {
    throw new Error("PROJECT_GIT_REVIEW_RESPONSE_INVALID");
  }
  if (diff.patch.length > MAX_DIFF_BYTES || new TextEncoder().encode(diff.patch).byteLength > MAX_DIFF_BYTES) {
    throw new Error("PROJECT_GIT_REVIEW_TOO_LARGE");
  }
  // Keep each original newline (including CRLF) inside its text node. No line
  // numbers, rebuilt separators, trimming, or syntax HTML may change copied bytes.
  const lines: string[] = [];
  let start = 0;
  for (let end = diff.patch.indexOf("\n"); end !== -1; end = diff.patch.indexOf("\n", start)) {
    if (lines.length === MAX_DIFF_LINES) throw new Error("PROJECT_GIT_REVIEW_TOO_LARGE");
    lines.push(diff.patch.slice(start, end + 1));
    start = end + 1;
  }
  if (start < diff.patch.length) {
    if (lines.length === MAX_DIFF_LINES) throw new Error("PROJECT_GIT_REVIEW_TOO_LARGE");
    lines.push(diff.patch.slice(start));
  }
  return lines;
}

/** Map recognized review failures to fixed explanations without exposing raw transport or repository error text. */
function diffFailureMessage(error: unknown): string {
  switch (error instanceof Error ? error.message : undefined) {
    case "PROJECT_GIT_REVIEW_TOO_LARGE":
    case "PROJECT_GIT_DIFF_LIMIT":
    case "PROJECT_GIT_CHANGES_LIMIT":
      return "This diff exceeds the review limit (1 MiB or 20,000 lines). No partial diff is shown.";
    case "PROJECT_GIT_REVIEW_REFUSED":
      return "This diff is unavailable or you no longer have permission to view it.";
    case "PROJECT_GIT_REVIEW_RESPONSE_INVALID":
      return "The diff did not match this candidate and revision. Nothing was displayed.";
    default:
      return "The diff could not be loaded. Try again.";
  }
}

/** Fetch only the bounded file index on request, even if the full diff exceeds its limits. */
function ChangedFiles({ request, open }: { request: GitDiffViewProps; open: (path?: string) => void }) {
  const [requested, setRequested] = useState(false);
  const [files, setFiles] = useState<readonly string[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!request.client || !requested) return;
    const abort = new AbortController();
    setFailed(false);
    void request.client.readSummary(request.projectId, request.candidateId, abort.signal).then(summary => {
      if (abort.signal.aborted) return;
      if (summary.candidateId !== request.candidateId || summary.baseCommit !== request.baseCommit || summary.commitSha !== request.commitSha)
        throw new Error("PROJECT_GIT_REVIEW_RESPONSE_INVALID");
      setFiles(summary.files.map(file => gitChangePath(file.path)));
    }).catch(() => {
      if (!abort.signal.aborted) { setFailed(true); setRequested(false); }
    });
    return () => abort.abort();
  }, [request, requested]);
  if (!request.client) return null;
  if (!files) return <button type="button" disabled={requested} onClick={() => setRequested(true)}>
    {requested ? "Loading files…" : failed ? "Retry file list" : "Browse files"}</button>;
  return <select aria-label="Review changed file" value={request.path ?? ""} onChange={event => open(event.target.value || undefined)}>
    <option value="">All changed files ({files.length})</option>
    {files.map(file => <option key={file} value={file}>{file}</option>)}
  </select>;
}
