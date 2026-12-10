/** UI-165/174: show the paired project's service-authored agent and Task progress. */
import type { RemoteChatAgentProgress, RemoteChatAgentProgressEntry, RemoteChatAgentProgressTask } from "@orchestra/schemas/wire/remote-chat";
import type { CSSProperties } from "react";
import { ConversationMarkdown } from "../ui/ConversationMarkdown.js";

const STATUS_LABELS: Readonly<Record<RemoteChatAgentProgressEntry["status"], string>> = {
  idle: "Idle", starting: "Starting", recovering: "Recovering", ready: "Ready", responding: "Responding",
  assigned: "Assigned", working: "Working", checking: "Checking", awaitingReview: "Awaiting review",
  attention: "Needs attention", failed: "Unavailable",
};
const TASK_STATE_LABELS: Readonly<Record<RemoteChatAgentProgressTask["state"], string>> = {
  READY: "Ready", CLAIMED: "Claimed", IN_PROGRESS: "In progress", VERIFYING: "Verifying", RESOLVED: "Resolved",
};
const TASK_ATTENTION_LABELS: Readonly<Record<RemoteChatAgentProgressTask["attention"], string>> = {
  NORMAL: "", NEEDS_INPUT: "Needs input", AT_RISK: "At risk", BLOCKED: "Blocked", STALE: "Stale", ESCALATED: "Escalated",
};

/** Expansion is presentation state; status, counts, content and ordering remain local-service truth. */
export function RemoteAgentProgress({ projection, stale }: {
  readonly projection: RemoteChatAgentProgress;
  readonly stale: boolean;
}) {
  return <section className="remote-chat__progress" aria-label="Agent progress">
    <details open>
      <summary><strong>Agents</strong><span>{projection.activeAgentCount} active agent profiles · {projection.rosterCount} agent profiles</span></summary>
      {stale && <p className="remote-chat__progress-stale" role="status">Last received progress · waiting for your computer.</p>}
      {projection.agents.length === 0 ? <p className="remote-chat__progress-empty">No agent activity is available yet.</p>
        : <ol className="remote-chat__agent-list">{projection.agents.map((agent) => <li key={agent.id}>
          <details className="remote-chat__agent">
            <summary>
              <span className="remote-chat__agent-dot" aria-hidden="true" style={{ "--agent-color": agent.color?.trim() ? agent.color : undefined } as CSSProperties} />
              <div className="remote-chat__agent-identity"><strong>{agent.name}</strong><span className="remote-chat__agent-state" data-status={agent.status}>{STATUS_LABELS[agent.status]}</span></div>
            </summary>
            <div className="remote-chat__agent-detail">
              <small className="remote-chat__agent-metadata">{agent.responsibility === "manager" ? "Agent" : "Subagent profile"}{agent.role ? ` · ${agent.role}` : ""} · {agent.activeTaskCount} active Tasks</small>
              <h2>Tasks</h2>
              {agent.tasks.length === 0 ? <p>No current Tasks.</p> : <ol className="remote-chat__agent-tasks">
                {agent.tasks.map((task) => <li key={task.id}>
                  <strong>{task.title}</strong><small>{task.key} · {TASK_STATE_LABELS[task.state]}
                    {task.execution && ` · ${task.execution === "running" ? "Running" : "Queued"}`}
                    {task.attention !== "NORMAL" && ` · ${TASK_ATTENTION_LABELS[task.attention]}`}</small>
                </li>)}
              </ol>}
              {(agent.narrative.length > 0 || (agent.liveStream?.length ?? 0) > 0) && <>
                <h2>Public activity</h2>
                <ol className="remote-chat__agent-notes">
                  {((agent.liveStream?.length ?? 0) === 0 ? agent.narrative : []).map((entry) => <li key={`note:${entry.narrativeId}`}>
                    <small>Work note{entry.workItemId && ` · Task ${agent.tasks.find((task) => task.id === entry.workItemId)?.key ?? entry.workItemId}`} · <time dateTime={entry.committedAt}>{entry.committedAt}</time></small>
                    <ConversationMarkdown source={entry.body} />
                  </li>)}
                  {agent.liveStream?.map((entry) => <li key={`activity:${entry.streamId}`}>
                    <small>{entry.kind === "toolActivity" ? "Tool activity" : entry.kind === "runtimeStatus" ? "Runtime" : "Live update"}
                      {entry.status && ` · ${entry.status}`}
                      {entry.workItemId && ` · Task ${agent.tasks.find((task) => task.id === entry.workItemId)?.key ?? entry.workItemId}`}
                      {entry.agentId && ` · ${entry.agentId}`} · <time dateTime={entry.committedAt}>{entry.committedAt}</time></small>
                    <ConversationMarkdown source={entry.body} />
                    {entry.truncated && <small>Update truncated · view it on your computer.</small>}
                  </li>)}
                </ol>
              </>}
              {(agent.narrativeTruncated || agent.liveStreamTruncated) && <small>Activity shortened · view full activity on your computer.</small>}
            </div>
          </details>
        </li>)}</ol>}
    </details>
  </section>;
}
