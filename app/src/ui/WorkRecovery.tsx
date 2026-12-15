/** Human-only controls for the exact Task in the current project. No per-row polling. */
import { useLayoutEffect, useRef, useState } from "react";
import { AgentExecutionControlClient } from "../client/agent-execution-control.js";
import type { AgentActivityTask } from "../core/agent-activity.js";
import type { HumanWaitDefault } from "../core/agent-question.js";
import type { ProjectResetRequest } from "../core/project-reset.js";
import { subagentProfileId, teamAgentLabel } from "../core/subagent.js";
import type { TaskTakeoverDecision } from "../core/task-takeover.js";
import type { WorkHierarchyItem } from "../core/work-hierarchy.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { ChatActionFlyout } from "./ChatActionFlyout.js";
import { FailedTaskRetry } from "./FailedTaskRetry.js";

export interface WorkRecoveryContext {
  readonly bootstrap: ConnectionBootstrap;
  readonly projectId: string;
  readonly projectRevision: number;
  readonly agentId?: string | undefined;
  readonly defaults?: readonly HumanWaitDefault[] | undefined;
  readonly onReset?: ((request: ProjectResetRequest) => Promise<boolean>) | undefined;
  readonly onTakeoverDecision?: ((decision: TaskTakeoverDecision) => Promise<boolean>) | undefined;
}

/** Load only on click, then resume exactly the displayed scope. Never turn a stale Resume into Pause. */
function ResumeExecution({ context, agentId, profile, name }: {
  readonly context: WorkRecoveryContext;
  readonly agentId: string;
  readonly profile: boolean;
  readonly name: string;
}) {
  const { bootstrap, projectId } = context;
  const [status, setStatus] = useState<"ready" | "pending" | "requested" | "changed" | "unknown">("ready");
  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    setStatus("ready");
    return () => { request.current?.abort(); request.current = undefined; };
  }, [bootstrap.instanceId, bootstrap.serviceBaseUrl, bootstrap.sessionAuthorization, projectId, agentId]);
  const resume = async () => {
    if (request.current !== undefined) return;
    const abort = new AbortController();
    request.current = abort;
    setStatus("pending");
    try {
      const client = new AgentExecutionControlClient(bootstrap);
      const hold = await client.load(projectId, agentId, abort.signal);
      if (abort.signal.aborted) return;
      if (!hold.paused || hold.state !== "paused" || hold.heldByProfile) {
        setStatus("changed");
        return;
      }
      // The receipt can be lost after the hold is cleared. Check the service before allowing another request.
      const next = await client.change(projectId, agentId, {
        action: "resume", expectedVersion: hold.version, idempotencyKey: crypto.randomUUID(),
      }, abort.signal).catch(error => {
        if (abort.signal.aborted) throw error;
        return client.load(projectId, agentId, abort.signal);
      });
      if (!abort.signal.aborted) setStatus(next.paused || next.heldByProfile ? "unknown" : "requested");
    } catch {
      if (!abort.signal.aborted) setStatus("unknown");
    } finally {
      if (request.current === abort) request.current = undefined;
    }
  };
  const label = profile ? "Resume profile" : "Resume";
  return <div className="work-recovery">
    <button type="button" aria-label={`${label} ${name}`} onClick={() => void resume()}
      disabled={status === "pending" || status === "requested"}>
      {status === "pending" ? "Resuming…" : status === "requested" ? "Resumed" : label}
    </button>
    {profile && status === "ready" && <span>Applies to every Task using {name}.</span>}
    {status === "changed" && <span role="status">The pause changed. Check current activity before continuing.</span>}
    {status === "requested" && <span role="status">Pause cleared. Waiting for activity to update.</span>}
    {status === "unknown" && <span role="alert">Couldn’t confirm the resume. Try again to check the pause first.</span>}
  </div>;
}

export function WorkRecovery({ context, activity, item, agents }: {
  readonly context: WorkRecoveryContext | undefined;
  readonly activity: AgentActivityTask | undefined;
  readonly item: WorkHierarchyItem;
  readonly agents: readonly { readonly id: string; readonly name: string }[];
}) {
  if (!context || item.state === "CLOSED" || item.state === "CANCELLED") return null;
  const scope = `${context.projectId}:${item.id}:${item.version}`;
  // A Task budget needs a token grant via Token usage in the open Task.
  if (item.usageLimit === "task" && !item.takeover && !item.signInRequired) return null;
  if (item.signInRequired || item.takeover !== undefined || item.recovery === "needsYou") {
    if (!item.signInRequired && !context.onTakeoverDecision && (!context.onReset || item.takeover)) return null;
    return <details className="work-recovery work-recovery--decision" key={scope} open={item.signInRequired}>
      <summary>{item.signInRequired ? "Sign-in required" : item.takeover ? "Review takeover" : "Recovery options"}</summary>
      <ChatActionFlyout workItems={[item]} agents={agents} agentId={context.agentId} defaults={context.defaults}
        onTakeoverDecision={context.onTakeoverDecision} onReset={context.onReset} />
    </details>;
  }
  if (!activity || item.assignedTo?.kind !== "agent") return null;
  const id = item.assignedTo.id;
  if (activity.executionPhase === "paused" || activity.executionPhase === "profilePaused") {
    const profile = activity.executionPhase === "profilePaused";
    const agentId = profile ? subagentProfileId(id) : id;
    return <ResumeExecution key={`${scope}:${agentId}:${profile}`} context={context}
      agentId={agentId} profile={profile} name={teamAgentLabel(agents, agentId) ?? item.key} />;
  }
  const capability = activity.retry;
  if (!capability || item.state !== "IN_PROGRESS" || activity.execution || activity.executionPhase
    || capability.workItemId !== item.id || capability.expectedVersion !== item.version || capability.agentId !== id) return null;
  return <FailedTaskRetry compact task={activity} capability={capability} profileId={subagentProfileId(id)}
    bootstrap={context.bootstrap} projectId={context.projectId} projectRevision={context.projectRevision} unavailable={false} />;
}
