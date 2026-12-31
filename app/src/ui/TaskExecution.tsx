/** Task breakdowns load only on demand. The service owns measurement, coverage and overlap. */
import { useEffect, useId, useState } from "react";
import type { TaskExecutionView } from "@orchestra/schemas/wire/task-execution";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";
import { teamAgentLabel } from "../core/subagent.js";
import { timingInsights } from "./timing-insights.js";
import "./task-execution.css";

const modes = { analyze: "Analysis", implement: "Implementation", investigate: "Investigation" };
const outcomes = { started: "Start recorded", succeeded: "Finished", failed: "Failed", cancelled: "Cancelled" };

function time(ms?: number) {
  if (ms === undefined) return "Unmeasured";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(2))} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.floor(ms / 1000) % 60} s`;
}

interface Props {
  readonly projectId: string;
  readonly taskId: string;
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  readonly requested?: readonly string[] | undefined;
  readonly client?: TaskUsageClientPort | undefined;
}

export function TaskExecution({ projectId, taskId, agents, requested, client }: Props) {
  const [open, setOpen] = useState(false);
  const [revision, refresh] = useState(0);
  const id = useId();
  const name = (profile: string) => teamAgentLabel(agents, profile) ?? profile;
  return <>
    {!!requested?.length && <span>Requested helpers · {requested.map(name).join(", ")}</span>}
    {client?.loadExecution && <div className="task-execution">
      <button type="button" className="request-results__link" aria-expanded={open} aria-controls={id}
        onClick={() => setOpen(!open)}>{open ? "Hide timing and helpers" : "Timing and helpers"}</button>
      <div hidden={!open} id={id}>
        {open && <Breakdown key={JSON.stringify([projectId, taskId, revision])} projectId={projectId} taskId={taskId}
          client={client} agents={agents} onRefresh={() => refresh(value => value + 1)} />}
      </div>
    </div>}
  </>;
}

function Breakdown({ projectId, taskId, client, agents, onRefresh }: Props & { readonly onRefresh: () => void }) {
  const [data, setData] = useState<TaskExecutionView | "error">();
  useEffect(() => {
    const controller = new AbortController();
    client?.loadExecution?.(projectId, taskId, controller.signal).then(
      value => { if (!controller.signal.aborted) setData(value); },
      () => { if (!controller.signal.aborted) setData("error"); });
    return () => controller.abort();
  }, [projectId, taskId, client]);

  if (!data) return <span role="status">Loading measurements…</span>;
  if (data === "error") return <p role="alert">Couldn’t load measurements.{" "}
    <button className="request-results__link" type="button" onClick={onRefresh}>Retry</button></p>;
  const { turns, helpers, observedMs, preparationMs } = data;
  const { unknown, coverage, guidance } = timingInsights(turns);
  return <section className="task-execution__body" aria-label="Recorded Task activity">
    <header><strong>{observedMs === undefined ? "No timing recorded" : `${time(observedMs)} measured`}</strong>
      <button className="request-results__link" type="button" onClick={onRefresh}>Refresh</button></header>
    {observedMs !== undefined && <p>Overlapping work counts once. Gaps between measurements are excluded.</p>}
    <dl>
      <div><dt>Workspace preparation</dt><dd>{time(preparationMs)}</dd></div>
    </dl>
    {turns ? <>
      <strong>Owner · {turns.count} measured {turns.count === 1 ? "turn" : "turns"}</strong>
      <dl>
        {turns.outputMs === undefined || turns.reasoningMs === undefined
          ? <div><dt>Model activity</dt><dd>{time(turns.modelMs)}</dd></div> : <>
            <div><dt>Output stream</dt><dd>{time(turns.outputMs)}</dd></div>
            <div><dt>Reasoning stream</dt><dd>{time(turns.reasoningMs)}</dd></div>
          </>}
        <div><dt>Waiting for tools</dt><dd>{time(turns.toolWaitMs)}</dd></div>
        <div><dt>Waiting for permission</dt><dd>{time(turns.permissionWaitMs)}</dd></div>
        <div><dt>Waiting for provider</dt><dd>{time(turns.providerWaitMs)}</dd></div>
        {turns.firstActivityMs !== undefined && <div><dt>Waiting for first activity</dt><dd>{time(turns.firstActivityMs)}</dd></div>}
        <div><dt>Unclassified</dt><dd>{time(unknown)}</dd></div>
      </dl>
      {coverage && <p>{coverage}</p>}
      {guidance.map(note => <p key={note}>{note}</p>)}
    </> : <p>Owner turn timing unavailable.</p>}
    <strong>Observed helper turns{helpers.length > 0 && ` · ${helpers.length}`}</strong>
    {helpers.length ? <ul>{helpers.map((helper, index) => <li key={index}>
      <span>{teamAgentLabel(agents, helper.profileId) ?? helper.profileId} · {modes[helper.mode]}</span>
      <span>{outcomes[helper.outcome]}{helper.durationMs !== undefined && ` · ${time(helper.durationMs)}`}</span>
    </li>)}</ul> : <p>No helper starts recorded.</p>}
    <p>Only retained measurements are shown. A provider’s own helpers may be invisible to Orchestra.</p>
    {data.partial && <p role="status">Some measurements are unavailable or outside the current results.</p>}
  </section>;
}
