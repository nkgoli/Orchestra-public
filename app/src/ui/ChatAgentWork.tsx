/** UI-120/165: keep concurrent Task owners visible in the message box; the whole list opens on request (P10COMPOSER-01). */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { AgentExecutionControls } from "./AgentExecutionControls.js";
import { useEffect, useId, useRef, useState } from "react";
import type { AgentActivityProjection, AgentActivityTask } from "../core/agent-activity.js";
import { AgentFace } from "./FactoryWorkspaceShared.js";
import { formatCommittedInstant } from "./committed-instant.js";
import type { ProjectResetRequest } from "../core/project-reset.js";
import { permissionTool } from "./tool-permission-activity.js";
import { prerequisiteText, providerReset, TaskTime, taskLine, taskStatus, taskTone, WAIT_FOR, withProviderLabel } from "./task-execution.js";
import "./chat-agent-work.css";

type Row = { readonly entry: AgentActivityProjection["agents"][number]; readonly task: AgentActivityTask };

/** P10COMPOSER-01: the strip shows this many subagents and this many Task dots beside each; the list names every Task. */
const STRIP_OWNERS = 5;
const OWNER_DOTS = 6;

/**
 * A live approval appears first. Otherwise the strip names a blocker, question or running Task,
 * in the service's order. The list keeps the service's order.
 */
function spotlight(rows: readonly Row[]): Row {
  return rows.find(({ task }) => permissionTool(task))
    ?? rows.find(({ task }) => taskTone(task) === "blocked") ?? rows.find(({ task }) => taskTone(task) === "asked")
    ?? rows.find(({ task }) => taskTone(task) === "working") ?? rows[0]!;
}

/** ADR-356: the human hands a subagent's Task to the Agent; the row goes once the service reports the new owner. */
function AgentTakeoverButton({ onHandOver }: { readonly onHandOver: () => Promise<boolean> }) {
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle");
  const handOver = async (): Promise<void> => {
    setState("sending");
    setState(await onHandOver().catch(() => false) ? "idle" : "failed");
  };
  return <>
    <button type="button" disabled={state === "sending"} onClick={() => void handOver()}>
      {state === "sending" ? "Handing over…" : "Let the Agent take over"}
    </button>
    {state === "failed" && <p role="alert">It could not be handed over. Try again.</p>}
  </>;
}

/**
 * ADR-373: one button, confirmed once, restarts the stuck work with fresh subagents; the service decides what
 * is stuck.
 */
function ResetButton({ label, question, onReset }: { readonly label: string; readonly question: string; readonly onReset: () => Promise<boolean> }) {
  const [state, setState] = useState<"idle" | "confirm" | "sending" | "sent" | "failed">("idle");
  const reset = async (): Promise<void> => {
    setState("sending");
    setState(await onReset().catch(() => false) ? "sent" : "failed");
  };
  if (state === "confirm") {
    return <span className="chat-agent-work__reset" role="group" aria-label={label}>
      <span>{question}</span>
      <button type="button" onClick={() => void reset()}>{label}</button>
      <button type="button" onClick={() => setState("idle")}>Cancel</button>
    </span>;
  }
  return <>
    <button type="button" className="chat-agent-work__reset-button" disabled={state === "sending"} onClick={() => setState("confirm")}>
      {state === "sending" ? "Resetting…" : label}
    </button>
    {state === "sent" && <span role="status">Done. The Agent carries on from a note in the chat.</span>}
    {state === "failed" && <p role="alert">It could not be reset. Try again.</p>}
  </>;
}

/** Render the service's Task order and current-attempt activity; disclosure never starts work. */
export function ChatAgentWork({ projection, onSelectAgent, agentTakeover, onReset, bootstrap, projectId }: {
  readonly bootstrap?: ConnectionBootstrap | undefined; readonly projectId?: string | undefined;
  readonly projection: AgentActivityProjection;
  readonly onSelectAgent?: (agentId: string) => void;
  /** ADR-356: hands this Task to a fresh subagent of the Agent, where the service offers it. */
  readonly agentTakeover?: ((taskId: string) => (() => Promise<boolean>) | undefined) | undefined;
  /** ADR-373: Reset and retry: every stuck Task, or the one named, restarts with a fresh subagent. */
  readonly onReset?: ((request: ProjectResetRequest) => Promise<boolean>) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLButtonElement>(null);
  // Like the folder and mode menus, a press outside the strip and its list closes the list.
  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, [open]);
  const owners = projection.agents.filter((entry) => entry.responsibility === "consultant" && entry.tasks.length > 0);
  if (owners.length === 0) {
    // With no Tasks left the list closes, so the next work starts as one line again.
    if (open) setOpen(false);
    return null;
  }
  const rows = owners.flatMap((entry) => entry.tasks.map((task) => ({ entry, task: withProviderLabel(task, entry.agent) })));
  const shown = spotlight(rows);
  const shownLine = taskLine(shown.task) ?? shown.task.title;
  const close = (): void => { setOpen(false); strip.current?.focus(); };
  return <div ref={root} className="chat-agent-work" data-open={open} onBlur={event => {
    if (open && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={(event) => {
    if (event.key === "Escape" && open) { event.stopPropagation(); close(); }
  }}>
    {/* Each Task's state is announced once when it changes, whether or not the list is open. */}
    <ul className="sr-only" aria-label="Agent work">
      {rows.map(({ entry, task }) => <li key={`${entry.agent.id}:${task.id}`} role="status" aria-live="polite" aria-atomic="true">
        {`${entry.agent.name}: ${task.title} — ${taskStatus(task)}`}
      </li>)}
    </ul>
    <button ref={strip} type="button" className="chat-agent-work__strip" aria-expanded={open} aria-controls={open ? listId : undefined}
      title={`${shown.entry.agent.name}: ${taskStatus(shown.task)} — ${shownLine}`} onClick={() => setOpen(!open)}>
      {/* Each subagent's face, then one dot per Task it owns in the tone of that Task's state. */}
      <span className="chat-agent-work__owners" aria-hidden="true">
        {owners.slice(0, STRIP_OWNERS).map((entry) => <span key={entry.agent.id} className="chat-agent-work__owner"
          title={[entry.agent.name, ...entry.tasks.map((task) => `${taskStatus(withProviderLabel(task, entry.agent))} — ${task.title}`)].join("\n")}>
          <AgentFace agent={entry.agent} />
          <span className="chat-agent-work__dots">
            {entry.tasks.slice(0, OWNER_DOTS).map((task) => <span key={task.id} className="chat-agent-work__dot" data-tone={taskTone(task)} />)}
            {entry.tasks.length > OWNER_DOTS && <span className="chat-agent-work__more">+{entry.tasks.length - OWNER_DOTS}</span>}
          </span>
        </span>)}
        {owners.length > STRIP_OWNERS && <span className="chat-agent-work__more">+{owners.length - STRIP_OWNERS}</span>}
      </span>
      <span className="chat-agent-work__spotlight">
        {taskTone(shown.task) === "working" && <span className="chat-progress__spinner" aria-hidden="true" />}
        <strong>{shown.entry.agent.name}</strong>
        <span className="chat-agent-work__status" data-tone={taskTone(shown.task)}>{taskStatus(shown.task)}</span>
        <span className="chat-agent-work__spotlight-text">{shownLine}</span>
      </span>
      <TaskTime className="chat-agent-work__age" task={shown.task} />
      <span className="chat-agent-work__open">{open ? "Hide" : "All agents"}</span>
    </button>
    {open && <section id={listId} className="chat-agent-work__panel" aria-label="Current agent work">
      <header>
        <strong>Agent work<span className="chat-agent-work__counts">
          {owners.length} {owners.length === 1 ? "owner" : "owners"} · {rows.length} {rows.length === 1 ? "Task" : "Tasks"}
        </span></strong>
        {onReset !== undefined && !rows.some(row => row.task.signInRequired || row.task.usageLimit) && rows.some(row => !providerReset(row.task)) && <ResetButton label="Reset and retry" onReset={() => onReset({})}
          question="Stop what is stuck and start it again with fresh subagents?" />}
        <button type="button" className="chat-agent-work__close" aria-label="Close agent work" onClick={close}>×</button>
      </header>
      <ul className="chat-agent-work__list">
        {rows.map(({ entry, task }) => {
          const line = taskLine(task);
          const limited = !!task.signInRequired || !!task.usageLimit || providerReset(task) !== undefined;
          return <li key={`${entry.agent.id}:${task.id}`}
            className="chat-agent-work__row" data-execution={limited || permissionTool(task) ? "waiting" : task.execution ?? "assigned"} data-tone={taskTone(task)}>
            <AgentFace agent={entry.agent} />
            <div className="chat-agent-work__copy">
              <div className="chat-agent-work__identity">
                <strong>{entry.agent.name}</strong>
                <span className="chat-agent-work__status" data-attention={limited ? undefined : task.attention} data-tone={taskTone(task)}>
                  {taskTone(task) === "working" && <span className="chat-progress__spinner" aria-hidden="true" />}
                  {taskStatus(task)}
                </span>
              </div>
              <span className="chat-agent-work__task" title={task.title}>{task.title}</span>
              <TaskTime className="chat-agent-work__age" task={task} />
              {line !== undefined && <span className="chat-agent-work__step" title={line}>{line}</span>}
              <details className="chat-agent-work__details">
                <summary>Details</summary>
                <p>{task.title}</p>
                {(task.executionPhase !== undefined || (task.report === undefined && task.wait === undefined &&
                  (task.state === "VERIFYING" || task.state === "RESOLVED" || task.retry !== undefined))) && <p>{line}</p>}
                {task.execution === "running" && task.currentActivity !== undefined && <>
                  <p>{task.currentActivity.label}</p>
                  <small>Last activity <time dateTime={task.currentActivity.occurredAt}>
                    {formatCommittedInstant(task.currentActivity.occurredAt)}
                  </time></small>
                </>}
                {task.execution === "queued" && task.executionPhase === undefined && <p>Orchestra starts the turn when a subagent slot is free.</p>}
                {task.execution === undefined && task.wait !== undefined && <>
                  <p>{task.wait.reason}</p>
                  <small>{WAIT_FOR[task.wait.kind]}.</small>
                </>}
                {!limited && task.execution === undefined && task.report !== undefined && <>
                  <p>{task.report.summary}</p>
                  <small>{task.report.kind === "blocked" ? "Reported a blocker to the Agent" : "Asked the Agent"}{" "}
                    <time dateTime={task.report.reportedAt}>{formatCommittedInstant(task.report.reportedAt)}</time>.
                    {" "}The Agent decides what happens next; it asks you if it needs you.</small>
                </>}
                {task.execution === undefined && task.waitingFor !== undefined && <>
                  <p>Starts after:</p>
                  <ul className="chat-agent-work__prerequisites">
                    {task.waitingFor.map((prerequisite) => <li key={prerequisite.id}>{prerequisiteText(prerequisite)}</li>)}
                  </ul>
                </>}
                {task.execution === undefined && task.executionPhase === undefined && task.retry === undefined &&
                  task.wait === undefined && task.report === undefined && task.waitingFor === undefined &&
                  task.state !== "VERIFYING" && task.state !== "RESOLVED" && <p>Assigned, and not running yet.</p>}
                {bootstrap !== undefined && projectId !== undefined && task.state !== "VERIFYING" && task.state !== "RESOLVED" && <AgentExecutionControls
                  bootstrap={bootstrap} projectId={projectId} agentId={task.executionAgentId ?? entry.agent.id} name={`${entry.agent.name}: ${task.title}`} />}
                {onSelectAgent !== undefined && <button type="button"
                  onClick={() => onSelectAgent(entry.agent.id)}>
                  Open {entry.agent.name}&apos;s activity
                </button>}
                {!limited && ((handOver) => handOver === undefined ? null : <AgentTakeoverButton onHandOver={handOver} />)(agentTakeover?.(task.id))}
                {/* ADR-373: a result waiting for review is finished work, so only Tasks still working or waiting restart. */}
                {!limited && onReset !== undefined && task.state !== "VERIFYING" && task.state !== "RESOLVED" &&
                  <ResetButton label="Restart with a new subagent" onReset={() => onReset({ taskIds: [task.id] })}
                    question="Stop this Task and start it again with a fresh subagent?" />}
              </details>
            </div>
          </li>;
        })}
      </ul>
    </section>}
  </div>;
}
