/** ADR-348: one quiet line above the message box while the Agent works; its recent steps open on request. */
import { useId, useState } from "react";
import type { ManagerCommunicationProjection } from "@orchestra/schemas/wire";
import type { AgentActivityEntry, AgentLiveStreamEntry } from "../core/agent-activity.js";
import { ConversationMarkdown } from "./ConversationMarkdown.js";
import { CopyTextButton } from "./CopyTextButton.js";

const ACTIVE_STATUSES = new Set<AgentActivityEntry["status"]>([
  "responding", "working", "checking", "recovering",
]);

/** Keep only public runtime entries from the active Manager turn or assigned Task. */
export function currentManagerExecution(
  manager: AgentActivityEntry | undefined,
  communication: ManagerCommunicationProjection | undefined,
): readonly AgentLiveStreamEntry[] {
  if (manager === undefined || !ACTIVE_STATUSES.has(manager.status)) return [];
  const taskId = (manager.status === "working" || manager.status === "checking" ||
    (manager.status === "recovering" && manager.activeTaskCount > 0))
    ? manager.control?.workItemId
    : undefined;
  // Historical runtime entries never make an ended conversation turn look active.
  if (communication?.state !== "responding" && taskId === undefined) return [];
  const turnStartedAt = communication?.state === "responding"
    ? communication.observedAt
    : undefined;
  const current = (manager.liveStream ?? []).filter((entry) =>
    entry.source === "runtime" &&
    (entry.kind === "publicCommentary" || entry.kind === "assistantVisible" ||
      entry.kind === "toolActivity" || entry.kind === "runtimeStatus") &&
    (turnStartedAt !== undefined
      ? entry.committedAt >= turnStartedAt
      : taskId !== undefined && entry.workItemId === taskId),
  );
  // Keep the last bounded activity window without cutting a service-defined tool group.
  const start = Math.max(0, current.length - 20);
  const groupId = current[start]?.toolGroupId;
  const groupStart = groupId === undefined || current[start]?.toolGroup !== undefined
    ? start
    : current.findIndex((entry) => entry.streamId === groupId);
  return current.slice(groupStart < 0 ? start : groupStart);
}

/** The first line of a public step as plain text, without Markdown markers. */
export function plainStep(text: string): string {
  const line = text.split(/\r?\n/u).map((part) => part.trim()).find((part) => part.length > 0) ?? "";
  return line
    .replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)/u, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\*\*|__|`/gu, "")
    .trim();
}

/** The running step, else the newest public step, else what the Agent is doing. */
export function agentProgressStep(entries: readonly AgentLiveStreamEntry[], fallback: string): string {
  let latest: AgentLiveStreamEntry | undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === "toolActivity" && (entry.status === "working" || (entry.toolGroup?.runningCount ?? 0) > 0)) {
      latest = entry;
      break;
    }
    latest ??= entry;
  }
  const text = latest === undefined ? "" : plainStep(latest.toolGroup?.summary || latest.body || "");
  return text.length > 0 ? text : fallback;
}

/** ADR-408: the human's Pause on the Agent's work: Pause while it runs, Retry pause while a pause takes effect. */
export interface AgentProgressHold {
  readonly state: "running" | "pausing";
  /** A command is on its way, or the hold is not the human's to change here. */
  readonly busy: boolean;
  readonly failure: boolean;
  readonly onChange: () => void;
}

/** Show who is working and their current step; the bounded steps list stays one click away. */
export function AgentProgressLine({
  agentName,
  entries,
  fallback,
  recovering = false,
  waitingForApproval = false,
  activity,
  since,
  taskTitle,
  onOpenActivity,
  hold,
}: {
  readonly agentName: string;
  /** The current turn's or Task's public entries, in the service's order. */
  readonly entries: readonly AgentLiveStreamEntry[];
  /** What the line says before the Agent reports a step. */
  readonly fallback: string;
  readonly recovering?: boolean;
  readonly waitingForApproval?: boolean;
  /** The service-authored purpose of this live turn, independent of its latest tool step. */
  readonly activity?: ManagerCommunicationProjection["activity"];
  /** When the reply started, as the service observed it. */
  readonly since?: string;
  /** Keep the assigned outcome visible when the line shows an individual tool or note. */
  readonly taskTitle?: string;
  readonly onOpenActivity?: () => void;
  /** ADR-408: Pause at the end of the line, where the human sees the work it stops. */
  readonly hold?: AgentProgressHold | undefined;
}) {
  const [open, setOpen] = useState(false);
  const stepsId = useId();
  const reviewing = !waitingForApproval && activity === "reviewingCompletedWork";
  const step = waitingForApproval ? "Waiting for approval" : agentProgressStep(entries, reviewing ? "Reviewing completed work" : fallback);
  // A tool group shows once, as its summary row.
  const rows = entries.filter((entry) => entry.toolGroupId === undefined || entry.toolGroup !== undefined);
  const expanded = open && rows.length > 0;
  return (
    <section className="chat-progress" aria-label={`${agentName} progress`}>
      {expanded && (
        <div className="chat-progress__steps" id={stepsId}>
          <header>
            <span>Recent steps{since !== undefined &&
              ` · since ${new Date(since).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`}</span>
            {onOpenActivity !== undefined && <button type="button" onClick={onOpenActivity}>Open full activity</button>}
          </header>
          <ol aria-label={`${agentName}'s recent steps`}>
            {rows.map((entry) => <AgentProgressRow key={entry.streamId} entry={entry} />)}
          </ol>
        </div>
      )}
      <div className="chat-progress__line">
        {!waitingForApproval && <span className="chat-progress__spinner" aria-hidden="true" />}
        <span id="manager-communication-status" className="sr-only" role="status" aria-live="polite">
          {`${agentName} is ${waitingForApproval ? "waiting for approval" : reviewing ? "reviewing completed work" : recovering ? "recovering" : "working"}`}
        </span>
        <strong className="chat-progress__agent">{agentName}</strong>
        <span key={step} className="chat-progress__step" title={step}>{step}</span>
        {rows.length > 0 ? (
          <button type="button" className="chat-progress__toggle" aria-expanded={expanded}
            {...(expanded ? { "aria-controls": stepsId } : {})} onClick={() => setOpen(!expanded)}>
            {expanded ? "Hide steps" : "Show steps"}
          </button>
        ) : onOpenActivity !== undefined && (
          <button type="button" className="chat-progress__link" onClick={onOpenActivity}>Open activity</button>
        )}
        {hold !== undefined && <AgentPauseControl agentName={agentName} hold={hold} />}
      </div>
      {reviewing && entries.length > 0 && <small className="chat-progress__task">Reviewing completed work</small>}
      {!waitingForApproval && taskTitle !== undefined && entries.length > 0 && <small className="chat-progress__task">Working on {taskTitle}</small>}
      {hold?.failure === true && <small className="chat-progress__hold-failure" role="alert">The pause could not be sent. Try again.</small>}
    </section>
  );
}

/** ADR-408: the human's Pause at the end of a line about the Agent's work, or Pausing and Retry pause while it takes effect. */
export function AgentPauseControl({ agentName, hold }: { readonly agentName: string; readonly hold: AgentProgressHold }) {
  return <span className="chat-progress__hold-controls">
    {hold.state === "pausing" ? <>
      <span className="chat-progress__pausing">Pausing</span>
      <button type="button" className="chat-progress__hold" disabled={hold.busy} onClick={hold.onChange}>Retry pause</button>
    </> : (
      <button type="button" className="chat-progress__hold" aria-label={`Pause ${agentName}`} disabled={hold.busy}
        title={`Stop ${agentName}'s current step and hold its work until you resume`} onClick={hold.onChange}>
        {hold.busy ? "Pausing…" : "Pause"}
      </button>
    )}
  </span>;
}

/**
 * ADR-408: a paused Agent says so where its progress line was, with Resume at the end. While a pause takes effect with no
 * step showing, it says the Agent is pausing.
 */
export function AgentHoldLine({ agentName, state, busy, failure, onChange }: {
  readonly agentName: string;
  readonly state: "pausing" | "paused";
  /** A command is on its way, or the hold is not the human's to change here. */
  readonly busy: boolean;
  readonly failure: boolean;
  readonly onChange: () => void;
}) {
  const paused = state === "paused";
  return (
    <section className="chat-progress chat-progress--held" aria-label={`${agentName} is ${state}`}>
      <div className="chat-progress__line">
        <span className={paused ? "chat-progress__paused-mark" : "chat-progress__spinner"} aria-hidden="true" />
        <span id="manager-communication-status" className="sr-only" role="status" aria-live="polite">{`${agentName} is ${state}`}</span>
        <strong className="chat-progress__agent">{agentName}</strong>
        <span className="chat-progress__step">{paused ? "is paused. Your messages wait until you resume." : "is pausing. Its current step is stopping."}</span>
        {paused
          ? <button type="button" className="chat-progress__resume" aria-label={`Resume ${agentName}`} disabled={busy} onClick={onChange}>
            {busy ? "Resuming…" : "Resume"}
          </button>
          : <button type="button" className="chat-progress__hold" disabled={busy} onClick={onChange}>Retry pause</button>}
      </div>
      {failure && <small className="chat-progress__hold-failure" role="alert">
        {paused ? "Resume could not be sent. Try again." : "The pause could not be sent. Try again."}
      </small>}
    </section>
  );
}

/** One public step: a tool with its outcome, a note, or the Agent's visible output. */
function AgentProgressRow({ entry }: { readonly entry: AgentLiveStreamEntry }) {
  if (entry.kind === "toolActivity") {
    const group = entry.toolGroup;
    const state = group === undefined
      ? entry.status ?? "succeeded"
      : group.runningCount > 0 ? "working" : group.failedCount > 0 ? "failed" : "succeeded";
    return (
      <li className={`chat-progress__row chat-progress__row--${state}`}>
        <span className="chat-progress__mark" aria-hidden="true" />
        <span className="sr-only">{state === "working" ? "Running: " : state === "failed" ? "Failed: " : "Done: "}</span>
        <span className="chat-progress__row-text">{group?.summary ?? entry.body}</span>
        {group === undefined && entry.durationMs !== undefined &&
          <small className="chat-progress__duration">{stepDuration(entry.durationMs)}</small>}
      </li>
    );
  }
  if (entry.kind === "assistantVisible") {
    return (
      <li className="chat-progress__row chat-progress__row--output">
        <span className="chat-progress__mark" aria-hidden="true" />
        <div className="chat-progress__output">
          {entry.truncated && <small>Earlier output was omitted from this bounded view.</small>}
          <pre>{entry.body}</pre>
          <CopyTextButton text={entry.body} />
        </div>
      </li>
    );
  }
  return (
    <li className="chat-progress__row chat-progress__row--note">
      <span className="chat-progress__mark" aria-hidden="true" />
      {entry.kind === "runtimeStatus"
        ? <span className="chat-progress__row-text">{entry.body}</span>
        : <div className="chat-progress__row-text"><ConversationMarkdown source={entry.body} /></div>}
    </li>
  );
}

/** A tool's projected duration, short enough for the end of its row. */
function stepDuration(milliseconds: number): string {
  if (milliseconds < 1_000) return "<1s";
  const seconds = milliseconds / 1_000;
  if (seconds < 59.5) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}
