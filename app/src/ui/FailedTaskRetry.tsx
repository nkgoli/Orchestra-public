/** Route one failed Task's authorized retry or sign-in request without changing its owner. */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ProviderSignInButton, requiresSignIn } from "./ProviderSignIn.js";
import { isModelRequestTooLarge, REQUEST_SIZE_RETRY, REQUEST_SIZE_TITLE } from "./provider-request-size.js";
import { usageLimitNote } from "./task-execution.js";
import type { AgentActivityTask } from "../core/agent-activity.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { HumanProjectCommandsClient } from "../client/human-project-commands.js";

/** P10FAILEDRETRY-01: submit only the service's exact failed-Task capability, preserving uncertain command identity. */
export function FailedTaskRetry({ compact, task, capability, profileId, bootstrap, projectId, projectRevision, unavailable }: {
  readonly compact?: boolean;
  readonly task: AgentActivityTask;
  readonly capability: NonNullable<AgentActivityTask["retry"]>;
  readonly profileId: string;
  readonly bootstrap: ConnectionBootstrap | undefined;
  readonly projectId: string | undefined;
  readonly projectRevision: number | undefined;
  readonly unavailable: boolean;
}) {
  // A capability and authenticated connection define the request's custody. Project revisions may advance while an acknowledgement is lost.
  const scope = useMemo(() => ({}), [projectId, profileId, bootstrap?.serviceBaseUrl, bootstrap?.instanceId,
    bootstrap?.sessionAuthorization, capability.workItemId, capability.expectedVersion, capability.agentId, capability.agentAttemptId]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const mounted = useRef(true);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  type RetryRequest = { readonly scope: object; readonly projectRevision: number; readonly idempotencyKey: string;
    readonly decision: { readonly kind: "taskRetry"; readonly intent: string; readonly workItemId: string;
      readonly expectedVersion: number; readonly expectedAgentId: string; readonly expectedAttemptId: string; readonly clientRef: string };
    pending: boolean; committed: boolean };
  const requestRef = useRef<RetryRequest | undefined>(undefined);
  const [feedback, setFeedback] = useState<{ readonly scope: object; readonly state: "pending" | "requested" | "failed" | "signIn";
    readonly message: string }>();
  const visibleFeedback = feedback?.scope === scope ? feedback : undefined;
  const retry = async () => {
    if (unavailable || bootstrap === undefined || projectId === undefined || projectRevision === undefined) return;
    let request = requestRef.current;
    if (request?.scope !== scope) request = undefined;
    if (request?.pending || request?.committed) return;
    if (request === undefined) {
      request = { scope, projectRevision, idempotencyKey: crypto.randomUUID(), pending: false, committed: false,
        decision: { kind: "taskRetry", intent: "Retry the failed execution with its saved work.",
          workItemId: capability.workItemId, expectedVersion: capability.expectedVersion,
          expectedAgentId: capability.agentId, expectedAttemptId: capability.agentAttemptId, clientRef: crypto.randomUUID() } };
      requestRef.current = request;
    }
    // Set the fence before awaiting anything, including a second click in the same event batch.
    request.pending = true;
    const submitted = request;
    const isCurrent = () => mounted.current && currentScope.current === submitted.scope && requestRef.current === submitted;
    setFeedback({ scope, state: "pending", message: "Requesting retry…" });
    try {
      const result = await new HumanProjectCommandsClient(bootstrap).submit(projectId, submitted.projectRevision,
        submitted.decision, submitted.idempotencyKey);
      if (!isCurrent()) return;
      const receipts = result.receipts.filter(receipt => receipt.clientRef === submitted.decision.clientRef &&
        receipt.workItemId === submitted.decision.workItemId);
      if (receipts.length !== 1) throw new Error("TASK_RETRY_RECEIPT_UNCONFIRMED");
      if (receipts[0]!.status === "committed") {
        submitted.committed = true;
        setFeedback({ scope, state: "requested", message: "Retry requested. Waiting for activity to update." });
      } else {
        requestRef.current = undefined;
        const reason = receipts[0]!.reasonCode;
        setFeedback(requiresSignIn(reason)
          ? { scope, state: "signIn", message: usageLimitNote({ signInRequired: true }) }
          : { scope, state: "failed", message: taskRetryRefusalMessage(reason) });
      }
    } catch {
      if (isCurrent()) setFeedback({ scope, state: "failed",
        message: "The retry result could not be confirmed. Try Retry again to check the same request." });
    } finally {
      submitted.pending = false;
    }
  };
  if (unavailable || bootstrap === undefined || projectId === undefined || projectRevision === undefined) return null;
  const className = compact ? "work-recovery" : "agent-activity-rail__recovery";
  // An account can expire between the projected retry and its receipt. Opening Settings never resubmits the command.
  if (visibleFeedback?.state === "signIn") return <div className={className} role="status">
    <span>{!compact && <strong>{task.key}: {task.title}</strong>}{visibleFeedback.message}</span>
    <ProviderSignInButton agentId={profileId} />
    <button type="button" onClick={() => void retry()}>Resume after sign-in</button>
  </div>;
  return <div className={className}>
    {!compact && <span><strong>{task.key}: {task.title}</strong><small>{task.requestTooLarge
      ? REQUEST_SIZE_TITLE + ". " + REQUEST_SIZE_RETRY
      : "Retry this Task with its saved work and selected subagent profile."}</small></span>}
    <button type="button" aria-label={`Retry ${task.key}`} disabled={visibleFeedback?.state === "pending" || visibleFeedback?.state === "requested"}
      onClick={() => void retry()}>{visibleFeedback?.state === "pending" ? "Requesting retry…"
        : visibleFeedback?.state === "requested" ? "Retry requested" : "Retry"}</button>
    {visibleFeedback !== undefined && <p role={visibleFeedback.state === "failed" ? "alert" : "status"}>{visibleFeedback.message}</p>}
  </div>;
}

/** Explain known typed retry refusals with fixed copy; raw service prose and unknown codes stay private. */
function taskRetryRefusalMessage(reason: string | undefined): string {
  if (isModelRequestTooLarge(reason)) return REQUEST_SIZE_TITLE + ". " + REQUEST_SIZE_RETRY;
  switch (reason) {
    case "PROJECT_BUDGET_REACHED":
      return "The project reached its budget. Open Settings → Token budget to raise or reset it before retrying.";
    case "PROJECT_BUDGET_UNAVAILABLE":
      return "The project budget could not be checked. Refresh Settings → Token budget before retrying.";
    case "TASK_TOKEN_BUDGET_REACHED":
      return "The Task reached its token budget. Adjust Settings → Limits, then select Retry.";
    case "TASK_RETRY_NOT_CURRENT":
      return "The Task or its attempt changed. Refresh activity before retrying.";
    case "PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE":
      return "Orchestra could not use the selected provider profile. Open Settings → Agents → Refresh. Sign in only if asked, then select Retry.";
    case "PROJECT_RUNTIME_AGENT_UNAVAILABLE":
      return "The selected subagent profile is unavailable in this project. Check the project's team, then select Retry from the latest activity.";
    case "PROJECT_EXECUTION_BACKEND_UNAVAILABLE":
      return "The selected execution backend is unavailable. Reconnect that backend, then select Retry.";
    case "TASK_RETRY_RUNTIME_UNAVAILABLE":
      return "The retry runtime is unavailable. Reconnect Orchestra's app and service, then try Retry again.";
    default:
      return "Retry was refused. Refresh the Task's activity and try again.";
  }
}
