/** UI-133/159: one request result, with reports separated from version-bound service records. */
import { lazy, Suspense, useId, useMemo, useState } from "react";
import type { ProjectDeliverySummaryProjection } from "../core/delivery-summary.js";
import type { GitChangeReference, ProjectGitChangesPort } from "../core/project-git-changes.js";
import type { SubmittedOutputReference } from "../core/project-output.js";
import { outputRelativePath } from "../core/workspace-tabs.js";
import { teamAgentLabel } from "../core/subagent.js";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";
import type { WorkHierarchyItem, WorkHierarchySubmission } from "../core/work-hierarchy.js";
import { conversationArtifactLink, parseSavedFileReference } from "./conversation-artifact-link.js";
import type { ReportLinkOpeners } from "./LinkedProjectReport.js";
import { ConversationMarkdown } from "./ConversationMarkdown.js";
import { useTaskDetail, withTaskDetail } from "./work-task-detail.js";
import { TaskExecution } from "./TaskExecution.js";
import "./work-result.css";

const ReviewBrowserChecks = lazy(async () => ({ default: (await import("./ReviewBrowserChecks.js")).ReviewBrowserChecks }));
const GitChangesCard = lazy(async () => ({ default: (await import("./GitChangesCard.js")).GitChangesCard }));
const DeliveredFilesCard = lazy(async () => ({ default: (await import("./DeliveredFilesCard.js")).DeliveredFilesCard }));

export type TaskFileReturn = Pick<SubmittedOutputReference, "submissionId" | "outputRevision"> &
  { readonly path: string; readonly source: "list" | "citation"; restored?: WeakRef<HTMLButtonElement> };

/** Existing project-bound reads and explicit tab navigation only. */
export interface WorkResultContext extends ReportLinkOpeners {
  readonly projectId: string;
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  readonly changes?: readonly GitChangeReference[] | undefined;
  readonly deliveries: readonly ProjectDeliverySummaryProjection[];
  readonly truncated: boolean;
  readonly returnFiles?: Map<string, TaskFileReturn>;
  readonly loadScreenshot?: import("./ReviewBrowserChecks.js").LoadScreenshot | undefined;
  readonly client?: ProjectGitChangesPort | undefined;
  readonly taskUsageClient?: TaskUsageClientPort | undefined;
  readonly onOpenFile: (path: string, agentAttemptId: undefined, output: SubmittedOutputReference) => void;
  readonly onReview: (change: GitChangeReference, path?: string) => void;
}

interface ResultProps {
  readonly results: WorkResultContext;
  readonly onOpenWorkItem?: ((item: WorkHierarchyItem) => void) | undefined;
}

const PAGE_SIZE = 3;

/** Settlement can record the submitted receipt as its reason. A receipt is not a review. */
export function resolutionText(resolution: NonNullable<WorkHierarchyItem["latestResolution"]>) {
  const { summary, code } = resolution;
  if (!/^submission:[a-f0-9]{64}$/u.test(summary)) return { text: summary };
  const text = ({ COMPLETED: "Completed", VERIFIED: "Verified", FIXED: "Fixed", FAILED: "Failed",
    DUPLICATE: "Duplicate", WONT_DO: "Won’t do", OBSOLETE: "Obsolete", CANNOT_REPRO: "Couldn’t reproduce",
    NOT_APPLICABLE: "Not applicable", SUPERSEDED: "Superseded" })[code];
  return { text, receipt: summary };
}

/** Opening one result loads only this request, in small groups even for very long requests. */
export function RequestResults({ title, items, results, onOpenWorkItem }: ResultProps & {
  readonly title: string;
  readonly items: readonly WorkHierarchyItem[];
}) {
  const [limit, setLimit] = useState(0);
  const region = useId();
  return <div className="request-results">
    <button type="button" className="request-results__toggle" aria-controls={region} aria-expanded={limit > 0}
      aria-label={`${limit ? "Hide" : "View"} results for ${title}`}
      onClick={() => setLimit(limit ? 0 : PAGE_SIZE)}>
      {limit ? "Hide results" : "View results"}
    </button>
    <section hidden={!limit} id={region} aria-label={`Results for ${title}`}>
      {items.slice(0, limit).map(item => <RequestPart key={item.id} listed={item}
        results={results} onOpenWorkItem={onOpenWorkItem} />)}
      {limit > 0 && limit < items.length && <button type="button" className="request-results__link"
        onClick={() => setLimit(limit + PAGE_SIZE)}>Show more results ({items.length - limit} left)</button>}
    </section>
  </div>;
}

/** The owner and requested helper profiles come from the Task, never from report prose. */
function RequestPart({ listed, results, onOpenWorkItem }: ResultProps & { readonly listed: WorkHierarchyItem }) {
  const usage = results.taskUsageClient === undefined ? undefined : { projectId: results.projectId, client: results.taskUsageClient };
  const detail = useTaskDetail(usage, listed.id, listed.version, listed.detail === "summary");
  const task = listed.detail === "summary" && detail.item !== undefined ? withTaskDetail(listed, detail.item) : listed;
  const report = task.submissions.at(-1);
  const name = (id: string) => teamAgentLabel(results.agents, id) ?? id;
  return <article className="request-results__part" aria-label={task.title}>
    <strong>{onOpenWorkItem === undefined ? task.title :
      <button type="button" className="request-results__link" onClick={() => onOpenWorkItem(task)}>{task.title}</button>}</strong>
    <span>{task.key} · {task.assignedTo === null ? "Unassigned" : name(task.assignedTo.id)}</span>
    <TaskExecution projectId={results.projectId} taskId={task.id} agents={results.agents}
      requested={task.executionContract?.helperProfileIds} client={results.taskUsageClient} />
    {task.detail === "summary" ? detail.status === "loading" ? <span role="status">Loading result…</span>
      : detail.status === "failed" ? <span role="alert">Couldn’t load this result.{" "}
        <button type="button" className="request-results__link" onClick={detail.retry}>Retry</button></span>
      : <span>Result details unavailable.</span>
      : report === undefined ? <span>{task.latestResolution ? resolutionText(task.latestResolution).text : "No result submitted yet."}</span> : <>
        <details><summary>Owner’s report</summary><ReportBody source={report.summary} results={results} /></details>
        {task.latestResolution !== null && <div>Resolution · {resolutionText(task.latestResolution).text}</div>}
        <TaskEvidence task={task} results={results} />
        {report.risks.length > 0 && <details><summary>Reported risks ({report.risks.length})</summary>
          <ul>{report.risks.map((risk, index) => <li key={index}>{risk}</li>)}</ul></details>}
      </>}
  </article>;
}

/** Never select the project's current Output, another attempt or an older candidate by title or path. */
function matchRecords(task: WorkHierarchyItem, submission: WorkHierarchySubmission, results: WorkResultContext) {
  const report = submission.workReport;
  const refs = new Set(submission.artifactRefs);
  const candidates = (results.changes ?? []).filter(change => change.workItemId === task.id &&
    (change.requestId === undefined || task.request === undefined || change.requestId === task.request.requestId));
  const commit = report?.repositoryChanges?.commitSha;
  const changes = candidates.filter(change => refs.has(`artifact:git-candidate:${change.candidateId}`) &&
    (report === undefined || (report.taskId === task.id && report.attemptId === change.attemptId)) &&
    (commit === undefined || commit === change.commitSha));
  const outputRefs = submission.artifactRefs.filter(ref => ref.startsWith("artifact:project-output-revision:"));
  const deliveries = results.deliveries.filter(({ output }) => output?.workItemId === task.id &&
    output.submissionId === submission.id && (
      refs.has(`artifact:project-output-revision:${output.outputRevision}`) ||
      refs.has(`artifact:project-output-revision:${output.outputRevision.slice(0, 32)}`)));
  const delivery = deliveries.length === 1 ? deliveries[0] : undefined;
  // The project-wide list can omit this whole Task. Keep its cited paths distinct from a full manifest.
  const revision = outputRefs.length === 1 && /^artifact:project-output-revision:([a-f0-9]{64})$/u.exec(outputRefs[0]!)?.[1];
  const citedOutput = !deliveries.length && revision && report?.taskId === task.id
    ? { workItemId: task.id, submissionId: submission.id, outputRevision: revision } : undefined;
  const olderEvidence = task.submissions.slice(0, -1).some(old =>
    (report !== undefined && old.workReport !== undefined && old.workReport.checks.length > 0 &&
      old.workReport.workspaceDigest !== report.workspaceDigest) ||
    candidates.some(change => change.checks && old.artifactRefs.includes(`artifact:git-candidate:${change.candidateId}`) &&
      changes.some(current => current.commitSha !== change.commitSha)));
  return { changes, delivery, citedOutput, olderEvidence, expectsOutput: outputRefs.length > 0,
    expectsGit: report?.repositoryChanges !== undefined || submission.artifactRefs.some(ref => ref.startsWith("artifact:git-candidate:")) };
}

/** A saved document or catalog link is readable context, never proof for a different revision. */
function Citation({ value, results }: { readonly value: string; readonly results: WorkResultContext }) {
  const artifact = conversationArtifactLink(value);
  const saved = parseSavedFileReference(value);
  const open = artifact !== undefined && results.onOpenArtifact !== undefined ? () => results.onOpenArtifact?.(artifact)
    : saved !== undefined && results.onOpenSavedFile !== undefined ? () => results.onOpenSavedFile?.(saved) : undefined;
  return open === undefined ? <code>{value}</code> :
    <button type="button" className="request-results__link" onClick={open}>{value}</button>;
}

/** Grant the same governed links as Chat without interpreting reported text as status. */
export function ReportBody({ source, results }: { readonly source: string; readonly results: WorkResultContext }) {
  return <ConversationMarkdown source={source} whole
    {...(results.onOpenLink === undefined ? {} : { onOpenLink: results.onOpenLink })}
    {...(results.onOpenArtifact === undefined ? {} : { onOpenArtifact: results.onOpenArtifact })}
    {...(results.onOpenSavedFile === undefined ? {} : { onOpenSavedFile: results.onOpenSavedFile })} />;
}

type OwnerReport = NonNullable<WorkHierarchySubmission["workReport"]>;

/** Restore only the originating link for this exact saved Output, within the Task scroller. */
function fileNavigation(results: WorkResultContext, output: SubmittedOutputReference, source: TaskFileReturn["source"]) {
  const returns = results.returnFiles;
  const { workItemId, submissionId, outputRevision } = output;
  const prior = returns?.get(workItemId);
  const returning = prior?.submissionId === submissionId && prior.outputRevision === outputRevision && prior.source === source
    ? { path: prior.path, restore(button: HTMLButtonElement | null) {
      if (!button || !returns || returns.get(workItemId) !== prior) return;
      // A re-render must not steal focus, but a fresh detail mount still needs to restore it.
      if (prior.restored?.deref()?.isConnected) return;
      prior.restored = new WeakRef(button);
      const details = button.closest("details");
      if (details) details.open = true;
      const panel = button.closest<HTMLElement>('[role="tabpanel"]');
      if (panel) {
        const bounds = button.getBoundingClientRect();
        panel.scrollTop += bounds.top - panel.getBoundingClientRect().top - (panel.clientHeight - bounds.height) / 2;
      }
      button.focus({ preventScroll: true });
    } } : undefined;
  return { returning, onOpenFile(path: string) {
    returns?.set(workItemId, { submissionId, outputRevision, path, source });
    results.onOpenFile(path, undefined, output);
  } };
}

type OutputLinks = Pick<ProjectDeliverySummaryProjection, "output" | "files">;

/** An owner citation can only address its exact relative path under the submitted Output. */
function citedFile(path: string): string[] {
  if (!path.startsWith("output/")) return [];
  const relative = path.slice("output/".length);
  try {
    return outputRelativePath(relative) === relative && !relative.includes("\0") ? [relative] : [];
  } catch { return []; }
}

/** Both the manifest and the owner report are bound to one immutable submission. */
function ReportFile({ path, delivery, results }: {
  readonly path: string;
  readonly delivery: OutputLinks | undefined;
  readonly results: WorkResultContext;
}) {
  const output = delivery?.output;
  const matches = delivery?.files.filter(file => (file.startsWith("output/") ? file : "output/" + file) === path);
  const file = matches?.length === 1 ? matches[0] : undefined;
  if (file === undefined || output === undefined) return <Citation value={path} results={results} />;
  const { returning, onOpenFile } = fileNavigation(results, output, "citation");
  return <button type="button" ref={returning?.path === file ? returning.restore : undefined}
    className="request-results__link" onClick={() => onOpenFile(file)}>{path}</button>;
}

/** Browser screenshots are loaded by retained digest, and only when the user opens this check. */
function OwnerCheck({ check, task, report, delivery, results }: {
  readonly check: OwnerReport["checks"][number];
  readonly task: WorkHierarchyItem;
  readonly report: OwnerReport;
  readonly delivery: OutputLinks | undefined;
  readonly results: WorkResultContext;
}) {
  const [open, setOpen] = useState(false);
  const screenshots = check.kind !== "browser" ? [] : check.files.flatMap(path => {
    const digest = report.files.find(file => file.path === path)?.digest;
    if (!/\.(?:png|jpe?g|webp|gif)$/iu.test(path) || !digest || !/^sha256:[a-f0-9]{64}$/u.test(digest)) return [];
    return [{ name: path.slice(path.lastIndexOf("/") + 1), sha256: digest.slice(7) }];
  }).slice(0, 4);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{check.name} · {check.outcome === "notRun" ? "not run" : check.outcome}</summary>
    {open && <>
      {screenshots.length === 0 || !results.loadScreenshot ? <div className="request-results__report">{check.details}</div> :
        <Suspense fallback={<span>Loading screenshots…</span>}>
          <ReviewBrowserChecks onLoadScreenshot={results.loadScreenshot} checks={[{
            workItemId: task.id, task: task.title, name: check.name, outcome: check.outcome, details: check.details, screenshots,
          }]} />
        </Suspense>}
      {check.files.map(path => <div key={path}><ReportFile path={path} delivery={delivery} results={results} /></div>)}
    </>}
  </details>;
}

/** No merge or undo operations are available from a result. */
function reviewClient(client: ProjectGitChangesPort | undefined): ProjectGitChangesPort | undefined {
  if (client === undefined) return undefined;
  return {
    readSummary: client.readSummary.bind(client),
    readDiff: client.readDiff.bind(client),
    ...(client.readChecks === undefined ? {} : { readChecks: client.readChecks.bind(client) }),
  };
}

/** Task and request views show the same evidence for the latest submission. */
export function TaskEvidence({ task, results }: { readonly task: WorkHierarchyItem; readonly results: WorkResultContext }) {
  const client = useMemo(() => reviewClient(results.client), [results.client]);
  const submission = task.submissions.at(-1);
  if (submission === undefined) return null;
  const { changes, delivery, citedOutput, olderEvidence, expectsOutput, expectsGit } = matchRecords(task, submission, results);
  const report = submission.workReport?.taskId === task.id ? submission.workReport : undefined;
  const citedFiles = citedOutput && report?.files.flatMap(file => citedFile(file.path));
  const links = citedOutput && citedFiles?.length ? { output: citedOutput, files: citedFiles } : delivery;
  const citations = [...new Set([...submission.artifactRefs, ...submission.checkRefs, ...submission.evidenceRefs])];
  const linked = citations.filter(value => conversationArtifactLink(value) !== undefined || parseSavedFileReference(value) !== undefined);
  const cited = new Set(submission.evidenceRefs);
  const recorded = task.checks.flatMap(check => {
    const evidence = task.evidence.filter(entry => entry.checkKey === check.key && entry.checkVersion === check.version &&
      !entry.quarantined && check.evidenceIds.includes(entry.id) && cited.has(entry.id));
    return evidence.length === 0 ? [] : [{ check, evidence }];
  });
  const hasChecks = changes.some(change => change.checks !== undefined) || recorded.length > 0;
  const output = delivery?.output;
  return <div className="work-result">
    {delivery !== undefined && output !== undefined && <Suspense fallback={<span>Loading files…</span>}>
      <DeliveredFilesCard key={output.outputRevision} delivery={delivery} {...fileNavigation(results, output, "list")} />
    </Suspense>}
    {expectsOutput && links === undefined && <span>Files for this submission are unavailable here.</span>}
    {linked.map(value => <Citation key={value} value={value} results={results} />)}
    {report !== undefined && report.files.length > 0 && <details>
      <summary>Files cited by the owner ({report.files.length})</summary>
      {report.files.map(file => <div key={file.referenceId}><ReportFile path={file.path} delivery={links} results={results} /></div>)}
    </details>}
    {report !== undefined && report.checks.length > 0 && <div className="work-result__group">
      <strong>Checks reported by the owner</strong>
      {report.checks.map(check => <OwnerCheck key={check.referenceId} check={check} task={task} report={report} delivery={links} results={results} />)}
    </div>}
    {recorded.length > 0 && <div className="work-result__group"><strong>Recorded Task checks</strong>
      {recorded.map(({ check, evidence }) => <details key={check.key}>
        <summary>{check.key} · {check.state.toLowerCase().replaceAll("_", " ")}</summary>
        {check.verifierKind.replaceAll("_", " ")} · version {check.version}
        {evidence.map(entry => <div key={entry.id}>{entry.outcome} · <Citation value={entry.id} results={results} /></div>)}
      </details>)}
    </div>}
    {!hasChecks && <span>{report?.checks.length ? "Orchestra has no separate check record for this submission."
      : "No recorded checks for this submission."}</span>}
    {olderEvidence && <span>Earlier checks are outdated for this submission.</span>}
    {changes.map(change => <div key={change.candidateId} className="work-result__group">
      <strong>Local merge and project checks · {change.commitSha.slice(0, 8)}</strong>
      {(change.laterMerges ?? 0) > 0 && <span>A newer result was merged. These checks cover the earlier commit only.</span>}
      <Suspense fallback={<span>Loading changes…</span>}>
        <GitChangesCard projectId={results.projectId} change={change} taskKey={task.key} taskTitle={task.title}
          authorName={teamAgentLabel(results.agents, change.agentId) ?? change.agentId} onReview={results.onReview}
          {...(client === undefined ? {} : { client })} />
      </Suspense>
    </div>)}
    {expectsGit && changes.length === 0 && <span>Local merge unconfirmed{report?.repositoryChanges?.commitSha &&
      <> · reported commit <code>{report.repositoryChanges.commitSha.slice(0, 8)}</code></>}</span>}
    {(expectsGit || changes.length > 0) && <div className="work-result__release">
      <span>Push · unconfirmed</span><span>Deployment · unconfirmed</span>
    </div>}
    {results.truncated && <span>Only recent change and file records are available here.</span>}
    {citations.length > 0 && <details>
      <summary>Submission references ({citations.length})</summary>
      <ul>{citations.map(value => <li key={value}><code>{value}</code></li>)}</ul>
    </details>}
  </div>;
}
