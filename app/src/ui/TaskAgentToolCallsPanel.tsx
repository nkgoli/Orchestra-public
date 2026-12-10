/** ADR-346/P10TOOLCALLS-01: one Task's calls to the MCP servers and connectors its agent brought from its own settings. Names and outcomes only; the panel never counts calls itself. */
import { useEffect, useState } from "react";
import type { TaskAgentToolCallsView } from "@orchestra/schemas/wire/agent-tools";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";
import "./usage-telemetry.css";

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly view: TaskAgentToolCallsView }
  | { readonly status: "failed" };

/** Render the service-authored list of the Task's own-server calls. */
export function TaskAgentToolCallsPanel({ projectId, taskId, client }: {
  readonly projectId: string;
  readonly taskId: string;
  readonly client: TaskUsageClientPort;
}) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [round, setRound] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    if (client.loadAgentToolCalls === undefined) { setState({ status: "failed" }); return; }
    client.loadAgentToolCalls(projectId, taskId, controller.signal)
      .then((view) => setState({ status: "loaded", view }))
      .catch(() => { if (!controller.signal.aborted) setState({ status: "failed" }); });
    return () => controller.abort();
  }, [client, projectId, taskId, round]);

  return (
    <section className="usage-telemetry task-agent-tools" aria-labelledby={`task-agent-tools-${taskId}`}>
      <div className="work-hierarchy__continuity-heading">
        <div>
          <h3 id={`task-agent-tools-${taskId}`}>The agent&apos;s own tools</h3>
          <p>Calls to MCP servers and connectors the agent brought from its own settings, not Orchestra&apos;s.</p>
        </div>
        <button type="button" disabled={state.status === "loading"} onClick={() => setRound((value) => value + 1)}>Refresh</button>
      </div>
      {state.status === "loading" && <p className="work-hierarchy__continuity-state" role="status">Loading tool calls…</p>}
      {state.status === "failed" && <p className="work-hierarchy__continuity-state" role="alert">Tool calls could not be loaded.</p>}
      {state.status === "loaded" && state.view.calls.length === 0 &&
        <p className="work-hierarchy__continuity-state">No calls to the agent&apos;s own tools.</p>}
      {state.status === "loaded" && state.view.calls.length > 0 && (
        <table className="task-usage__turns task-agent-tools__calls">
          <thead><tr><th scope="col">Server</th><th scope="col">Tool</th><th scope="col">Calls</th><th scope="col">Latest</th></tr></thead>
          <tbody>{state.view.calls.map((call) => (
            <tr key={`${call.server}\0${call.tool}`} data-outcome={call.lastOutcome}>
              <td>{call.server}{call.blocked && <span className="task-agent-tools__blocked">Blocked</span>}</td>
              <td><code>{call.tool}</code></td>
              <td>{call.calls}{call.failed > 0 ? ` (${call.failed} failed)` : ""}</td>
              <td><time dateTime={call.lastAt} title={call.lastAt}>{outcomeLabel(call)}</time></td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {state.status === "loaded" && state.view.truncated &&
        <p className="work-hierarchy__continuity-state">Showing the most recent calls; this Task made more.</p>}
      {state.status === "loaded" && state.view.calls.some(({ blocked }) => blocked) &&
        <p className="work-hierarchy__continuity-state">Blocked servers are switched off for agents that start after the block.</p>}
    </section>
  );
}

/** The latest call's outcome in words; a known reason code stays beside it. */
function outcomeLabel(call: TaskAgentToolCallsView["calls"][number]): string {
  if (call.lastOutcome === "running") return "running";
  if (call.lastOutcome === "succeeded") return "succeeded";
  return call.lastReasonCode === undefined ? "failed" : `failed (${call.lastReasonCode})`;
}
