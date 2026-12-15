/** Map service-observed agent status to shared roster labels. A newly selected runtime must not inherit readiness from the previous binding. */
import type { AgentActivityEntry, AgentActivityStatus } from "../core/agent-activity.js";
import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import type { WorkspaceAgentBinding } from "../core/project-registry.js";
import { isModelRequestTooLarge, REQUEST_SIZE_TITLE } from "./provider-request-size.js";
import { providerReset } from "./task-execution.js";
import { agentRuntimeReadiness, runtimeCannotRun, runtimeDiscoveryState, runtimeReadinessStatus } from "./runtime-readiness-labels.js";

/** A runtime the service observes cannot take a turn, named on the agent's card instead of an idle status (P10UXFIX-01). */
type RuntimeReadinessStatus = "runtimeNotChecked" | "runtimeChecking" | "runtimeNotInstalled" | "runtimeSignIn" | "runtimeUnavailable";

/** The card's status key for a runtime that cannot run; its label comes from the shared readiness vocabulary. */
function runtimeReadinessKey(observation: AutonomousCodingAgentReadiness): RuntimeReadinessStatus {
  const discovery = runtimeDiscoveryState(observation);
  if (discovery === "checking") return "runtimeChecking";
  if (discovery === "notChecked") return "runtimeNotChecked";
  if (observation.state === "notInstalled") return "runtimeNotInstalled";
  return observation.state === "loginRequired" ? "runtimeSignIn" : "runtimeUnavailable";
}

const STATUS_LABELS: Record<AgentActivityStatus, string> = {
  idle: "Idle",
  starting: "Starting",
  recovering: "Recovering",
  ready: "Ready",
  responding: "Responding",
  assigned: "Assigned",
  working: "Working",
  checking: "Checking",
  awaitingReview: "Awaiting review",
  attention: "Needs attention",
  failed: "Unavailable",
};

/** UI-152/162: both roster surfaces render the same service-observed vocabulary. */
export function activityStatusLabel(entry: AgentActivityEntry): string {
  if (entry.tasks.length && entry.tasks.every(providerReset)) return "Waiting for usage reset";
  if ((entry.status === "failed" || entry.status === "attention") && isModelRequestTooLarge(entry.reasonCode)) return REQUEST_SIZE_TITLE;
  if (entry.status === "ready" && entry.responsibility === "consultant") {
    return "Runtime available";
  }
  if (
    entry.control !== undefined &&
    (entry.agent.runtimeKind === "ollama-local") &&
    entry.status === "starting"
  ) {
    return "Starting local model";
  }
  return STATUS_LABELS[entry.status];
}

/**
 * Require the activity observation to match every selected runtime preference before showing its status; paused and unconfigured
 * agents have explicit labels. P10UXFIX-01: when the service observes that the agent's own runtime cannot run, an idle, failed or
 * unknown status says why ("Not installed", "Sign-in required") instead; live work an activity reports still shows as it is.
 */
export function teamAgentStatus(
  agent: WorkspaceAgentBinding,
  activity: AgentActivityEntry | undefined,
  paused: boolean,
  readiness?: AutonomousCodingAgentReadiness,
): { readonly status: AgentActivityStatus | "unknown" | "unconfigured" | "paused" | RuntimeReadinessStatus; readonly label: string } {
  if (paused) return { status: "paused", label: "Unavailable · Project paused" };
  if (agent.runtimeKind === undefined) return { status: "unconfigured", label: "Needs connection" };
  const status = observedTeamAgentStatus(agent, activity);
  const runtime = readiness === undefined ? undefined : agentRuntimeReadiness(agent, [readiness]);
  if (runtime !== undefined && runtimeCannotRun(runtime)) {
    const key = runtimeReadinessKey(runtime);
    const explainsFailure = key !== "runtimeNotChecked" && key !== "runtimeChecking";
    if (status.status === "idle" || status.status === "unknown" || (status.status === "failed" && explainsFailure)) {
      return { status: key, label: runtimeReadinessStatus(runtime) };
    }
  }
  return status;
}

/** The activity observation's status for an agent with a runtime binding, or unknown when the observation is for another binding. */
function observedTeamAgentStatus(
  agent: WorkspaceAgentBinding,
  activity: AgentActivityEntry | undefined,
): { readonly status: AgentActivityStatus | "unknown"; readonly label: string } {
  // STAFF-120: an optimistic team edit must not inherit the previous binding's
  // readiness. Provider-picker availability is not an individual agent status;
  // only a runtime that cannot run explains an idle card (teamAgentStatus above).
  const observed = activity?.agent;
  if (
    activity === undefined || observed === undefined || observed.id !== agent.id ||
    observed.runtimeKind !== agent.runtimeKind ||
    (observed.executionBackendId ?? "acp-runtime") !== (agent.executionBackendId ?? "acp-runtime") ||
    observed.configuredModel !== agent.configuredModel ||
    observed.providerProfileId !== agent.providerProfileId ||
    observed.configuredReasoningEffort !== agent.configuredReasoningEffort ||
    observed.configuredSpeed !== agent.configuredSpeed ||
    (observed.experimentalContextManagement ?? false) !== (agent.experimentalContextManagement ?? false) ||
    // ADR-496: another billing account is another runtime session.
    JSON.stringify(observed.billing ?? { kind: "subscription" }) !== JSON.stringify(agent.billing ?? { kind: "subscription" })
  ) return { status: "unknown", label: "Status unknown" };
  return { status: activity.status, label: activityStatusLabel(activity) };
}
