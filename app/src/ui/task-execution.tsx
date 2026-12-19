/** Chat and Work describe one projected Task. Only the elapsed labels subscribe to the shared display clock. */
import { useMemo, useSyncExternalStore } from "react";
import type { AgentActivityProjection, AgentActivityTask } from "../core/agent-activity.js";
import type { WorkHierarchyItem } from "../core/work-hierarchy.js";
import { permissionTool } from "./tool-permission-activity.js";
import { formatCommittedInstant } from "./committed-instant.js";
import type { WorkspaceAgentBinding } from "../core/project-registry.js";
import { REQUEST_SIZE_RETRY, REQUEST_SIZE_TITLE } from "./provider-request-size.js";
import { PROVIDER_NAMES } from "./runtime-readiness-labels.js";

/** Activity is bounded. Never carry a former owner's turn or another snapshot into a Task's status. */
export function useTaskActivity(position: string, activity: AgentActivityProjection | undefined) {
  return useMemo(() => {
    const active = new Map<string, { owner: string; task: AgentActivityTask }>();
    if (activity?.asOfPosition === position) {
      for (const { agent, tasks } of activity.agents) {
        for (const task of tasks) active.set(task.id, { owner: task.executionAgentId ?? agent.id, task: withProviderLabel(task, agent) });
      }
    }
    return (item: WorkHierarchyItem): AgentActivityTask | undefined => {
      if (item.assignedTo?.kind !== "agent" || item.state === "CLOSED" || item.state === "CANCELLED") return undefined;
      const match = active.get(item.id);
      return match?.owner === item.assignedTo.id && match.task.state === item.state ? match.task : undefined;
    };
  }, [position, activity]);
}

const ATTENTION: Record<AgentActivityTask["attention"], string> = {
  NORMAL: "", NEEDS_INPUT: "Needs input", AT_RISK: "At risk", BLOCKED: "Blocked",
  STALE: "Needs an update", ESCALATED: "Needs attention",
};

type Prerequisite = NonNullable<AgentActivityTask["waitingFor"]>[number];

/** P10AGENTWORK-01: what a wait recorded on the Task is for, before its recorded reason. */
export const WAIT_FOR: Record<NonNullable<AgentActivityTask["wait"]>["kind"], string> = {
  DEPENDENCY: "Waiting for another Task", WORK_ITEM: "Waiting for another Task", REVIEW: "Waiting for a review",
  APPROVAL: "Waiting for your approval", USER_INPUT: "Waiting for you", EXTERNAL_SYSTEM: "Waiting for an outside service",
  TIME: "Waiting for a set time", CAPACITY: "Waiting for capacity", HANDOFF: "Waiting for a handover",
  RECONCILIATION: "Waiting for the plan to be updated",
};

/** P10AGENTWORK-01: a prerequisite's lifecycle in words, as the waiting Task's row names it. */
const PREREQUISITE_STATE: Record<Prerequisite["state"], string> = {
  BACKLOG: "not started", READY: "not started", CLAIMED: "about to start", IN_PROGRESS: "in progress",
  VERIFYING: "being checked", RESOLVED: "waiting for the Agent's review",
};


type TaskTiming = NonNullable<AgentActivityTask["timing"]>;
const tickMs = 5_000;
const clockListeners = new Set<() => void>();
let clockInterval: number | undefined;
const readClock = () => Math.floor(Date.now() / tickMs) * tickMs;

function refreshClock() {
  if (document.visibilityState !== "hidden") clockListeners.forEach(update => update());
}

function watchClock(update: () => void) {
  clockListeners.add(update);
  if (clockListeners.size === 1) {
    clockInterval = window.setInterval(refreshClock, tickMs);
    document.addEventListener("visibilitychange", refreshClock);
  }
  return () => {
    clockListeners.delete(update);
    if (clockListeners.size === 0) {
      window.clearInterval(clockInterval);
      document.removeEventListener("visibilitychange", refreshClock);
    }
  };
}

/** Display names are local to this exact service snapshot, never inferred from an old failure. */
type DisplayTask = AgentActivityTask & { readonly providerLabel?: string };

/** Identify a provider only for the projected wait, without copying ordinary Task entries. */
export function withProviderLabel(task: AgentActivityTask, agent: WorkspaceAgentBinding): DisplayTask {
  return (task.providerResetAt || task.signInRequired || task.usageLimit === "provider") && agent?.runtimeKind ? { ...task, providerLabel: PROVIDER_NAMES[agent.runtimeKind] } : task;
}

type AccessDecision = Pick<AgentActivityTask, "usageLimit" | "providerResetAt" | "signInRequired">;

/** A sign-in request takes priority over stale generic retry or takeover controls. */
export function recoveryHeading(task: AccessDecision): string {
  return task.signInRequired ? "Sign-in required" : task.usageLimit === "task" ? "Task token limit" : "Provider usage limit";
}

/** Explain a decision without promising a restart when the provider's clock turns over. */
export function usageLimitNote(task: AccessDecision): string {
  if (task.signInRequired) return "Work saved. Sign in under Settings → Agents, then return here to resume. Keep passwords, keys and codes out of chat.";
  if (task.usageLimit === "task") return "Work saved. Open the Task in Work to review token usage and decide whether to grant more.";
  const at = task.providerResetAt;
  const reset = at && Number.isFinite(Date.parse(at)) ? "Provider reset · " + formatCommittedInstant(at) + ". " : "";
  return reset + "Work saved. The current profile won’t retry automatically.";
}

/** Only a timed provider hold without a pending user decision counts down. */
export function providerReset(task: AgentActivityTask): string | undefined {
  const at = task.providerResetAt;
  return !task.signInRequired && !task.usageLimit && task.executionPhase === "recovering" && at && Number.isFinite(Date.parse(at)) ? at : undefined;
}

/** Select the earliest upcoming recovery when multiple providers have separate windows. */
export function firstProviderWait(tasks: readonly AgentActivityTask[]): AgentActivityTask | undefined {
  let next: AgentActivityTask | undefined;
  let earliest = Infinity;
  for (const task of tasks) {
    const at = providerReset(task);
    if (!at) continue;
    const time = Date.parse(at);
    if (time < earliest) {
      next = task;
      earliest = time;
    }
  }
  return next;
}

const noClock = () => () => {};

function ResetCountdown({ at, className }: { readonly at: string; readonly className: string }) {
  const target = Date.parse(at);
  // A passed deadline is not evidence the worker has started. Retire just this
  // clock subscription until another service snapshot supplies a new deadline.
  const now = useSyncExternalStore(readClock() >= target ? noClock : watchClock, readClock);
  const minutes = Math.ceil((target - now) / 60_000);
  const time = minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
  return <time dateTime={at} className={className} aria-live="off">
    {minutes > 0 ? time + " left" : "Waiting to resume"}
  </time>;
}

/** Show a provider countdown instead of the age of the interrupted attempt. */
export function TaskTime({ task, className }: { readonly task: AgentActivityTask; readonly className: string }) {
  if (task.signInRequired || task.usageLimit) return null;
  const at = providerReset(task);
  if (at) return <ResetCountdown at={at} className={className} />;
  return task.timing ? <TaskAge timing={task.timing} className={className} /> : null;
}

function TaskAge({ timing, className }: { readonly timing: TaskTiming; readonly className: string }) {
  const now = useSyncExternalStore(watchClock, readClock);
  const title = useMemo(() => formatCommittedInstant(timing.since), [timing.since]);
  const seconds = Math.floor((now - Date.parse(timing.since)) / 1_000);
  if (!Number.isFinite(seconds) || seconds < -tickMs / 1_000) return null;
  const elapsed = seconds < 5 ? "<5s" : seconds < 60 ? `${seconds}s`
    : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
    : seconds < 86400 ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`
    : `${Math.floor(seconds / 86400)}d ${Math.floor(seconds / 3600) % 24}h`;
  const labels: Record<TaskTiming["basis"], string> = {
    queue: `${elapsed} in queue`, admission: `Slot held ${elapsed}`, activity: `Last activity ${elapsed} ago`,
    state: `State changed ${elapsed} ago`, wait: `Waiting ${elapsed}`, report: `Reported ${elapsed} ago`,
  };
  return <time dateTime={timing.since} title={title} className={className}>
    {labels[timing.basis]}
  </time>;
}

/** Chat label, description, and the matching live filter / board column. */
const PHASES = {
  localModel: ["Queued", "Local model busy. The turn starts when it’s free.", "queued"],
  resource: ["Queued", "Waiting for another turn to release a shared resource.", "queued"],
  preparing: ["Preparing", "Orchestra is preparing the Task for the subagent.", "starting"],
  starting: ["Starting", "Waiting for the subagent’s runtime to start.", "starting"],
  recovering: ["Recovering", "Orchestra is recovering this turn automatically.", "recovering"],
  stopping: ["Stopping", "Waiting for the current turn to stop.", "stopping"],
  paused: ["Paused", "This subagent is paused. Resume to continue with its saved work.", "paused"],
  profilePaused: ["Paused", "Resume the profile to continue all its Tasks.", "paused"],
  managerReview: ["Awaiting review", "The Agent needs to accept the result or request changes.", "inReview"],
  needsYou: ["Needs input", "Automatic recovery has stopped. Choose how to continue.", "waitingOnYou"],
} as const satisfies Record<NonNullable<AgentActivityTask["executionPhase"]>, readonly [string, string, string]>;

/**
 * Labels describe projected execution, a recorded wait, an open report or prerequisites, and lifecycle separately: an assigned
 * Task need not be running, and a stopped one says why (P10AGENTWORK-01).
 */
export function taskStatus(task: DisplayTask): string {
  if (permissionTool(task)) return "Waiting for approval";
  if (task.signInRequired) return task.providerLabel ? task.providerLabel + " sign-in required" : "Sign-in required";
  if (task.usageLimit === "task") return "Task token limit";
  if (task.usageLimit === "provider" || providerReset(task)) return (task.providerLabel ?? "Provider") + " usage limit";
  if (task.executionPhase !== undefined) return PHASES[task.executionPhase][0];
  // A recorded blocker can outlive the turn that reported it. Current execution takes precedence.
  if (task.execution === "running") return "Working";
  if (task.execution === "queued") return "Queued";
  if (task.requestTooLarge && task.retry) return REQUEST_SIZE_TITLE;
  const execution = task.wait !== undefined ? task.attention === "NORMAL" ? "Waiting" : ATTENTION[task.attention]
    : task.report?.kind === "blocked" ? "Blocked"
    : task.report?.kind === "question" ? "Asked the Agent"
    : task.state === "VERIFYING" ? "Verifying" : task.state === "RESOLVED" ? "Awaiting review"
    : task.waitingFor !== undefined ? "Waiting"
    : task.retry !== undefined ? "Retry available"
    : "Assigned";
  return task.attention === "NORMAL" || ATTENTION[task.attention] === execution ? execution : `${execution} · ${ATTENTION[task.attention]}`;
}

/** Plan and Work group the same activity Chat displays. A held slot is not a running turn. */
export function taskExecutionGroup(task: AgentActivityTask) {
  if (permissionTool(task) || task.signInRequired || task.usageLimit) return "waitingOnYou";
  if (providerReset(task)) return "waiting";
  if (task.executionPhase !== undefined) return PHASES[task.executionPhase][2];
  if (task.execution !== undefined) return task.execution;
  if (task.wait?.kind === "USER_INPUT" || task.wait?.kind === "APPROVAL") return "waitingOnYou";
  if ((task.wait === undefined && task.report?.kind === "blocked") || task.attention === "BLOCKED") return "blocked";
  if (task.wait !== undefined || task.report !== undefined) return "waiting";
  if (task.state === "VERIFYING" || task.state === "RESOLVED") return "inReview";
  if (task.waitingFor !== undefined) return "waiting";
  if (task.retry !== undefined) return "retry";
  return "assigned";
}

/** The status's tone: a running Task spins; a blocker is urgent, a question asks, everything else waits. */
export function taskTone(task: AgentActivityTask): "working" | "blocked" | "asked" | "waiting" {
  if (permissionTool(task)) return "waiting";
  if (task.signInRequired || task.usageLimit || task.executionPhase === "needsYou") return "blocked";
  if (task.executionPhase !== undefined) return "waiting";
  if (task.execution === "running") return "working";
  if (task.execution === "queued") return "waiting";
  if (task.report?.kind === "blocked" || ["BLOCKED", "NEEDS_INPUT", "ESCALATED"].includes(task.attention)) return "blocked";
  return task.report?.kind === "question" ? "asked" : "waiting";
}

/** One prerequisite in words: its title, then who has it and how far it is. */
export function prerequisiteText(prerequisite: Prerequisite): string {
  return `“${prerequisite.title}” · ${prerequisite.ownerName === undefined ? "" : `${prerequisite.ownerName}, `}${PREREQUISITE_STATE[prerequisite.state]}`;
}

/** The Task's second line: the running step, or why a stopped Task is not running. */
export function taskLine(task: AgentActivityTask): string | undefined {
  const tool = permissionTool(task);
  if (tool) return `Tool request · ${tool}`;
  if (task.signInRequired || task.usageLimit) return usageLimitNote(task);
  const at = providerReset(task);
  if (at) return "Automatic resume scheduled for " + formatCommittedInstant(at) + ".";
  if (task.executionPhase !== undefined) return PHASES[task.executionPhase][1];
  if (task.execution === "running") return task.currentActivity?.label;
  if (task.execution === "queued") return "Waiting for a free subagent slot";
  if (task.requestTooLarge && task.retry) return REQUEST_SIZE_RETRY;
  if (task.wait !== undefined) return `${WAIT_FOR[task.wait.kind]} · ${task.wait.reason}`;
  if (task.report !== undefined) {
    return `${task.report.kind === "blocked" ? "Waiting for the Agent" : "Waiting for the Agent's answer"} · ${task.report.summary}`;
  }
  if (task.state === "VERIFYING") return "Waiting for the submission checks to finish.";
  if (task.state === "RESOLVED") return "The result is ready for review.";
  const [first, ...rest] = task.waitingFor ?? [];
  if (first !== undefined) return `Starts after ${prerequisiteText(first)}${rest.length === 0 ? "" : ` and ${rest.length} more`}`;
  if (task.retry !== undefined) return "Retry with the same subagent and its saved work.";
  return undefined;
}
