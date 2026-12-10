/** Render an agent identity with a halo driven by the service activity state. Task blockers do not independently determine the agent halo. */
import type {
  AgentActivityEntry,
  AgentActivityStatus,
} from "../core/agent-activity.js";
import { AgentFace } from "./FactoryWorkspaceShared.js";

export type AgentStatusTone =
  | "ready"
  | "warning"
  | "failed"
  | "working"
  | "unavailable";

const STATUS_TONES: Record<AgentActivityStatus, AgentStatusTone> = {
  idle: "ready",
  starting: "ready",
  recovering: "ready",
  ready: "ready",
  responding: "working",
  assigned: "ready",
  working: "working",
  checking: "working",
  awaitingReview: "ready",
  attention: "warning",
  failed: "failed",
};

/** Map agent activity to the shared visual tone, keeping active work distinct from unavailable or attention states. */
export function agentStatusTone(status: AgentActivityStatus): AgentStatusTone {
  return STATUS_TONES[status];
}

/**
 * The agent remains identifiable while the halo carries its lifecycle state.
 * Parent controls provide the non-color accessible status label.
 */
export function AgentStatusAvatar({
  agent,
  status,
  unavailable = false,
}: {
  readonly agent: AgentActivityEntry["agent"];
  readonly status: AgentActivityStatus;
  readonly unavailable?: boolean;
}) {
  const tone = unavailable ? "unavailable" : agentStatusTone(status);
  return (
    <span
      className={`agent-status-avatar agent-status-avatar--${tone}`}
      data-agent-status={unavailable ? "unavailable" : status}
      aria-hidden="true"
    >
      <AgentFace agent={agent} size="small" />
    </span>
  );
}
