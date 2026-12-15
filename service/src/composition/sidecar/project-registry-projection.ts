/** Composes project navigation, dashboard attention and agent activity from registry, Jira and exact runtime observations. */
import type { ApprovalState, JsonObject } from "../../domain/index.js";
import { projectTeamPreview, type SubagentTurnProgress } from "../../application/index.js";
import type { AgentActivityTask } from "@orchestra/schemas/wire";
import type {
  ProjectJiraItem,
  ProjectJiraProjection,
  ProjectRegistryState,
  ProjectTeam,
  RegisteredProject,
} from "../../domain/index.js";
import { isHumanSessionIdentity, subagentProfileId, teamAgentName } from "../../domain/index.js";
import type { SqliteCockpitProjectionStore } from "../../infrastructure/index.js";
import type { ActiveAgentAttemptControl, AgentRecoveryObservation, TaskExecutionDecision } from "../../ports/index.js";
import {
  projectRoomChannelId,
  taskReasonLine,
  type AgentLiveStreamSlice,
  type AgentWorkNarrativeSlice,
  type CurrentTaskActivity,
  type TaskOwnerReport,
  type TeamActivityProjection,
} from "./project-room.js";

const AUTHORIZATION_GENERATION = "local-auth-1";
const PROJECT_SHELL_MODEL_VERSION = 1;
const ACTIVE_TASK_STATES = new Set([
  "READY",
  "CLAIMED",
  "IN_PROGRESS",
  "VERIFYING",
  "RESOLVED",
]);

type AgentActivityStatus =
  | "idle"
  | "recovering"
  | "starting"
  | "ready"
  | "responding"
  | "assigned"
  | "working"
  | "checking"
  | "awaitingReview"
  | "attention"
  | "failed";

interface ActiveAgentAssignment {
  /** The subagent profile (ADR-273); the Task's own subagent is `subagentId`. */
  readonly agent: ProjectTeam["consultants"][number];
  readonly subagentId: string;
  readonly order: number;
  readonly task: ProjectJiraItem & { readonly featureTitle?: string };
}

export interface AgentActivityProjectionInput {
  readonly stateSince?: ReadonlyMap<string, string>;
  readonly slotProgress?: ReadonlyMap<string, SubagentTurnProgress>;
  readonly paused?: (agentId: string) => boolean;
  readonly recoveryNeedsYou?: ReadonlySet<string>;
  readonly usageLimits?: ReadonlyMap<string, TaskExecutionDecision>;
  readonly managerReviews?: ReadonlySet<string>;
  /** Exact starts and automatic recoveries still owned by a service queue; never inferred from an error's retryability. */
  readonly pendingProgress?: readonly { readonly agentId: string; readonly workItemId?: string; readonly state: "starting" | "recovering"; readonly providerResetAt?: string }[];
  readonly taskRetries?: ReadonlyMap<string, import("../../application/index.js").HumanTaskRetryCapability>;
  readonly recovery?: readonly AgentRecoveryObservation[];
  readonly managerCommunication?: {
    readonly state: "starting" | "ready" | "responding" | "failed";
    readonly observedAt: string;
    readonly activity?: NonNullable<import("@orchestra/schemas/wire").ManagerCommunicationProjection["activity"]>;
    readonly reasonCode?: string;
    /** ADR-373: when Orchestra next tries to start the project, after its start failed. */
    readonly retryAt?: string;
    readonly agents?: readonly {
      readonly agentId: string;
      readonly name: string;
      readonly role: "manager" | "consultant";
      readonly state: "starting" | "ready" | "failed";
      readonly observedAt: string;
      readonly reasonCode?: string;
    }[];
  };
  readonly managerObservedActivity?: JsonObject;
  readonly publicNarratives?: ReadonlyMap<string, AgentWorkNarrativeSlice>;
  readonly liveStreams?: ReadonlyMap<string, AgentLiveStreamSlice>;
  readonly teamActivity?: TeamActivityProjection;
  readonly activeAttemptControls?: readonly ActiveAgentAttemptControl[];
  readonly currentTaskActivities?: ReadonlyMap<string, CurrentTaskActivity>;
  readonly workingOutputByAgent?: ReadonlyMap<string, {
    readonly attemptId: string;
    readonly files: readonly string[];
    readonly fileCount: number;
  }>;
  /** ADR-276: Tasks waiting for one of the project's subagent slots, in admission order. */
  readonly queuedWorkItemIds?: readonly string[];
  /** P10AGENTWORK-01: each Task's unanswered subagent blocker or question, from the project room. */
  readonly taskReports?: ReadonlyMap<string, TaskOwnerReport>;
}

/** P10AGENTWORK-01: a stopped Task names at most this many open prerequisites. */
const MAX_WAITING_FOR = 8;
/**
 * ADR-375: the app admits at most this many active assignments and Tasks per agent row
 * (schemas/wire/cockpit-semantics.mjs); past it the rows are cut rather than the project refused.
 */
const MAX_ACTIVE_ROWS = 512;

export interface ProjectDashboardSource {
  readonly project: RegisteredProject;
  readonly jira: ProjectJiraProjection;
  /** Exact currently observed attempts; this is not inferred from Jira lifecycle. */
  readonly activeRunCount: number;
  /** Exact current approval aggregates already authorized to this project. */
  readonly approvals?: readonly ApprovalState[];
}

/**
 * UI-140/141: one authorized, server-authored cross-project dashboard.
 *
 * Selection and grouping use only explicit Work Item attention/wait fields. The
 * projection does not infer failures from prose, choose recovery, or make an
 * approval actionable without a separate approval aggregate coordinate.
 */
export function projectDashboardProjection(
  sources: readonly ProjectDashboardSource[],
): JsonObject {
  const queue = sources.flatMap(({ project, jira, approvals = [] }) => [
    ...jira.items.flatMap((item) => {
      const presentation = dashboardAttention(item);
      if (presentation === undefined) return [];
      return [{
        attentionId: dashboardAttentionId(project.id, item.id),
        generation: item.version,
        projectId: project.id,
        projectName: project.name,
        subject: item.title,
        category: presentation.category,
        severity: presentation.severity,
        route: projectWorkItemRoute(project.id, item.id),
        groupingKey: presentation.groupingKey,
        order: 0,
        // A wait for approval is not itself an approval aggregate. The service
        // must never invent approve/reject authority from a Jira overlay.
        actionable: false,
        scope: projectScope(project),
      }];
    }),
    ...approvals.flatMap((approval) => {
      const presentation = approvalPresentation(approval);
      if (presentation === undefined) return [];
      return [{
        attentionId: approval.aggregateId,
        generation: approval.version,
        projectId: project.id,
        projectName: project.name,
        subject: presentation.subject,
        category: "approval",
        severity: "warning",
        route: `/project/${encodeURIComponent(project.id)}/section/workItems`,
        groupingKey: "Approval required",
        order: 0,
        actionable: true,
        approval: {
          approvalId: approval.aggregateId,
          actionHash: approval.actionHash,
          riskClass: approval.riskClass,
          expiresAt: approval.expiresAt,
          requestedAction: presentation.requestedAction,
          ...(presentation.evidenceCoordinate === undefined
            ? {}
            : { evidenceCoordinate: presentation.evidenceCoordinate }),
        },
        scope: projectScope(project),
      }];
    }),
  ]).sort((left, right) =>
    dashboardGroupOrder(left.groupingKey) -
      dashboardGroupOrder(right.groupingKey) ||
    severityOrder(right.severity) - severityOrder(left.severity) ||
    left.projectName.localeCompare(right.projectName) ||
    left.attentionId.localeCompare(right.attentionId)
  ).map((entry, order) => ({ ...entry, order }));

  const attentionByProject = new Map<string, number>();
  for (const entry of queue) {
    attentionByProject.set(
      entry.projectId,
      (attentionByProject.get(entry.projectId) ?? 0) + 1,
    );
  }

  return {
    cards: sources.map(({ project, jira, activeRunCount }) => ({
      projectId: project.id,
      projectName: project.name,
      phase: dashboardPhase(jira),
      activeRunCount,
      openWorkItemCount: jira.items.filter(
        ({ state }) => state !== "CLOSED" && state !== "CANCELLED",
      ).length,
      attentionCount: attentionByProject.get(project.id) ?? 0,
      // No current budget aggregate is joined at this boundary. "Unavailable"
      // is an explicit server fact, not a renderer fallback or fabricated zero.
      budgetState: "Unavailable",
      route: `/project/${encodeURIComponent(project.id)}`,
      scope: projectScope(project),
    })),
    queue,
    totalAttentionCount: queue.length,
  };
}

/** Show only pending approval aggregates with bounded display fields; a Jira approval wait alone is not an actionable approval. */
function approvalPresentation(approval: ApprovalState): {
  readonly subject: string;
  readonly requestedAction: string;
  readonly evidenceCoordinate?: string;
} | undefined {
  if (approval.status !== "PENDING") return undefined;
  const requestedAction = approval.parkedAction["requestedAction"];
  const subject = approval.parkedAction["subject"];
  const evidenceCoordinate = approval.parkedAction["evidenceCoordinate"];
  if (
    typeof requestedAction !== "string" ||
    requestedAction.length === 0 ||
    requestedAction.length > 16_384 ||
    typeof subject !== "string" ||
    subject.length === 0 ||
    subject.length > 1_024 ||
    (evidenceCoordinate !== undefined &&
      (typeof evidenceCoordinate !== "string" ||
        evidenceCoordinate.length === 0 ||
        evidenceCoordinate.length > 2_048))
  ) return undefined;
  return {
    subject,
    requestedAction,
    ...(evidenceCoordinate === undefined ? {} : { evidenceCoordinate }),
  };
}

/** Classify explicit waits and attention overlays for open work, with approval/input waits taking precedence over degradation. */
function dashboardAttention(item: ProjectJiraItem): {
  readonly category:
    | "approval"
    | "runDegraded";
  readonly severity: "warning" | "urgent";
  readonly groupingKey:
    | "Needs input"
    | "Approval required"
    | "Blocked"
    | "Degraded";
} | undefined {
  if (item.state === "CLOSED" || item.state === "CANCELLED") return undefined;
  if (item.waitKind === "APPROVAL") {
    return {
      category: "approval",
      severity: "warning",
      groupingKey: "Approval required",
    };
  }
  if (item.attention === "NEEDS_INPUT" || item.waitKind === "USER_INPUT") {
    return {
      category: "runDegraded",
      severity: "warning",
      groupingKey: "Needs input",
    };
  }
  if (item.attention === "BLOCKED") {
    return {
      category: "runDegraded",
      severity: "urgent",
      groupingKey: "Blocked",
    };
  }
  if (["AT_RISK", "STALE", "ESCALATED"].includes(item.attention)) {
    return {
      category: "runDegraded",
      severity: item.attention === "ESCALATED" ? "urgent" : "warning",
      groupingKey: "Degraded",
    };
  }
  return undefined;
}

/** Name the requests with open Tasks (ADR-268/270), keeping zero and multiple active requests explicit. */
function dashboardPhase(jira: ProjectJiraProjection): string {
  const active = new Map<string, string>();
  for (const { request, state } of jira.items) {
    if (request !== undefined && state !== "CLOSED" && state !== "CANCELLED") active.set(request.requestId, request.title);
  }
  if (active.size === 0) return "No active request";
  if (active.size === 1) return [...active.values()][0]!;
  return `${active.size} active requests`;
}

/** Derive a bounded presentation ID while keeping full project/work coordinates separately available for authorization. */
function dashboardAttentionId(projectId: string, workItemId: string): string {
  const candidate = `attention:${projectId}:${workItemId}`;
  if (
    candidate.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(candidate)
  ) return candidate;
  // FNV-1a is used only to bound a presentation coordinate. The full project
  // and Work Item IDs remain separately projected and authorization-checked.
  let hash = 2166136261;
  for (const character of candidate) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return `attention:work-item:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/** Encode project and work-item IDs as separate route segments. */
function projectWorkItemRoute(projectId: string, workItemId: string): string {
  return `/project/${encodeURIComponent(projectId)}/item/${encodeURIComponent(workItemId)}`;
}

/** Attach the registered project’s display scope and local authorization generation. */
function projectScope(project: RegisteredProject): JsonObject {
  return {
    organization: project.organization,
    environment: project.environment,
    projectId: project.id,
    projectName: project.name,
    dataClassification: project.dataClassification,
    authorizationGeneration: AUTHORIZATION_GENERATION,
  };
}

/** Order attention groups by the dashboard’s input, approval, blocking and degradation priorities. */
function dashboardGroupOrder(groupingKey: string): number {
  return ["Needs input", "Approval required", "Blocked", "Degraded", "Failed"]
    .indexOf(groupingKey);
}

/** Rank urgent entries above warnings within an attention group. */
function severityOrder(severity: string): number {
  return severity === "urgent" ? 2 : severity === "warning" ? 1 : 0;
}

/**
 * Compact, server-authored view of agent-declared work for Project Chat.
 *
 * A row exists only after an agent has committed a child Task through Jira. The client
 * never infers ownership or activity from chat prose, Feature assignments, runtime
 * processes, or local clocks; it only renders this projection.
 */
export function activeAgentWorkProjection(
  team: ProjectTeam,
  jira: ProjectJiraProjection,
): JsonObject {
  const assignments = activeAgentAssignments(team, jira).map(({ agent, subagentId, task }) => ({
    agent: {
      id: subagentId,
      name: teamAgentName(team, subagentId) ?? agent.name,
      role: agent.role,
      color: agent.color,
    },
    task: activityTask(task),
  }));
  return {
    asOfPosition: jira.asOfPosition,
    activeAgentCount: new Set(assignments.map(({ agent }) => agent.id)).size,
    // The count stays exact when the rows are cut.
    assignmentCount: assignments.length,
    assignments: assignments.slice(0, MAX_ACTIVE_ROWS),
  };
}

/**
 * UI-151/152/162: one bounded, provider-neutral account of the whole roster.
 * Status precedence and Task grouping are decided here from named projections;
 * the renderer never infers that an agent is active from prose or a process.
 */
export function agentActivityProjection(
  team: ProjectTeam,
  jira: ProjectJiraProjection,
  input: AgentActivityProjectionInput = {},
): JsonObject {
  const roster = [
    ...(team.manager === undefined ? [] : [team.manager]),
    ...team.consultants,
  ];
  const managerId = team.manager?.id;
  const runtimeByAgent = new Map(
    input.managerCommunication?.agents?.map((entry) => [entry.agentId, entry]) ?? [],
  );
  // ADR-273: subagent-authored activity rolls up to its profile's row; the Agent's own ID stays separate.
  const byProfile = <T,>(entries: Iterable<readonly [string, T]>): Map<string, T> =>
    new Map([...entries].map(([id, value]) => [id === managerId ? id : subagentProfileId(id), value]));
  const assignments = activeAgentAssignments(team, jira);
  const currentTaskOwners = new Map(assignments.flatMap(({ task, subagentId }) => task.state === "IN_PROGRESS" ? [[task.id, subagentId] as const] : []));
  const currentControls = input.activeAttemptControls?.filter(control => control.workItemId === undefined ||
    currentTaskOwners.get(control.workItemId) === control.agentId) ?? [];
  // A profile's working Task takes precedence over a recovering sibling. The Agent's conversation takes precedence over a Task using its
  // profile; ADR-393 then prefers its human session over the coordinator, regardless of producer order.
  const attemptByAgent = new Map<string, ActiveAgentAttemptControl>();
  const managerConversationPriority = (control: ActiveAgentAttemptControl): number =>
    control.agentId === managerId && control.workItemId === undefined
      ? isHumanSessionIdentity(control.agentAttemptId) ? 2 : 1 : 0;
  for (const control of currentControls) {
    const key = control.agentId === managerId ? control.agentId : subagentProfileId(control.agentId);
    const held = attemptByAgent.get(key);
    if (held !== undefined && key === managerId &&
        managerConversationPriority(held) > managerConversationPriority(control)) continue;
    if (held?.state === "running" && control.state !== "running") continue;
    if (held?.state === "running" && control.state === "running" && key !== managerId &&
        attemptPhasePriority(held) > attemptPhasePriority(control)) continue;
    attemptByAgent.set(key, control);
  }
  // History projectors combine all subagents before ordering, grouping and
  // bounding. Never collapse their history with the latest-value control map.
  const narratives = input.publicNarratives;
  const liveStreams = input.liveStreams;
  const workingOutputs = byProfile(input.workingOutputByAgent ?? []);
  const tasksByAgent = new Map<string, ActiveAgentAssignment[]>();
  for (const assignment of assignments) {
    const current = tasksByAgent.get(assignment.agent.id) ?? [];
    current.push(assignment);
    tasksByAgent.set(assignment.agent.id, current);
  }
  // ADR-276: one profile row can hold several subagents, so each Task carries its own execution truth.
  const runningByTask = new Map(currentControls.flatMap((control) =>
    control.state === "running" && control.workItemId !== undefined ? [[control.workItemId, control] as const] : []));
  const queuedTaskIds = new Set(input.queuedWorkItemIds ?? []);
  const stopping = new Set(currentControls.flatMap(control => control.state === "interruptRequested" &&
    control.workItemId !== undefined ? [control.workItemId] : []));
  const timing = (basis: NonNullable<AgentActivityTask["timing"]>["basis"], since: string | undefined) =>
    since !== undefined && since.length <= 64 && Number.isFinite(Date.parse(since)) ? { timing: { basis, since } } : {};
  const execution = (task: ProjectJiraItem): Pick<AgentActivityTask,
    "execution" | "executionPhase" | "control" | "timing" | "currentActivity"> => {
    if (task.state !== "IN_PROGRESS") return {};
    const running = runningByTask.get(task.id);
    const slot = input.slotProgress?.get(task.id);
    const admission = slot?.kind === "admitted" ? timing("admission", slot.since) : {};
    if (running === undefined) {
      if (stopping.has(task.id)) return { executionPhase: "stopping" };
      if (!queuedTaskIds.has(task.id)) return {};
      return { execution: "queued" as const,
        ...(slot?.kind === "localModel" || slot?.kind === "resource" ? { executionPhase: slot.kind } : {}),
        ...(slot !== undefined && slot.kind !== "admitted" ? timing("queue", slot.since) : {}) };
    }
    const activity = input.currentTaskActivities?.get(task.id);
    const current = activity?.agentId === running.agentId && activity.agentAttemptId === running.agentAttemptId;
    // Each running subagent turn keeps its own exact stop control; a recovering turn has none.
    return { execution: "running" as const, ...admission,
      ...(running.phase === "recovering" || running.phase === "starting" ? { executionPhase: running.phase } : {}),
      ...(running.phase === "recovering" ? {} : {
      control: { agentId: running.agentId, agentAttemptId: running.agentAttemptId, version: running.version },
      ...(current ? {
        ...timing("activity", activity.occurredAt),
        currentActivity: { label: activity.label, occurredAt: activity.occurredAt },
      } : {}),
    }) };
  };
  // P10AGENTWORK-01: a Task that is not running says why, from service facts only: the wait recorded on it
  // with its reason, its owner's unanswered blocker or question, and the prerequisites it waits for that are
  // not closed.
  const itemsById = new Map(jira.items.map((item) => [item.id, item]));
  const stopped = (task: ProjectJiraItem) => {
    const owner = task.assignedTo?.kind === "agent" ? task.assignedTo.id : undefined;
    const ownReport = input.taskReports?.get(task.id);
    const reason = task.waitKind === "NONE" ? "" : taskReasonLine(task.waitReason ?? "");
    const wait = reason.length === 0 ? undefined : { kind: task.waitKind, reason };
    // The newer account of the stop wins: a wait recorded since the owner reported settles the report.
    const report = ownReport !== undefined && owner !== undefined && (ownReport.authorId === owner ||
      ownReport.authorId === subagentProfileId(owner) || subagentProfileId(ownReport.authorId) === owner) &&
      (wait === undefined || Date.parse(ownReport.reportedAt) > Date.parse(task.overlay?.startedAt ?? "")) ? ownReport : undefined;
    const waitingFor = task.dependencyWorkItemIds.flatMap((id) => {
      const prerequisite = itemsById.get(id);
      if (prerequisite === undefined || prerequisite.state === "CLOSED" || prerequisite.state === "CANCELLED") return [];
      // The profile's own name, as its row shows it, without the spawned subagent's suffix.
      const ownerName = prerequisite.assignedTo?.kind === "agent"
        ? teamAgentName(team, subagentProfileId(prerequisite.assignedTo.id)) : undefined;
      return [{ id, title: prerequisite.title, state: prerequisite.state, ...(ownerName === undefined ? {} : { ownerName }) }];
    }).slice(0, MAX_WAITING_FOR);
    return {
      ...(report !== undefined ? { report: { kind: report.kind, summary: report.summary, reportedAt: report.reportedAt },
        ...timing("report", report.reportedAt) } : wait !== undefined ? { wait, ...timing("wait", task.overlay?.startedAt) }
        : { ...timing("state", input.stateSince?.get(task.id)),
          ...(task.state === "VERIFYING" && input.managerReviews?.has(task.id) ? { executionPhase: "managerReview" } : {}) }),
      ...(waitingFor.length === 0 ? {} : { waitingFor }),
    };
  };
  const agents = roster.map((agent) => {
    const tasks = tasksByAgent.get(agent.id) ?? [];
    const isManager = agent.id === managerId;
    const runtime = runtimeByAgent.get(agent.id);
    const activeAttempt = attemptByAgent.get(agent.id);
    const recovery = input.recovery?.findLast(entry => tasks.some(({ task, subagentId }) =>
      task.id === entry.workItemId && task.state === "IN_PROGRESS" && subagentId === entry.agentId));
    const pendingProgress = input.pendingProgress?.filter(entry => (entry.agentId === agent.id && entry.workItemId === undefined && isManager) ||
      tasks.some(({ task, subagentId }) => task.id === entry.workItemId && task.state === "IN_PROGRESS" && subagentId === entry.agentId));
    const status = agentActivityStatus(
      tasks.map(({ task }) => task),
      isManager && input.managerCommunication?.state === "responding"
        ? "responding"
        : runtime?.state ??
          (isManager ? input.managerCommunication?.state : undefined),
      activeAttempt,
      recovery,
      pendingProgress?.some(entry => entry.state === "recovering") ? "recovering" : pendingProgress?.[0]?.state,
      tasks.some(({ task }) => queuedTaskIds.has(task.id)),
      isManager && input.managerCommunication?.retryAt !== undefined,
    );
    const narrative = narratives?.get(agent.id);
    const liveStream = liveStreams?.get(agent.id);
    const workingOutput = workingOutputs.get(agent.id);
    return {
      agent: {
        id: agent.id,
        name: agent.name,
        role: agent.role,
        color: agent.color,
        // STAFF-120: Team matches every runtime selection before trusting status. Keep profile instructions out of activity.
        ...(agent.providerProfileId === undefined ? {} : { providerProfileId: agent.providerProfileId }),
        ...(agent.configuredReasoningEffort === undefined ? {} : { configuredReasoningEffort: agent.configuredReasoningEffort }),
        ...(agent.configuredSpeed === undefined ? {} : { configuredSpeed: agent.configuredSpeed }),
        ...(agent.experimentalContextManagement === undefined ? {} : { experimentalContextManagement: agent.experimentalContextManagement }),
        ...(agent.billing === undefined ? {} : { billing: { ...agent.billing } }),
        ...(agent.runtimeKind === undefined ? {} : { runtimeKind: agent.runtimeKind }),
        ...(agent.configuredModel === undefined
          ? {}
          : { configuredModel: agent.configuredModel }),
        ...(agent.executionBackendId === undefined
          ? {}
          : { executionBackendId: agent.executionBackendId }),
      },
      responsibility: isManager ? "manager" : "consultant",
      status,
      // The app's count must match the rows it shows.
      activeTaskCount: Math.min(tasks.length, MAX_ACTIVE_ROWS),
      tasks: tasks.slice(0, MAX_ACTIVE_ROWS).map(({ task, subagentId }) => {
        const executing = execution(task);
        const summary = { ...activityTask(task), executionAgentId: subagentId };
        if (executing.execution === "running" || executing.executionPhase === "stopping") return { ...summary, ...executing };
        if (task.state === "IN_PROGRESS") {
          if (input.paused?.(agent.id)) return { ...summary, executionPhase: "profilePaused" };
          if (input.paused?.(subagentId)) return { ...summary, executionPhase: "paused" };
          if (executing.execution === "queued") return { ...summary, ...executing };
          const limit = input.usageLimits?.get(task.id);
          if (limit?.signInRequired) return { ...summary, executionPhase: "needsYou", signInRequired: true };
          if (limit) return { ...summary, executionPhase: "needsYou", usageLimit: limit.usageLimit,
            ...(limit.providerResetAt ? { providerResetAt: limit.providerResetAt } : {}) };
          const pending = pendingProgress?.find(progress => progress.workItemId === task.id && progress.agentId === subagentId);
          if (pending?.providerResetAt) return { ...summary, executionPhase: "recovering", providerResetAt: pending.providerResetAt };
          if (pending !== undefined) {
            const slot = input.slotProgress?.get(task.id);
            return { ...summary, executionPhase: pending.state === "recovering" ? "recovering" : "preparing",
              ...(slot?.kind === "admitted" ? timing("admission", slot.since) : {}) };
          }
        }
        const retry = input.taskRetries?.get(task.id);
        const retryable = !isManager && task.state === "IN_PROGRESS" && retry?.agentId === subagentId && retry.workItemId === task.id && retry.expectedVersion === task.version;
        // The explanation is presentation metadata. Keep it out of the retry command's exact capability.
        const details = { ...summary, ...stopped(task),
          ...(task.state === "IN_PROGRESS" && input.recoveryNeedsYou?.has(task.id) ? { executionPhase: "needsYou" as const } : {}) };
        if (!retryable) return details;
        const { requestTooLarge, ...capability } = retry;
        return { ...details, retry: capability, ...(requestTooLarge ? { requestTooLarge } : {}) };
      }),
      narrative:
        narrative?.entries.map((entry) => ({
          narrativeId: entry.narrativeId,
          committedAt: entry.committedAt,
          body: entry.body,
          source: entry.source,
          ...(entry.workItemId === undefined
            ? {}
            : { workItemId: entry.workItemId }),
        })) ?? [],
      narrativeTruncated: narrative?.truncated ?? false,
      liveStream:
        liveStream?.entries.map((entry) => ({
          streamId: entry.streamId,
          committedAt: entry.committedAt,
          kind: entry.kind,
          body: entry.body,
          source: entry.source,
          ...(entry.provisional === undefined
            ? {}
            : { provisional: entry.provisional }),
          ...(entry.truncated === undefined
            ? {}
            : { truncated: entry.truncated }),
          ...(entry.status === undefined ? {} : { status: entry.status }),
          ...(entry.toolCategory === undefined
            ? {}
            : { toolCategory: entry.toolCategory }),
          ...(entry.toolDisplayName === undefined
            ? {}
            : { toolDisplayName: entry.toolDisplayName }),
          ...(entry.durationMs === undefined
            ? {}
            : { durationMs: entry.durationMs }),
          ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
          ...(entry.mcpServerName === undefined ? {} : { mcpServerName: entry.mcpServerName }),
          ...(entry.toolFailure === undefined ? {} : { toolFailure: { ...entry.toolFailure } }),
          ...(entry.toolGroupId === undefined ? {} : { toolGroupId: entry.toolGroupId }),
          ...(entry.toolGroup === undefined ? {} : { toolGroup: { ...entry.toolGroup } }),
          ...(entry.workItemId === undefined
            ? {}
            : { workItemId: entry.workItemId }),
          ...(entry.agentId === undefined ? {} : { agentId: entry.agentId }),
        })) ?? [],
      liveStreamTruncated: liveStream?.truncated ?? false,
      ...(workingOutput === undefined ||
          activeAttempt?.state !== "running" ||
          activeAttempt.phase === "recovering" ||
          activeAttempt.agentAttemptId !== workingOutput.attemptId
        ? {}
        : {
            workingOutput: {
              agentAttemptId: workingOutput.attemptId,
              files: workingOutput.files,
              fileCount: workingOutput.fileCount,
            },
          }),
      ...(activeAttempt?.state !== "running" || activeAttempt.phase === "recovering"
        ? {}
        : {
            control: {
              agentId: activeAttempt.agentId,
              agentAttemptId: activeAttempt.agentAttemptId,
              version: activeAttempt.version,
              ...(activeAttempt.workItemId === undefined ? {} : { workItemId: activeAttempt.workItemId }),
            },
          }),
      ...(runtime !== undefined
        ? {
            observedAt: runtime.observedAt,
            ...(runtime.reasonCode === undefined || status !== "failed" && status !== "attention" &&
                !(status === "starting" && runtime.reasonCode === "PROJECT_RUNTIME_OLLAMA_WAITING")
              ? {}
              : { reasonCode: runtime.reasonCode }),
          }
        : isManager && input.managerCommunication !== undefined
          ? {
              observedAt: input.managerCommunication.observedAt,
              ...(input.managerCommunication.reasonCode === undefined || status !== "failed" && status !== "attention" &&
                  !(status === "starting" && input.managerCommunication.reasonCode === "PROJECT_RUNTIME_OLLAMA_WAITING")
                ? {}
                : { reasonCode: input.managerCommunication.reasonCode }),
            }
        : {}),
      ...(isManager && input.managerObservedActivity !== undefined
        ? { observed: input.managerObservedActivity }
        : {}),
      ...(recovery?.reasonCode === undefined || status !== "attention" || recovery.step !== "blocked"
        ? {} : { reasonCode: recovery.reasonCode, observedAt: recovery.observedAt }),
    };
  });
  const activeStatuses = new Set<AgentActivityStatus>([
    "recovering",
    "starting",
    "responding",
    "assigned",
    "working",
    "checking",
    "awaitingReview",
    "attention",
  ]);
  return {
    asOfPosition: jira.asOfPosition,
    rosterCount: agents.length,
    activeAgentCount: agents.filter(({ status }) => activeStatuses.has(status)).length,
    agents,
    ...(input.teamActivity === undefined ? {} : { teamActivity: {
      projectId: input.teamActivity.projectId,
      entries: input.teamActivity.entries.map((entry) => ({ ...entry })),
      truncated: input.teamActivity.truncated,
    } }),
  };
}

/** Join active Task assignments to current roster members and request titles, ordered by roster then Task key. */
function activeAgentAssignments(
  team: ProjectTeam,
  jira: ProjectJiraProjection,
): readonly ActiveAgentAssignment[] {
  const roster = [
    ...(team.manager === undefined ? [] : [team.manager]),
    ...team.consultants,
  ];
  const agents = new Map(roster.map((agent, order) => [agent.id, { agent, order }]));
  return jira.items
    .filter(
      (item) =>
        ACTIVE_TASK_STATES.has(item.state) &&
        item.assignedTo?.kind === "agent" &&
        agents.has(subagentProfileId(item.assignedTo.id)),
    )
    .map((item) => {
      const rostered = agents.get(subagentProfileId(item.assignedTo!.id))!;
      return {
        agent: rostered.agent,
        subagentId: item.assignedTo!.id,
        order: rostered.order,
        task: {
          ...item,
          ...(item.request === undefined ? {} : { featureTitle: item.request.title }),
        },
      };
    })
    .sort(
      (left, right) =>
        left.order - right.order || left.task.key.localeCompare(right.task.key),
    );
}

/** Carry Task lifecycle and attention separately so a waiting Task does not imply an unavailable agent. */
function activityTask(task: ProjectJiraItem & { readonly featureTitle?: string }) {
  return {
    id: task.id,
    key: task.key,
    title: task.title,
    state: task.state,
    attention: task.attention,
    ...(task.featureTitle === undefined
      ? {}
      : { featureTitle: task.featureTitle }),
  };
}

/** Prioritize exact recovery and running-attempt observations; assigned Jira work alone cannot establish that an agent is executing. */
function agentActivityStatus(
  tasks: readonly ProjectJiraItem[],
  managerCommunication?: NonNullable<
    AgentActivityProjectionInput["managerCommunication"]
  >["state"],
  activeAttempt?: ActiveAgentAttemptControl,
  recovery?: AgentRecoveryObservation,
  pendingProgress?: "starting" | "recovering",
  queued = false,
  automaticStartRetry = false,
): AgentActivityStatus {
  if (activeAttempt?.state === "running" && activeAttempt.phase === "recovering") return "recovering";
  if (managerCommunication === "responding") return "responding";
  if (activeAttempt?.state === "running" && activeAttempt.phase === "starting") {
    return "starting";
  }
  if (activeAttempt?.state === "running") {
    return "working";
  }
  if (pendingProgress !== undefined) return pendingProgress;
  if (automaticStartRetry) return "recovering";
  if (queued) return "assigned";
  if (activeAttempt === undefined && recovery !== undefined && recovery.step !== "reconnected") {
    return recovery.step === "blocked" ? "attention" : "recovering";
  }
  if (managerCommunication === "failed") return "failed";
  if (managerCommunication === "starting") return "starting";
  // Questions, blockers and review waits belong to individual Tasks. They do
  // not make their owner unavailable for other work or change its runtime halo.
  // IN_PROGRESS is the durable Jira lifecycle chosen by the Project Lead. It
  // does not prove that this consultant owns the currently executing provider
  // turn: an exact activation can be waiting behind earlier work. Only the
  // active-attempt projection may label an agent as working.
  if (tasks.length > 0) return "assigned";
  return managerCommunication === "ready" ? "ready" : "idle";
}

/** A profile doing useful work stays active when another of its Tasks is reconnecting or stopping. */
function attemptPhasePriority(control: ActiveAgentAttemptControl): number {
  return control.phase === "recovering" ? 0 : control.phase === "starting" ? 1 : 2;
}

/** Seed a newly registered project’s cockpit with team setup and an empty room before committed project facts are projected. */
export function projectShellProjection(
  tenantId: string,
  project: RegisteredProject,
  now: string,
): JsonObject {
  const channelId = projectRoomChannelId(tenantId, project.id);
  return {
    projectionModelVersion: PROJECT_SHELL_MODEL_VERSION,
    scope: {
      organization: project.organization,
      environment: project.environment,
      projectId: project.id,
      projectName: project.name,
      dataClassification: project.dataClassification,
      authorizationGeneration: AUTHORIZATION_GENERATION,
    },
    projects: [
      { id: project.id, name: project.name, attentionCount: 0, teamPreview: projectTeamPreview(project.team) },
    ],
    loadedProjectId: project.id,
    channels: [
      {
        id: channelId,
        name: "Project room",
        kind: "projectRoom",
        unreadCount: 0,
        needsDecisionCount: 0,
      },
    ],
    selectedChannelId: channelId,
    selectedChannelVersion: 1,
    crossProjectAttentionCount: 0,
    committed: [],
    teamConversations: [],
    provisional: [],
    phases: [],
    now,
    brief: {
      projectId: project.id,
      asOf: now,
      segments: [],
      dropped: [],
      stale: false,
    },
    intervention: { outcome: { status: "idle" } },
    availableInterventions: [],
    dashboard: {
      cards: [
        {
          projectId: project.id,
          projectName: project.name,
          phase: "Team setup",
          activeRunCount: 0,
          openWorkItemCount: 0,
          attentionCount: 0,
          budgetState: "Not configured",
          route: `/project/${encodeURIComponent(project.id)}`,
          scope: {
            organization: project.organization,
            environment: project.environment,
            projectId: project.id,
            projectName: project.name,
            dataClassification: project.dataClassification,
            authorizationGeneration: AUTHORIZATION_GENERATION,
          },
        },
      ],
      queue: [],
      totalAttentionCount: 0,
    },
  };
}

/** Replace project scope and navigation from the current registry, carrying valid attention counts and a detached team projection. */
export function enrichWithProjectRegistry(
  projection: JsonObject,
  registry: ProjectRegistryState,
  loadedProjectId: string,
): JsonObject {
  const loaded = registry.projects.find(({ id }) => id === loadedProjectId);
  if (loaded === undefined) throw new Error("PROJECT_REGISTRY_SCOPE_MISSING");
  const attention = new Map<string, number>();
  const dashboard = projection["dashboard"];
  const dashboardObject =
    typeof dashboard === "object" &&
    dashboard !== null &&
    !Array.isArray(dashboard)
      ? (dashboard as JsonObject)
      : undefined;
  const dashboardCards =
    dashboardObject !== undefined && Array.isArray(dashboardObject["cards"])
      ? dashboardObject["cards"]
      : undefined;
  const projectedProjects = dashboardCards ?? projection["projects"];
  if (Array.isArray(projectedProjects)) {
    for (const candidate of projectedProjects) {
      if (
        typeof candidate !== "object" ||
        candidate === null ||
        Array.isArray(candidate)
      ) continue;
      const id = candidate["projectId"] ?? candidate["id"];
      const count = candidate["attentionCount"];
      if (
        typeof id === "string" &&
        Number.isSafeInteger(count) &&
        (count as number) >= 0
      ) {
        attention.set(id, count as number);
      }
    }
  }
  return {
    ...projection,
    scope: {
      organization: loaded.organization,
      environment: loaded.environment,
      projectId: loaded.id,
      projectName: loaded.name,
      dataClassification: loaded.dataClassification,
      authorizationGeneration: AUTHORIZATION_GENERATION,
    },
    projects: registry.projects.map((project) => ({
      id: project.id,
      name: project.name,
      attentionCount: attention.get(project.id) ?? 0,
      teamPreview: projectTeamPreview(project.team),
    })),
    loadedProjectId: loaded.id,
    registryVersion: registry.version,
    projectRevision: loaded.revision,
    workspaceTeam: JSON.parse(JSON.stringify(loaded.team)) as JsonObject,
  };
}

/** Create missing or obsolete shell projections for the authorized subject, retaining shells already at the current model version. */
export async function reconcileProjectShells(
  registry: ProjectRegistryState,
  projections: SqliteCockpitProjectionStore,
  subjectId: string,
  now: () => string,
): Promise<void> {
  for (const project of registry.projects) {
    const existing = await projections.read({
      tenantId: registry.tenantId,
      subjectId,
      projectId: project.id,
    });
    if (
      existing !== undefined &&
      hasCurrentProjectShellModel(existing.projection)
    ) {
      continue;
    }
    projections.replace({
      tenantId: registry.tenantId,
      projectId: project.id,
      version: existing === undefined ? 1 : existing.version + 1,
      authorizationGeneration: AUTHORIZATION_GENERATION,
      updatedAt: now(),
      projection: projectShellProjection(registry.tenantId, project, now()),
      authorizedSubjectIds: [subjectId],
    });
  }
}

/** Check the shell model marker only; this is not validation of every projected field. */
function hasCurrentProjectShellModel(projection: unknown): boolean {
  if (
    typeof projection !== "object" ||
    projection === null ||
    Array.isArray(projection)
  ) {
    return false;
  }
  return (projection as Record<string, unknown>)["projectionModelVersion"] ===
    PROJECT_SHELL_MODEL_VERSION;
}
