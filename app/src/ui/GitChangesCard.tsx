/** Present one immutable Git candidate and its service-recorded merge state. File counts require an explicit detail load; neither narrative text nor Output artifacts establish committed changes. ADR-343: a merged card can undo its whole request. ADR-497: or its Task, or go back to this result of its Task. */
import { useEffect, useId, useRef, useState } from "react";
import type { GitChangeReference, GitChangesSummary, ProjectCheckRun, ProjectGitChangesPort, TaskUndoPreview } from "../core/project-git-changes.js";
import { validateGitChangesSummary } from "../client/project-git-changes.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import "./git-changes-card.css";

/** UI-121/131/159: one typed message/candidate owns this card, never narrative text. ADR-300: finished results merge automatically, so the card shows the changes and their merge state and offers no merge. */
export function GitChangesCard({ projectId, change, authorName, taskKey, taskTitle, client, onReview }: {
  readonly projectId: string;
  readonly change: GitChangeReference;
  readonly authorName?: string;
  readonly taskKey?: string;
  readonly taskTitle?: string;
  readonly client?: ProjectGitChangesPort;
  readonly onReview?: (change: GitChangeReference, path?: string) => void;
}) {
  /** Fence loaded details to the project, candidate and both immutable commit coordinates. */
  const key = JSON.stringify([projectId, change.candidateId, change.baseCommit, change.commitSha]);
  const [state, setState] = useState<{ key: string; data?: GitChangesSummary; error?: string }>({ key });
  const [load, setLoad] = useState<{ key: string; version: number }>();
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState(3);
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const [undo, setUndo] = useState<{ readonly key: string; readonly requestId: string; readonly phase: "confirming" | "undoing" | "done" | "failed";
    readonly commitSha?: string; readonly reasonCode?: string }>();
  // ADR-497: the human's undo of this result's Task, or a go-back to this result, while it is asked for and answered.
  const [taskAction, setTaskAction] = useState<{ readonly key: string; readonly kind: "undoTask" | "goBack";
    readonly phase: "previewing" | "confirming" | "undoing" | "done" | "failed"; readonly preview?: TaskUndoPreview; readonly commitSha?: string; readonly reasonCode?: string }>();
  // ADR-344: the result's check output, loaded on request and fenced to this card's identity and recorded run.
  const [checkOutput, setCheckOutput] = useState<{ readonly key: string; readonly run?: ProjectCheckRun; readonly error?: string }>();
  const fileListId = useId();
  const checksId = useId();
  const actionsRef = useRef<HTMLElement>(null);
  const [disclosure, setDisclosure] = useState<{ key: string; open: boolean }>();

  useEffect(() => {
    const abort = new AbortController();
    setState({ key }); setRows(3); setOpen(true); setCopy("idle");
    if (load?.key !== key) {
      if (load !== undefined) setLoad(undefined);
      return () => abort.abort();
    }
    if (client === undefined) { setState({ key, error: "Changes details are unavailable in this connection." }); return () => abort.abort(); }
    void client.readSummary(projectId, change.candidateId, abort.signal).then((value) => {
      const data = validateGitChangesSummary(value, change.candidateId);
      if (data.baseCommit !== change.baseCommit || data.commitSha !== change.commitSha) throw new Error("PROJECT_GIT_REVIEW_RESPONSE_INVALID");
      if (!abort.signal.aborted) setState({ key, data });
    }).catch((error: unknown) => {
      if (!abort.signal.aborted) setState({ key, error: error instanceof Error && error.message === "PROJECT_GIT_REVIEW_TOO_LARGE"
        ? "This changeset exceeds the safe review size limit. No counts have been estimated."
        : "Changes details could not be loaded for this exact candidate." });
    });

    return () => abort.abort();
  }, [key, projectId, change.candidateId, change.baseCommit, change.commitSha, client, load]);
  /** Start an explicit candidate-detail request, including a fresh request version for retries. */
  const loadChanges = () => setLoad(previous => ({ key, version: (previous?.version ?? 0) + 1 }));
  const data = state.key === key ? state.data : undefined;
  const error = state.key === key ? state.error : undefined;
  const branch = change.branch.replace(/^refs\/heads\//u, "");
  const target = change.integrationRef?.replace(/^refs\/heads\//u, "");
  // ADR-343: the recorded undo of this card's request, or this card's own answer until the project view refreshes.
  const local = undo !== undefined && undo.key === key && undo.requestId === change.requestId ? undo : undefined;
  const undoneCommit = change.undo?.status === "undone" ? change.undo.commitSha : local?.phase === "done" ? local.commitSha : undefined;
  const undoing = undoneCommit === undefined && (local?.phase === "undoing" || local === undefined && change.undo?.status === "undoing");
  const undoReason = undoneCommit !== undefined || undoing ? undefined : local?.phase === "failed" ? local.reasonCode
    : local === undefined && change.undo?.status === "blocked" ? change.undo.reasonCode : undefined;
  // ADR-497: this result reversed by any undo, this Task's undo or go-back in flight, and what it can still do.
  const task = taskAction !== undefined && taskAction.key === key ? taskAction : undefined;
  const revertedCommit = change.revertedBy ?? (task?.phase === "done" && task.kind === "undoTask" ? task.commitSha : undefined);
  const recordedGoBack = change.taskUndo?.keepCandidateId === change.candidateId ? change.taskUndo : undefined;
  const wentBackCommit = task?.phase === "done" && task.kind === "goBack" ? task.commitSha
    : task === undefined && recordedGoBack?.status === "undone" ? recordedGoBack.commitSha : undefined;
  const taskUndoing = task?.phase === "undoing" || (task === undefined && change.taskUndo?.status === "undoing");
  const taskReason = task?.phase === "failed" ? task.reasonCode
    : task === undefined && change.taskUndo?.status === "blocked" &&
      (change.taskUndo.keepCandidateId === undefined || change.taskUndo.keepCandidateId === change.candidateId)
      ? change.taskUndo.reasonCode : undefined;
  const canUndo = change.requestId !== undefined && change.status === "integrated" && client?.undoRequest !== undefined &&
    undoneCommit === undefined && !undoing && revertedCommit === undefined && !taskUndoing;
  const canUndoTask = change.status === "integrated" && client?.undoTask !== undefined && undoneCommit === undefined && !undoing &&
    revertedCommit === undefined && !taskUndoing;
  const canGoBack = canUndoTask && (change.laterMerges ?? 0) > 0 && wentBackCommit === undefined;
  const status = undoneCommit !== undefined || revertedCommit !== undefined ? "Undone" : undoing || taskUndoing ? "Undoing…"
    : change.status === "integrated" ? target ? `Merged into ${target}` : "Merged into project"
      : change.status === "blocked" ? "Not merged" : "Not merged yet";
  /** Undo the whole request once the human confirmed; the service's answer shows until the project view refreshes. */
  const confirmUndo = async () => {
    const requestId = change.requestId;
    if (requestId === undefined || client?.undoRequest === undefined) return;
    setUndo({ key, requestId, phase: "undoing" });
    try {
      const result = await client.undoRequest(projectId, requestId, `request-undo:${crypto.randomUUID()}`);
      setUndo(result.status === "undone" ? { key, requestId, phase: "done", ...(result.commitSha === undefined ? {} : { commitSha: result.commitSha }) }
        : result.status === "blocked" ? { key, requestId, phase: "failed", reasonCode: result.reasonCode ?? "PROJECT_GIT_UNDO_FAILED" }
          : { key, requestId, phase: "undoing" });
    } catch (error) {
      setUndo({ key, requestId, phase: "failed", reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)
        ? error.message : "REQUEST_UNDO_UNAVAILABLE" });
    }
  };

  const startTaskAction = (kind: "undoTask" | "goBack") =>
    setTaskAction({ key, kind, phase: client?.previewTaskUndo ? "previewing" : "confirming" });
  useEffect(() => {
    if (task?.phase !== "previewing" || !client?.previewTaskUndo) return;
    const abort = new AbortController();
    const { kind } = task;
    void client.previewTaskUndo(projectId, change.workItemId, kind === "goBack" ? change.candidateId : undefined, abort.signal)
      .then(preview => {
        if (!abort.signal.aborted) setTaskAction({ key, kind, phase: "confirming", preview });
      }).catch((error: unknown) => {
        if (!abort.signal.aborted) setTaskAction({ key, kind, phase: "failed",
          reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message) ? error.message : "REQUEST_UNDO_UNAVAILABLE" });
      });
    return () => abort.abort();
  }, [client, projectId, change.workItemId, change.candidateId, key, task]);
  const choosingTaskAction = task?.phase === "previewing" || task?.phase === "confirming";

  /** ADR-497: undo this result's Task, or go back to this result, once the human confirmed. */
  const confirmTaskAction = async (kind: "undoTask" | "goBack") => {
    if (client?.undoTask === undefined || (client.previewTaskUndo && !task?.preview)) return;
    setTaskAction({ key, kind, phase: "undoing" });
    try {
      const result = await client.undoTask(projectId, change.workItemId, kind === "goBack" ? change.candidateId : undefined,
        `task-undo:${crypto.randomUUID()}`, task?.preview?.previewKey);
      setTaskAction(result.status === "undone" ? { key, kind, phase: "done", ...(result.commitSha === undefined ? {} : { commitSha: result.commitSha }) }
        : result.status === "blocked" ? { key, kind, phase: "failed", reasonCode: result.reasonCode ?? "PROJECT_GIT_UNDO_FAILED" }
          : { key, kind, phase: "undoing" });
    } catch (error) {
      setTaskAction({ key, kind, phase: "failed", reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)
        ? error.message : "REQUEST_UNDO_UNAVAILABLE" });
    }
  };
  const laterMerges = change.laterMerges ?? 0;

  const checksKey = JSON.stringify([key, change.checks?.status, change.checks?.recordedAt]);
  // A completed run needs a line. Make a newly failed run visible even if a previous one was collapsed.
  const showChecks = disclosure?.key === checksKey ? disclosure.open : change.checks?.status === "failed";
  const showUndo = canUndo || canUndoTask;
  const outcome = undoneCommit !== undefined || revertedCommit !== undefined ? "undone" : undoing || taskUndoing ? "undoing" : change.status;
  const loading = load?.key === key && data === undefined && !error;
  const output = checkOutput?.key === checksKey ? checkOutput : undefined;
  /** Load each check's command and the end of its output for this result. */
  const showCheckOutput = async () => {
    if (client?.readChecks === undefined) return;
    setCheckOutput({ key: checksKey });
    try { setCheckOutput({ key: checksKey, run: await client.readChecks(projectId, change.candidateId, new AbortController().signal) }); }
    catch { setCheckOutput({ key: checksKey, error: "The check output could not be loaded." }); }
  };

  /** Copy the candidate coordinates exactly so investigation can distinguish the submitted branch from the integration target. */
  const copyIdentifiers = async () => {
    const text = `Candidate: ${change.candidateId}\nBase commit: ${change.baseCommit}\nCommit: ${change.commitSha}\nBranch: ${change.branch}` +
      (change.integrationRef === undefined ? "" : `\nIntegration ref: ${change.integrationRef}`);
    try { await navigator.clipboard.writeText(text); setCopy("copied"); }
    catch { setCopy("failed"); }
  };
  return <section className="git-changes-card" aria-label={`Git changes ${change.commitSha.slice(0, 8)}`}>
    <header>
      <strong>Changes</strong>
      <span className="git-changes-card__status" data-status={outcome}>
        <FactoryIcon name={outcome === "integrated" ? "check" : outcome === "blocked" ? "x" : outcome === "undone" ? "arrowLeft" : "clock"} size={14} />
        <bdi>{status}</bdi>
      </span>
    </header>
    <dl className="git-changes-card__attribution">
      <div><dt>Submitted by</dt><dd title={change.agentId}><bdi>{authorName ?? change.agentId}</bdi></dd></div>
      <div><dt>Task</dt><dd title={change.workItemId}>
        <bdi>{taskKey ?? taskTitle ?? change.workItemId}</bdi>
        {taskKey && taskTitle && <> · <bdi>{taskTitle}</bdi></>}
      </dd></div>
    </dl>
    {change.status === "blocked" && <div className="git-changes-card__blocked">
      <p>{blockedExplanation(change)}</p>
      {change.mergeReasonCode !== undefined && <details><summary>Error code</summary><code>{change.mergeReasonCode}</code></details>}
    </div>}
    {change.checks !== undefined && <div className="git-changes-card__checks" data-status={change.checks.status}>
      <p><button type="button" className="git-changes-card__check-toggle" aria-controls={checksId} aria-expanded={showChecks}
        onClick={() => setDisclosure({ key: checksKey, open: !showChecks })}>
        <FactoryIcon name="chevronDown" size={14} /><strong>{checksSummary(change.checks)}</strong>
      </button>{change.checks.held === true ? " These changes are held and have not merged." : ""}</p>
      <div id={checksId} hidden={!showChecks}>
        <ul>{change.checks.results.map((check) => <li key={check.name} data-status={check.status}>
          <span>{check.name}</span><span className="git-changes-card__check-status">{checkStatus(check)}</span>
        </li>)}</ul>
        {client?.readChecks !== undefined && (change.checks.status === "passed" || change.checks.status === "failed") && output?.run === undefined &&
          <button type="button" className="git-changes-card__more" disabled={output !== undefined && output.error === undefined}
            onClick={() => void showCheckOutput()}>{output?.error === undefined ? "Show check output" : "Retry check output"}</button>}
        {output?.error !== undefined && <p role="alert">{output.error}</p>}
        {output?.run !== undefined && <div className="git-changes-card__check-output">
          {output.run.checks.map((check) => <details key={check.name} open={check.status !== "passed" && check.status !== "skipped"}>
            <summary>{check.name}: {check.reasonCode === "PROJECT_CHECKS_INPUTS_UNCHANGED" ? "Passed · reused" : checkStatus(check)}{check.durationMs === undefined ? "" : ` · ${Math.max(1, Math.round(check.durationMs / 1000))} s`}</summary>
            {check.command !== undefined && <code className="git-changes-card__check-command">{check.command}</code>}
            {check.reasonCode !== undefined && <p>{checkReason(check.reasonCode)} <code>{check.reasonCode}</code></p>}
            {check.output !== undefined ? <pre>{check.outputTruncated ? "…\n" : ""}{check.output}</pre>
              : check.reasonCode === undefined && <p>{check.status === "skipped" ? "Not run, because an earlier check did not pass." : "No output."}</p>}
          </details>)}
        </div>}
      </div>
    </div>}
    <footer>
      <button type="button" className="git-changes-card__summary" disabled={client === undefined && !data}
        aria-expanded={!!data && open} aria-controls={fileListId} aria-disabled={loading} aria-busy={loading}
        onClick={() => { if (data) setOpen(value => !value); else if (!loading) loadChanges(); }}>
        <FactoryIcon name="chevronDown" size={14} />
        {data ? <>
          <span>{data.filesChanged} {data.filesChanged === 1 ? "file" : "files"} changed</span>
          <span className="git-changes-card__added" aria-label={`${data.additions} lines added`}>+{data.additions}</span>
          <span className="git-changes-card__removed" aria-label={`${data.deletions} lines removed`}>−{data.deletions}</span>
        </> : loading ? "Loading changes…" : error ? "Retry changes" : "Show changed files"}
      </button>
      <button type="button" className="git-changes-card__review" disabled={client === undefined || onReview === undefined}
        onClick={() => onReview?.(change)}><FactoryIcon name="code" size={15} />Review changes</button>
      <details key={key} className="git-changes-card__metadata">
        <summary ref={actionsRef}>{showUndo ? "Details & undo" : "Details"}<FactoryIcon name="chevronDown" size={14} /></summary>
        <div className="git-changes-card__destination">
          <span>Submitted changes: <bdi>{branch}</bdi> · <code title={change.commitSha}>{change.commitSha.slice(0, 8)}</code></span>
          <time className="git-changes-card__asof" dateTime={change.statusRecordedAt}>Recorded {new Date(change.statusRecordedAt).toLocaleString()}</time>
          <button type="button" className="git-changes-card__copy" title="Copy full candidate, commit and branch identifiers" onClick={() => void copyIdentifiers()}>
            <FactoryIcon name="copy" size={14} />{copy === "copied" ? "Copied" : copy === "failed" ? "Copy failed" : "Copy identifiers"}
          </button>
        </div>
        {showUndo && !choosingTaskAction && local?.phase !== "confirming" && <div className="git-changes-card__undo-actions">
          {canUndo && change.requestId !== undefined && <button type="button" className="git-changes-card__undo-button"
            title="Reverse every merge of this request with one new commit"
            onClick={() => setUndo({ key, requestId: change.requestId!, phase: "confirming" })}>{undoReason === undefined ? "Undo request" : "Try undo again"}</button>}
          {canUndoTask && <button type="button" className="git-changes-card__undo-button"
            title="Reverse this Task's merges with one new commit"
            onClick={() => startTaskAction("undoTask")}>Undo Task</button>}
          {canGoBack && <button type="button" className="git-changes-card__undo-button"
            title="Keep this result and reverse this Task's later merges with one new commit"
            onClick={() => startTaskAction("goBack")}>Go back to this result</button>}
        </div>}
      </details>
    </footer>
    {error && <p role="alert" className="git-changes-card__error">{error}</p>}
    <div id={fileListId} hidden={!data || !open} className="git-changes-card__files">
      {data && <>
        {data.binaryFiles > 0 && <p className="git-changes-card__binary">{data.binaryFiles} binary {data.binaryFiles === 1 ? "file" : "files"}. Line counts cover text changes.</p>}
        <ul>{data.files.slice(0, rows).map((file) => <li key={file.path}>
          <button type="button" disabled={onReview === undefined} title={file.previousPath === undefined ? file.path : `${file.previousPath} → ${file.path}`}
            aria-label={`Review ${file.path}`} onClick={() => onReview?.(change, file.path)}>
            <FactoryIcon name="file" size={15} /><code><bdi>{file.path}</bdi></code>
            <span className="git-changes-card__file-status">{file.status === "typeChanged" ? "type changed" : file.status}</span>
            {file.binary ? <span>Binary</span> : <span className="git-changes-card__file-counts"><span className="git-changes-card__added">+{file.additions}</span> <span className="git-changes-card__removed">−{file.deletions}</span></span>}
          </button>
          {file.previousPath !== undefined && <small>Renamed from <bdi>{file.previousPath}</bdi></small>}
        </li>)}</ul>
        {rows < data.files.length && <button type="button" className="git-changes-card__more" onClick={() => setRows((value) => value + 200)}>Show more files</button>}
        {rows > 3 && <button type="button" className="git-changes-card__more" onClick={() => setRows(3)}>Show fewer files</button>}
      </>}
    </div>
    {undoneCommit !== undefined && <p className="git-changes-card__undo" role="status">
      This request was undone in commit <code title={undoneCommit}>{undoneCommit.slice(0, 8)}</code>. History keeps both the merge and the undo.
    </p>}
    {undoneCommit === undefined && revertedCommit !== undefined && <p className="git-changes-card__undo" role="status">
      This result was reversed in commit <code title={revertedCommit}>{revertedCommit.slice(0, 8)}</code>. History keeps both the merge and the undo.
    </p>}
    {wentBackCommit !== undefined && revertedCommit === undefined && <p className="git-changes-card__undo" role="status">
      Went back to this result in commit <code title={wentBackCommit}>{wentBackCommit.slice(0, 8)}</code>: this Task's later merges were
      reversed, and this result stays.
    </p>}
    {taskUndoing && undoneCommit === undefined && <p className="git-changes-card__undo" role="status">Undoing this Task's merges…</p>}
    {task?.phase === "previewing" && <div className="git-changes-card__undo">
      <p role="status">Checking which files would change…</p>
      <button type="button" className="git-changes-card__undo-cancel" autoFocus onClick={() => { setTaskAction(undefined); actionsRef.current?.focus(); }}>Cancel</button>
    </div>}
    {task?.phase === "confirming" && <div className="git-changes-card__undo" role="group"
      aria-label={task.kind === "undoTask" ? "Undo this Task" : "Go back to this result"}>
      <p>{task.kind === "undoTask"
        ? "Undo this Task? Orchestra adds one commit that reverses what this Task's merges brought into the project branch. History keeps the merges, the Task stays as it is, and the Agent hears about it."
        : `Go back to this result? Orchestra adds one commit that reverses this Task's ${laterMerges === 1 ? "later merge" : `${laterMerges} later merges`} and keeps this one. History keeps every merge, and the Agent hears about it.`}</p>
      {task.preview && <div className="git-changes-card__impact">
        <strong>{task.preview.fileCount} {task.preview.fileCount === 1 ? "file" : "files"} would change</strong> at <code>{task.preview.targetCommit.slice(0, 8)}</code>
        <ul>{task.preview.files.map(file => <li key={file}><code>{file}</code></li>)}</ul>
        {task.preview.fileCount > task.preview.files.length && <p>Showing the first {task.preview.files.length} files.</p>}
        {task.preview.taskCount > 0 && <>
          <strong>{task.preview.taskCount} other {task.preview.taskCount === 1 ? "Task may" : "Tasks may"} be affected</strong>
          <p>These Tasks depend on this work or include some of the same files.</p>
          <ul>{task.preview.tasks.map(item => <li key={item.workItemId}>{item.title} <code>{item.workItemId}</code></li>)}</ul>
          {task.preview.taskCount > task.preview.tasks.length && <p>Showing the first {task.preview.tasks.length} Tasks.</p>}
        </>}
      </div>}
      <button type="button" className="git-changes-card__undo-confirm" onClick={() => { actionsRef.current?.focus(); void confirmTaskAction(task.kind); }}>
        {task.kind === "undoTask" ? "Undo Task" : "Go back"}</button>
      <button type="button" className="git-changes-card__undo-cancel" autoFocus onClick={() => { setTaskAction(undefined); actionsRef.current?.focus(); }}>Cancel</button>
    </div>}
    {taskReason !== undefined && !choosingTaskAction && <div className="git-changes-card__undo git-changes-card__undo--blocked" role="alert">
      <p>{taskUndoExplanation(taskReason)}</p>
      <details><summary>Details</summary><code>{taskReason}</code></details>
    </div>}
    {undoing && <p className="git-changes-card__undo" role="status">Undoing this request…</p>}
    {local?.phase === "confirming" && <div className="git-changes-card__undo" role="group" aria-label="Undo this request">
      <p>Undo this request? Orchestra adds one commit that reverses every merge of this request's changes on the project branch.
        History keeps the merges, and the request's Tasks stay as they are.</p>
      <button type="button" className="git-changes-card__undo-confirm" onClick={() => { actionsRef.current?.focus(); void confirmUndo(); }}>Undo request</button>
      <button type="button" className="git-changes-card__undo-cancel" autoFocus onClick={() => { setUndo(undefined); actionsRef.current?.focus(); }}>Cancel</button>
    </div>}
    {undoReason !== undefined && local?.phase !== "confirming" && <div className="git-changes-card__undo git-changes-card__undo--blocked" role="alert">
      <p>{undoExplanation(undoReason)}</p>
      <details><summary>Details</summary><code>{undoReason}</code></details>
    </div>}
  </section>;
}

/** ADR-344: the result's checks in one line. */
function checksSummary(checks: NonNullable<GitChangeReference["checks"]>): string {
  if (checks.status === "running") return "Checks running…";
  if (checks.status === "waiting") return "Checks will run again when this result settles.";
  if (checks.status === "passed") return checks.results.length === 1 ? "Check passed." : `All ${checks.results.length} checks passed.`;
  const failed = checks.results.filter(({ status }) => status === "failed" || status === "timedOut" || status === "error").length;
  return `${failed} of ${checks.results.length} ${checks.results.length === 1 ? "check" : "checks"} failed.`;
}

/** One check's status in words. */
function checkStatus(check: { readonly status: string; readonly exitCode?: number }): string {
  switch (check.status) {
    case "pending": return "waiting";
    case "passed": return "passed";
    case "failed": return check.exitCode === undefined ? "failed" : `failed (exit code ${check.exitCode})`;
    case "timedOut": return "timed out";
    case "skipped": return "skipped";
    default: return "could not run";
  }
}

/** ADR-344: why a check could not run, in words; the code is shown beside it. */
function checkReason(reasonCode: string): string {
  switch (reasonCode) {
    case "PROJECT_CHECKS_UNAVAILABLE": return "Checks cannot run in this installation.";
    case "PROJECT_CHECKS_INPUTS_UNCHANGED": return "Reused a passing check. Its feature inputs and prerequisites are unchanged.";
    case "PROJECT_CHECKS_INPUTS_UNCONFIRMED": return "The checked files may have changed. Retry to run the full check list.";
    case "PROJECT_CHECKS_COMMAND_OWNER_UNAVAILABLE": return "The command runner could not start.";
    case "PROJECT_CHECKS_COMMAND_UNAVAILABLE": return "The command could not start.";
    case "PROJECT_CHECKS_STOP_UNCONFIRMED": return "The command ran past its time limit, and Orchestra could not confirm that it stopped.";
    case "PROJECT_CHECKS_CONTRACT_CHANGED": return "The result changed before its checks could run.";
    case "PROJECT_CHECKS_FOLDER_UNAVAILABLE": return "A clean copy of the result could not be prepared.";
    default: return "The check could not run.";
  }
}

/** ADR-343: explain why a request was not undone in plain words; the code stays in Details. */
function undoExplanation(reasonCode: string): string {
  switch (reasonCode) {
    case "PROJECT_GIT_UNDO_CONFLICT": return "Later changes touched the same lines, so undoing would conflict. Nothing was changed. You can ask the Agent to sort it out.";
    case "PROJECT_GIT_UNDO_NOTHING_MERGED": case "REQUEST_UNDO_NOTHING_MERGED":
      return "None of this request's merges are on the project branch, so there is nothing to undo.";
    case "PROJECT_GIT_UNDO_TARGET_CHANGED": return "The project branch moved while undoing. Nothing was changed. Try again.";
    case "PROJECT_GIT_WORKSPACE_DIRTY": return "The project folder has uncommitted changes to files this undo changes, or changes staged in Git. Commit or set them aside, then try again.";
    case "PROJECT_GIT_WORKSPACE_BRANCH_CHANGED": return "The project folder is not on the project branch.";
    case "PROJECT_GIT_WORKSPACE_OPERATION_IN_PROGRESS": return "A merge, rebase or cherry-pick is in progress in the project folder.";
    case "PROJECT_GIT_WORKSPACE_BUSY": return "Another Git operation was using the project folder. Try again.";
    case "REQUEST_UNDO_TASKS_ACTIVE": return "A Task of this request is still working. Undo it once the Task has finished.";
    case "PROJECT_GIT_UNDO_INTERRUPTED": case "PROJECT_GIT_UNDO_UNCERTAIN": return "The undo was interrupted. Try again to finish it.";
    case "PROJECT_GIT_UNDO_CONTRACT_CHANGED": return "The project's folder or branch changed. Nothing was changed.";
    case "PROJECT_GIT_UNDO_UNAVAILABLE": return "Undo is not available for this project's folder.";
    default: return "Orchestra could not undo this request.";
  }
}

/** ADR-497: explain why a Task's undo or go-back did not happen in plain words; the code stays in Details. */
function taskUndoExplanation(reasonCode: string): string {
  switch (reasonCode) {
    case "REQUEST_UNDO_TASKS_ACTIVE": return "This Task is still working. Undo it once it has finished.";
    case "PROJECT_GIT_UNDO_NOTHING_MERGED": case "REQUEST_UNDO_NOTHING_MERGED":
      return "Nothing of this Task is left to reverse on the project branch.";
    case "TASK_UNDO_RESULT_NOT_FOUND": return "This result is no longer on the project branch, so Orchestra cannot go back to it.";
    case "TASK_NOT_FOUND": return "Orchestra could not find this Task.";
    default: return undoExplanation(reasonCode).replace("this request", "this Task");
  }
}

/** Explain a blocked merge in plain words from its typed reason; the code stays in Details. */
function blockedExplanation(change: GitChangeReference): string {
  switch (change.mergeReasonCode) {
    case "PROJECT_GIT_MERGE_CONFLICT": return "These changes conflict with the project branch.";
    case "PROJECT_GIT_WORKSPACE_DIRTY": return "The project folder has uncommitted changes to files this merge changes, or changes staged in Git.";
    case "PROJECT_GIT_WORKSPACE_BRANCH_CHANGED": return "The project folder is not on the project branch.";
    case "PROJECT_GIT_WORKSPACE_OPERATION_IN_PROGRESS": return "A merge, rebase or cherry-pick is in progress in the project folder.";
    case "PROJECT_GIT_WORKSPACE_BUSY": return "Another Git operation was using the project folder.";
    default: return change.blockedReason === "targetConflict" ? "The project branch changed before these changes could be merged."
      : "Orchestra could not merge these changes into the project branch.";
  }
}
