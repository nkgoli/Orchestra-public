/** ADR-354/P10RESEARCH-01: one research run under the human's /research message. The service authors the status, counts, best result and which controls apply; run text is agent-written project data shown as plain text, never followed or fetched. */
import { useEffect, useId, useRef, useState } from "react";
import type {
  ResearchJournalEntryView, ResearchJournalPageView, ResearchRunAction, ResearchRunCardView, ResearchRunControls, ResearchRunLimits,
} from "../core/research-run.js";
import { formatCommittedInstant } from "./committed-instant.js";
import "./research-run-card.css";

const METHOD: Record<ResearchRunCardView["method"], string> = { sources: "Sources", experiments: "Experiments", both: "Sources and experiments" };
const PAUSED: Record<NonNullable<ResearchRunCardView["pauseReason"]>, string> = {
  human: "Paused by you", timeLimit: "Paused at the time limit", attemptLimit: "Paused at the attempt limit",
};
const STATUS: Record<ResearchRunCardView["status"], string> = {
  starting: "Starting", running: "Running", finishing: "Finishing", paused: "Paused", submitted: "Submitted", done: "Done", stopped: "Stopped",
};
const STANDING: Record<NonNullable<ResearchJournalEntryView["standing"]>, string> = {
  source: "From a source", inference: "Inference", contradiction: "Contradiction", unresolved: "Unresolved",
};
const INSPECTION = { read: "read", snippet: "snippet only", failed: "could not be read" } as const;
const NOTE: Record<NonNullable<ResearchJournalEntryView["noteKind"]>, string> = {
  hypothesis: "Hypothesis", rejected: "Rejected", decision: "Decision", stopping: "Why stop",
};
const COMPARISON: Record<NonNullable<ResearchJournalEntryView["comparison"]>, string> = {
  baseline: "baseline", improved: "improved", notImproved: "no improvement", ineligible: "not ranked",
};
const INELIGIBLE: Record<NonNullable<ResearchJournalEntryView["ineligible"]>, string> = {
  outcome: "not a valid result", repeats: "fewer values than its repeats", overtime: "over the attempt time", series: "an earlier evaluator",
};
const OUTCOME: Record<NonNullable<ResearchJournalEntryView["outcome"]>, string> = {
  valid: "valid", invalid: "invalid", crashed: "crashed", timedOut: "timed out", interrupted: "interrupted",
};
const CONTROL: Record<NonNullable<ResearchJournalEntryView["action"]>, string> = {
  started: "Started", paused: "Paused", resumed: "Resumed", finishRequested: "Asked to finish", stopped: "Stopped",
};
const REFUSAL: Readonly<Record<string, string>> = {
  RESEARCH_RUN_NOT_ACTIVE: "This run has already ended.",
  RESEARCH_LIMIT_STILL_REACHED: "Raise the limit the run reached, then resume.",
  RESEARCH_LIMITS_INVALID: "Use whole numbers: 5 to 1440 minutes and 1 to 500 attempts.",
  RESEARCH_FINISH_ALREADY_REQUESTED: "You already asked this run to finish.",
  MANAGED_LIFECYCLE_PROJECT_INACTIVE: "Resume the project first.",
};

/** A measured value as people read it. */
const number = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 3 });

/** The card for one run, with its controls and its journal on request. */
export function ResearchRunCard({ run, controls, disabled = false }: {
  readonly run: ResearchRunCardView;
  readonly controls?: ResearchRunControls;
  readonly disabled?: boolean;
}) {
  const journalId = useId();
  // Local answers belong to the card version they were given for; a new projection replaces them.
  const key = `${run.workItemId}\0${run.runVersion}\0${run.status}`;
  const [local, setLocal] = useState<{ readonly key: string; readonly pending?: ResearchRunAction; readonly sent?: ResearchRunAction;
    readonly error?: string; readonly confirmStop?: boolean; readonly raise?: boolean }>();
  const state = local?.key === key ? local : undefined;
  // The suggested higher limits follow the card version, so a second pause at a limit suggests more again.
  const [raised, setRaised] = useState<{ readonly key: string; readonly minutes: string; readonly attempts: string }>();
  const { minutes, attempts } = raised?.key === key ? raised
    : { minutes: String(Math.min(1440, run.minutes.limit * 2)), attempts: String(Math.min(500, run.attempts.limit * 2)) };
  const [open, setOpen] = useState(false);
  const journal = useJournal(run, controls, open);
  const settled = run.status === "submitted" || run.status === "done" || run.status === "stopped";
  const busy = disabled || controls === undefined || state?.pending !== undefined || state?.sent !== undefined;
  const raiseMinutes = run.pauseReason === "timeLimit" || state?.raise === true;
  const raiseAttempts = run.pauseReason === "attemptLimit" || state?.raise === true;

  /** Send one control and keep its answer on this card version until the projection moves on. */
  const send = async (action: ResearchRunAction, limits?: ResearchRunLimits) => {
    if (controls === undefined) return;
    setLocal({ key, pending: action });
    try {
      await controls.control(run.workItemId, action, limits);
      setLocal({ key, sent: action });
    } catch (error: unknown) {
      const code = error instanceof Error ? error.message : "";
      setLocal({ key, error: REFUSAL[code] ?? "Orchestra could not apply that. Try again.", raise: code === "RESEARCH_LIMIT_STILL_REACHED" });
    }
  };

  /** Resume with any limits the human raised. */
  const resume = () => {
    const limits: { maxMinutes?: number; maxAttempts?: number } = {};
    if (raiseMinutes) limits.maxMinutes = Number(minutes);
    if (raiseAttempts) limits.maxAttempts = Number(attempts);
    void send("resume", limits);
  };

  return <article className="research-run-card" aria-label={`Research run: ${run.title}`}>
    <header>
      <strong>Research · {METHOD[run.method]}</strong>
      <span className="research-run-card__status" data-status={run.status}>
        {run.status === "paused" && run.pauseReason !== undefined ? PAUSED[run.pauseReason] : STATUS[run.status]}
      </span>
    </header>
    <p className="research-run-card__objective">{run.objective}</p>
    <p className="research-run-card__meta">
      {run.owner?.label ?? "Subagent starting"}{run.currentAction === undefined ? "" : ` · ${run.currentAction}`}
    </p>
    {run.latestFinding !== undefined && <p className="research-run-card__finding">
      <span>{STANDING[run.latestFinding.standing]}</span> {run.latestFinding.claim}
      {run.latestFinding.sources > 0 && <small> · {run.latestFinding.sources === 1 ? "1 source" : `${run.latestFinding.sources} sources`}</small>}
    </p>}
    {run.best !== undefined && <p className="research-run-card__best" title={`${run.best.direction === "higher" ? "Higher" : "Lower"} is better`}>
      Best {run.best.metric}: <strong>{number(run.best.value)}{run.best.units === undefined ? "" : ` ${run.best.units}`}</strong>
      {run.best.baseline !== undefined && run.best.baseline !== run.best.value && <> (baseline {number(run.best.baseline)})</>}
      {" "}· attempt #{run.best.attempt}{run.best.revision === undefined ? "" : <> · <code>{run.best.revision}</code></>}
    </p>}
    <ul className="research-run-card__usage" aria-label="Limits and progress">
      {run.method !== "sources" && <li>Attempts {run.attempts.used}/{run.attempts.limit}</li>}
      <li>Minutes {run.minutes.used}/{run.minutes.limit}</li>
      <li>{run.findings === 1 ? "1 finding" : `${run.findings} findings`}</li>
      {run.questions.open > 0 && <li>{run.questions.open} open {run.questions.open === 1 ? "question" : "questions"}</li>}
    </ul>
    {!settled && (raiseMinutes || raiseAttempts) && run.controls.resume && <div className="research-run-card__raise">
      {raiseMinutes && <label>New time limit (minutes)
        <input type="number" inputMode="numeric" min={5} max={1440} step={1} value={minutes} disabled={busy} onChange={(event) => setRaised({ key, minutes: event.target.value, attempts })} /></label>}
      {raiseAttempts && <label>New attempt limit
        <input type="number" inputMode="numeric" min={1} max={500} step={1} value={attempts} disabled={busy} onChange={(event) => setRaised({ key, minutes, attempts: event.target.value })} /></label>}
    </div>}
    {state?.error !== undefined && <p className="research-run-card__error" role="alert">{state.error}</p>}
    {state?.confirmStop === true ? <footer className="research-run-card__confirm">
      <span>Stop the run and cancel its Task? Its journal and commits stay.</span>
      <button type="button" className="research-run-card__danger" disabled={busy} onClick={() => void send("stop")}>Stop run</button>
      <button type="button" disabled={busy} onClick={() => setLocal(undefined)}>Keep running</button>
    </footer> : <footer>
      {run.controls.pause && <button type="button" disabled={busy} onClick={() => void send("pause")}>{state?.pending === "pause" ? "Pausing…" : "Pause"}</button>}
      {run.controls.resume && <button type="button" disabled={busy} onClick={resume}>{state?.pending === "resume" ? "Resuming…" : "Resume"}</button>}
      {run.controls.finish && <button type="button" disabled={busy} title="Start no new attempts and submit the current findings"
        onClick={() => void send("finish")}>{state?.pending === "finish" ? "Asking…" : "Finish"}</button>}
      {run.controls.stop && <button type="button" disabled={busy} onClick={() => setLocal({ key, confirmStop: true })}>Stop</button>}
      {state?.sent !== undefined && <span role="status">{state.sent === "pause" ? "Pausing…" : state.sent === "stop" ? "Stopping…" : "Sent."}</span>}
      <button type="button" className="research-run-card__toggle" aria-expanded={open} aria-controls={journalId}
        disabled={controls === undefined} onClick={() => setOpen((value) => !value)}>
        {open ? "Hide journal" : run.steps === 1 ? "Journal · 1 step" : `Journal · ${run.steps} steps`}
      </button>
    </footer>}
    <section id={journalId} className="research-run-card__journal" hidden={!open} aria-label="Research journal">
      {open && <JournalView journal={journal} />}
    </section>
  </article>;
}

interface JournalState {
  readonly page?: ResearchJournalPageView;
  readonly entries: readonly ResearchJournalEntryView[];
  readonly loading: boolean;
  readonly failed: boolean;
  readonly more: () => void;
  readonly retry: () => void;
}

/** Read the journal oldest first while it is open; at the end of the journal, read what the run adds as it moves. */
function useJournal(run: ResearchRunCardView, controls: ResearchRunControls | undefined, open: boolean): JournalState {
  const [loaded, setLoaded] = useState<{ readonly workItemId: string; readonly page?: ResearchJournalPageView;
    readonly entries: readonly ResearchJournalEntryView[]; readonly failed?: { readonly after?: number } }>();
  // A read from the beginning has no `after`.
  const [request, setRequest] = useState<{ readonly after?: number }>();
  const tailFor = useRef(-1);
  const current = loaded?.workItemId === run.workItemId ? loaded : undefined;

  useEffect(() => {
    if (!open || controls === undefined || request !== undefined || current?.failed !== undefined) return;
    if (current === undefined) { setRequest({}); return; }
    const page = current.page;
    if (page !== undefined && page.nextAfter === undefined && run.runVersion > page.runVersion && tailFor.current < run.runVersion) {
      tailFor.current = run.runVersion;
      const last = current.entries.at(-1)?.step;
      setRequest(last === undefined ? {} : { after: last });
    }
  }, [open, controls, request, current, run.runVersion]);

  useEffect(() => {
    if (request === undefined || controls === undefined) return;
    const abort = new AbortController();
    const { after } = request;
    void controls.journal(run.workItemId, after, abort.signal).then((page) => {
      if (abort.signal.aborted) return;
      setLoaded((prior) => {
        const kept = after === undefined || prior?.workItemId !== run.workItemId ? [] : prior.entries.filter(({ step }) => step <= after);
        return { workItemId: run.workItemId, page, entries: [...kept, ...page.entries] };
      });
      setRequest(undefined);
    }).catch(() => {
      if (abort.signal.aborted) return;
      setLoaded((prior) => {
        const same = prior?.workItemId === run.workItemId ? prior : undefined;
        return { workItemId: run.workItemId, entries: same?.entries ?? [], ...(same?.page === undefined ? {} : { page: same.page }),
          failed: after === undefined ? {} : { after } };
      });
      setRequest(undefined);
    });
    return () => abort.abort();
  }, [request, controls, run.workItemId]);

  return {
    ...(current?.page === undefined ? {} : { page: current.page }),
    entries: current?.entries ?? [],
    loading: request !== undefined,
    failed: current?.failed !== undefined,
    more: () => {
      const after = current?.page?.nextAfter;
      if (after !== undefined && request === undefined) setRequest({ after });
    },
    retry: () => {
      const failed = current?.failed;
      if (failed === undefined || request !== undefined) return;
      setLoaded((prior) => prior === undefined ? prior : { workItemId: prior.workItemId, entries: prior.entries, ...(prior.page === undefined ? {} : { page: prior.page }) });
      setRequest(failed);
    },
  };
}

/** The brief, the evaluator, the coverage questions and the steps loaded so far. */
function JournalView({ journal }: { readonly journal: JournalState }) {
  const { page, entries } = journal;
  return <>
    {page?.brief !== undefined && <div className="research-run-card__brief">
      <h4>Brief</h4>
      <p>{page.brief.question}</p>
      {page.brief.successCriteria.length > 0 && <ul>{page.brief.successCriteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul>}
    </div>}
    {page?.evaluator !== undefined && <div className="research-run-card__evaluator">
      <h4>Evaluator {page.evaluator.series}</h4>
      <p>{page.evaluator.metric}{page.evaluator.units === undefined ? "" : ` (${page.evaluator.units})`}, {page.evaluator.direction} is better ·
        version <code>{page.evaluator.evaluatorVersion}</code> · {page.evaluator.repeats === 1 ? "1 run" : `${page.evaluator.repeats} runs`} per attempt ·
        tolerance {number(page.evaluator.tolerance)} · up to {page.evaluator.attemptMinutes} min</p>
    </div>}
    {page !== undefined && page.questions.length > 0 && <div className="research-run-card__questions">
      <h4>Questions</h4>
      <ul>{page.questions.map((question) => <li key={question.id} data-status={question.status}>
        <span>{question.status}</span> {question.text}
      </li>)}</ul>
    </div>}
    {entries.length > 0 && <ol className="research-run-card__steps">
      {entries.map((entry) => <li key={entry.step} data-kind={entry.kind}>
        <small>#{entry.step} · {formatCommittedInstant(entry.at)} · {entry.by === "agent" ? "Subagent" : entry.by === "human" ? "You" : "Orchestra"}</small>
        <JournalEntry entry={entry} />
      </li>)}
    </ol>}
    {journal.loading && <p role="status">Loading the journal…</p>}
    {journal.failed && <p className="research-run-card__error" role="alert">The journal could not be loaded.{" "}
      <button type="button" className="research-run-card__more" onClick={journal.retry}>Try again</button></p>}
    {!journal.loading && page?.nextAfter !== undefined && <button type="button" className="research-run-card__more" onClick={journal.more}>
      Load more ({page.total - entries.length} more {page.total - entries.length === 1 ? "step" : "steps"})
    </button>}
    {!journal.loading && page !== undefined && entries.length === 0 && <p>No steps recorded yet.</p>}
  </>;
}

/** One journal entry in words; sources are listed as text and never opened. */
function JournalEntry({ entry }: { readonly entry: ResearchJournalEntryView }) {
  switch (entry.kind) {
    case "control": return <p>{entry.action === undefined ? "Control" : CONTROL[entry.action]}
      {entry.reason !== undefined && entry.action === "paused" ? ` (${PAUSED[entry.reason].replace("Paused ", "")})` : ""}
      {entry.action === "resumed" && entry.maxMinutes !== undefined ? ` · limits ${entry.maxMinutes} min, ${entry.maxAttempts ?? "–"} attempts` : ""}</p>;
    case "brief": return <p>Brief {entry.version}: {entry.question}</p>;
    case "evaluator": return <>
      <p>Evaluator {entry.series}: {entry.metric}{entry.units === undefined ? "" : ` (${entry.units})`}, {entry.direction} is better</p>
      {entry.command !== undefined && <code className="research-run-card__command">{entry.command}</code>}
    </>;
    case "attempt": return <p>Attempt ({entry.role}): {entry.hypothesis}
      {entry.revision !== undefined && <> · <code>{entry.revision}</code></>}{entry.parent !== undefined ? ` from #${entry.parent}` : ""}</p>;
    case "result": return <>
      <p>Result of #{entry.attempt}: {entry.outcome === undefined ? "" : OUTCOME[entry.outcome]}
        {entry.value !== undefined && <> · <strong>{number(entry.value)}</strong></>}
        {entry.comparison !== undefined && ` · ${COMPARISON[entry.comparison]}`}
        {entry.ineligible !== undefined && ` (${INELIGIBLE[entry.ineligible]})`}</p>
      {entry.values !== undefined && entry.values.length > 1 && <small>Runs: {entry.values.map(number).join(", ")}</small>}
      {entry.notes !== undefined && <p className="research-run-card__note">{entry.notes}</p>}
      {entry.artifacts !== undefined && entry.artifacts.length > 0 && <small>Evaluation: {entry.artifacts.join(", ")}</small>}
    </>;
    case "finding": return <>
      <p><span className="research-run-card__standing">{entry.standing === undefined ? "Finding" : STANDING[entry.standing]}</span> {entry.claim}
        {entry.confidence !== undefined ? ` · ${entry.confidence} confidence` : ""}</p>
      {entry.sources !== undefined && entry.sources.length > 0 && <ul className="research-run-card__sources">
        {entry.sources.map((source, index) => <li key={index}>{source.title} — <span className="research-run-card__ref">{source.ref}</span>
          {source.locator === undefined ? "" : `, ${source.locator}`} ({INSPECTION[source.inspection]})</li>)}
      </ul>}
      {entry.limitations !== undefined && <p className="research-run-card__note">Limits: {entry.limitations}</p>}
    </>;
    case "question": return <p>Question {entry.id}: {entry.text} · {entry.status}</p>;
    case "note": return <p>{entry.noteKind === undefined ? "Note" : NOTE[entry.noteKind]}: {entry.text}</p>;
  }
}
