/** Render committed work with local status filtering, tree expansion and on-demand Task detail. */

import { LIFECYCLE_LABELS } from "./task-stage-labels.js";
import { teamAgentLabel } from "../core/subagent.js";
import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from "react";
import type { AgentActivityProjection, AgentActivityTask } from "../core/agent-activity.js";
import { TaskTime, taskLine, taskStatus, taskTone, withProviderLabel } from "./task-execution.js";
import type {
  WorkHierarchyItem,
  WorkHierarchyLifecycle,
  WorkHierarchyProjection,
} from "../core/work-hierarchy.js";
import type { TaskWorkingSetAuditView } from "../core/task-working-set-audit.js";
import { FactoryIcon, type WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import type { TaskUsageClientPort } from "../core/task-usage-port.js";
import type { HumanWaitDefault } from "../core/agent-question.js";
import type { ProjectPlanDecision } from "../core/project-plan.js";
import { TaskExecution } from "./TaskExecution.js";
import { TaskUsagePanel } from "./TaskUsagePanel.js";
import { TaskAgentToolCallsPanel } from "./TaskAgentToolCallsPanel.js";
import { ReportBody, RequestResults, resolutionText, TaskEvidence, type WorkResultContext } from "./WorkResult.js";
import { useTaskDetail, withTaskDetail } from "./work-task-detail.js";
import { WorkRecovery, type WorkRecoveryContext } from "./WorkRecovery.js";
import { EXECUTION_LABELS, EXECUTION_STATES, workExecution, type ExecutionState } from "./plan-execution.js";
import "./work-execution.css";
import "./work-hierarchy.css";
import { PlanningBoard } from "./PlanningBoard.js";
import type { PlanLayout, PlanView } from "./plan-tabs.js";

export interface WorkHierarchyViewProps {
  readonly humanWaitDefaults?: readonly HumanWaitDefault[] | undefined;
  readonly projection: WorkHierarchyProjection;
  readonly results?: WorkResultContext | undefined;
  readonly agentActivity?: AgentActivityProjection | undefined;
  readonly recovery?: WorkRecoveryContext | undefined;
  readonly agents: readonly WorkspaceAgent[];
  readonly activeWorkItemRoute?: string;
  /** UI-133: open this item's detail in its own workspace tab. */
  readonly onOpenWorkItem?: (item: WorkHierarchyItem) => void;
  /** Work item ids that already own a detail tab, so the tree can mark them. */
  readonly openWorkItemIds?: readonly string[];
  /** ADR-311/312: the human's typed decisions on a submitted phase or a proposed plan change. */
  readonly onPlanDecision?: (decision: ProjectPlanDecision) => Promise<boolean>;
  /** The Work tab lists Tasks; the planning board shows only in Plan mode, which passes "plan". */
  readonly mode?: "tasks" | "plan";
  /** Plan mode: leaves it, from the plan's own row. */
  readonly onClosePlan?: () => void;
  /** Plan mode: the layout to show, and its tabs, which include the diagram tabs (ADR-315). */
  readonly planView?: PlanLayout;
  readonly onPlanView?: (view: PlanView) => void;
  /** The project whose status filter this view keeps across tabs and restarts; without it the filter lasts only while mounted. */
  readonly projectId?: string;
}

const LIFECYCLES = Object.keys(LIFECYCLE_LABELS) as WorkHierarchyLifecycle[];

// A project may show hundreds of Tasks. Reuse the same decorative glyph across list renders.
const ownerIcon = <FactoryIcon name="user" size={14} />;

/** Activity is bounded. Never carry a former owner's turn or another snapshot into a Task's status. */
function useTaskActivity(position: string, activity: AgentActivityProjection | undefined) {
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

function WorkStatus({ item, activity, state = workExecution(item, activity) }: {
  readonly item: WorkHierarchyItem;
  readonly activity: AgentActivityTask | undefined;
  readonly state?: ExecutionState | undefined;
}) {
  const stage = LIFECYCLE_LABELS[item.state];
  const fallback = state === "failed" || state === "blocked" || state === "waitingOnYou" ||
    state === "waiting" || (state === "stopped" && item.state === "CLOSED");
  const tone = activity ? taskTone(activity) : state === "failed" || state === "blocked" ? "blocked" : fallback ? "waiting" : undefined;
  return <span className="work-tree__state" data-state={item.state}
    data-tone={tone} data-execution={state} title={`Task stage · ${stage}`}>
    {activity ? taskStatus(activity) : fallback ? EXECUTION_LABELS[state] : stage}
  </span>;
}

function WorkExecution({ activity }: { readonly activity: AgentActivityTask }) {
  const line = taskLine(activity);
  if (line === undefined && activity.timing === undefined) return null;
  return <span className="work-execution">
    <TaskTime className="work-execution__age" task={activity} />
    {line !== undefined && <span className="work-execution__step" title={line}>{line}</span>}
  </span>;
}

/**
 * The Work tab's status filter is kept per project, so it survives switching tabs and restarting. It is a
 * restorable presentation cache (UI-106), never project state, and a missing or unreadable cache shows every
 * status.
 */
const STATUS_FILTER_STORAGE_KEY = "orchestra.work.statusFilter.v1";
const MAX_STATUS_FILTER_PROJECTS = 20;

/** The saved per-project filters, oldest first. */
function savedStatusFilters(): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(STATUS_FILTER_STORAGE_KEY) ?? "{}");
    return saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
  } catch { return {}; }
}

/** The project's saved statuses in their usual order, or every status. */
function readStatusFilter(projectId: string | undefined): readonly WorkHierarchyLifecycle[] {
  const saved = projectId === undefined ? undefined : savedStatusFilters()[projectId];
  return Array.isArray(saved) ? LIFECYCLES.filter((state) => saved.includes(state)) : LIFECYCLES;
}

/** Saves the project's statuses as its most recent entry, keeping the cache small. */
function saveStatusFilter(projectId: string | undefined, states: readonly WorkHierarchyLifecycle[]): void {
  if (projectId === undefined) return;
  try {
    const { [projectId]: _previous, ...others } = savedStatusFilters();
    const kept = Object.entries(others).slice(-(MAX_STATUS_FILTER_PROJECTS - 1));
    window.localStorage.setItem(STATUS_FILTER_STORAGE_KEY, JSON.stringify(Object.fromEntries([...kept, [projectId, states]])));
  } catch { /* An unavailable cache only means the filter is not remembered. */ }
}

/** Native disclosure and labeled checkboxes keep multi-selection keyboard accessible. */
function WorkStatusFilter({ selected, onChange }: {
  readonly selected: readonly WorkHierarchyLifecycle[];
  readonly onChange: (states: readonly WorkHierarchyLifecycle[]) => void;
}) {
  const disclosure = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const menu = disclosure.current!;
    // Close after the outside click, so collapsing this in-flow panel cannot move its target before activation.
    const dismiss = (event: MouseEvent): void => {
      if (event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    };
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || !menu.open) return;
      event.stopPropagation();
      menu.open = false;
      menu.querySelector("summary")?.focus();
    };
    menu.ownerDocument.addEventListener("click", dismiss);
    menu.addEventListener("keydown", escape);
    return () => {
      menu.ownerDocument.removeEventListener("click", dismiss);
      menu.removeEventListener("keydown", escape);
    };
  }, []);
  const all = selected.length === LIFECYCLES.length;
  const summary = all ? "All" : selected.length === 0 ? "None" : selected.length <= 2
    ? LIFECYCLES.filter((state) => selected.includes(state)).map((state) => LIFECYCLE_LABELS[state]).join(", ")
    : `${selected.length} of ${LIFECYCLES.length}`;
  return <details ref={disclosure} className="work-status-filter">
    <summary title="Filter by saved Task stage">Stage: {summary}</summary>
    <fieldset>
      <legend>Task stage</legend>
      <div className="work-status-filter__actions">
        <button type="button" disabled={all} onClick={() => onChange(LIFECYCLES)}>Show all statuses</button>
        <button type="button" disabled={selected.length === 0} onClick={() => onChange([])}>Clear selection</button>
      </div>
      <div className="work-status-filter__choices">
        {LIFECYCLES.map((state) => <label key={state}>
          <input type="checkbox" checked={selected.includes(state)} onChange={(event) => onChange(
            event.target.checked ? [...selected, state] : selected.filter((value) => value !== state),
          )} />
          {LIFECYCLE_LABELS[state]}
        </label>)}
      </div>
      <small>In progress includes queued and paused Tasks.</small>
    </fieldset>
  </details>;
}

const ACTION_LABELS = {
  work: "Build or investigate",
  publishPreview: "Publish managed Preview",
  verifyPreview: "Verify managed Preview",
} as const;

const ARTIFACT_LABELS = {
  evidenceOnly: "Evidence only",
  workspaceChanges: "Workspace changes",
  projectOutput: "Project output",
} as const;

const OVERLAY_LABELS = {
  waiting: "Waiting",
  blocked: "Blocked",
  atRisk: "At risk",
  stale: "Stale",
} as const;

/** Display projected Tasks grouped by request (ADR-268/270), or in Plan mode the planning board (ADR-312), opening detail tabs through the supplied callback. */
export function WorkHierarchyView({
  projection,
  humanWaitDefaults,
  results,
  agentActivity,
  recovery,
  agents,
  activeWorkItemRoute,
  onOpenWorkItem,
  openWorkItemIds,
  onPlanDecision,
  mode = "tasks",
  onClosePlan,
  planView,
  onPlanView,
  projectId,
}: WorkHierarchyViewProps) {
  const activityFor = useTaskActivity(projection.asOfPosition, agentActivity);
  const statusPrefix = useId();
  const plan = projection.plan;
  const byPhase = mode === "plan" && plan !== undefined;
  // ADR-268/270: Tasks from one request share one request row, placed where its
  // first Task appears; Tasks without a request are top-level.
  type Root = { readonly kind: "item"; readonly item: WorkHierarchyItem } |
    { readonly kind: "request"; readonly requestId: string; readonly title: string; readonly items: WorkHierarchyItem[] };
  const roots: Root[] = [];
  const requestRoots = new Map<string, Extract<Root, { kind: "request" }>>();
  for (const item of projection.items) {
    const request = item.request;
    if (request === undefined) { roots.push({ kind: "item", item }); continue; }
    const existing = requestRoots.get(request.requestId);
    if (existing !== undefined) { existing.items.push(item); continue; }
    const group = { kind: "request" as const, requestId: request.requestId, title: request.title, items: [item] };
    requestRoots.set(request.requestId, group);
    roots.push(group);
  }

  /** Resolve the projected assignee’s display name, retaining its exact ID when roster metadata is absent. */
  const ownerLabel = (item: WorkHierarchyItem): string => {
    if (item.assignedTo === null) return "Unassigned";
    return teamAgentLabel(agents, item.assignedTo.id) ?? item.assignedTo.id;
  };

  // Ephemeral per-view request expansion. Every request starts expanded; entries
  // record only deliberate reader overrides and survive projection refreshes.
  const [expansion, setExpansion] = useState<Readonly<Record<string, boolean>>>({});
  // A search opens matching groups temporarily. Clearing it restores the reader's original tree.
  const searchField = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState({ projectId, value: "" });
  const query = search.projectId === projectId ? search.value : "";
  const terms = query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  const searching = terms.length > 0;
  const [searchExpansion, setSearchExpansion] = useState<Readonly<Record<string, boolean>>>({});
  const setQuery = (value: string) => {
    setSearch({ projectId, value });
    setSearchExpansion({});
  };
  const clearSearch = () => {
    setQuery("");
    searchField.current?.focus();
  };
  // Filtering is never reset by a projection refresh, and the project's choice is remembered across tabs and restarts.
  const [selectedStatuses, setStatuses] = useState<readonly WorkHierarchyLifecycle[]>(() => readStatusFilter(projectId));
  // Activity is a transient filter within the selected stages. Never silently hide new work on the next visit.
  const [execution, setExecution] = useState<ExecutionState>();
  const setSelectedStatuses = (states: readonly WorkHierarchyLifecycle[]): void => {
    setStatuses(states);
    setExecution(undefined);
    saveStatusFilter(projectId, states);
  };
  const groups = new Map<string, ExecutionState>();
  const counts = new Map<ExecutionState, number>();
  if (!byPhase) {
    for (const item of projection.items) {
      if (!selectedStatuses.includes(item.state)) continue;
      if (searching) {
        // Only the visible Task index is searched. Never fetch closed Task details or scan reports.
        const text = [item.title, item.key, item.id, ownerLabel(item), item.assignedTo?.id,
          item.request?.title, item.request?.requestId].join(" ").toLowerCase();
        if (!terms.every(term => text.includes(term))) continue;
      }
      const state = workExecution(item, activityFor(item));
      groups.set(item.id, state);
      counts.set(state, (counts.get(state) ?? 0) + 1);
    }
  }
  const shown = execution === undefined ? groups.size : counts.get(execution) ?? 0;
  const filtered = searching || execution !== undefined || selectedStatuses.length !== LIFECYCLES.length;
  const matches = (item: WorkHierarchyItem): boolean => execution === undefined ? groups.has(item.id) : groups.get(item.id) === execution;
  // Group before filtering so a hidden first Task cannot reorder requests or change their totals.
  const visibleRoots = roots.filter((root) => root.kind === "request" ? root.items.some(matches) : matches(root.item));

  const onlyClosed = visibleRoots.length === 0 && roots.length > 0 && !projection.truncated &&
    selectedStatuses.length === LIFECYCLES.length - 1 && !selectedStatuses.includes("CLOSED") &&
    projection.items.every(item => item.state === "CLOSED");

  const openIds = new Set(openWorkItemIds ?? []);

  /** Render one Task row with server-projected state, ownership and correspondence. */
  const renderNode = (item: WorkHierarchyItem, depth: number): ReactElement => {
    const opened = openIds.has(item.id);
    const owner = ownerLabel(item);
    const activity = activityFor(item);
    const statusId = statusPrefix + item.id;
    return (
      <div
        key={item.id}
        className="work-tree__node"
        role="treeitem"
        aria-level={depth + 1}
        data-level="task"
        data-depth={depth}
        data-work-item={item.id}
        data-correspondence-active={
          item.correspondence?.workItemRoute === activeWorkItemRoute ? "true" : undefined
        }
      >
        <div
          className="work-tree__row"
          data-level="task"
          data-opened={opened ? "true" : undefined}
          data-has-activity={activity === undefined ? undefined : "true"}
          data-attention={item.overlay !== undefined ? "true" : undefined}
        >
          {/* The row itself opens the Task; an opened row is marked, so no second Open button. */}
          <button
            type="button"
            className="work-tree__disclosure"
            aria-label={`${item.title}, Task ${item.key}${opened ? ", open in a tab" : ""}`}
            aria-describedby={statusId}
            title={item.title}
            onClick={() => onOpenWorkItem?.(item)}
          >
            <span className="work-tree__twisty" data-leaf="true" aria-hidden="true" />
            <span className="work-tree__label">
              <span className="work-tree__title">{item.title}</span>
              <span className="work-tree__meta">
                <span className="work-tree__kind">Task · {item.key}</span>
                <span className="work-tree__owner" title={owner}>{ownerIcon}<span>{owner}</span></span>
              </span>
            </span>
            <span className="work-tree__trail" id={statusId}>
              <span className="sr-only">{item.assignedTo ? "Assigned to " + owner : owner}. </span>
              <WorkStatus item={item} activity={activity} state={groups.get(item.id)} />
              {activity !== undefined && <WorkExecution activity={activity} />}
            </span>
          </button>
          <WorkRecovery context={recovery} activity={activity} item={item} agents={agents} />
        </div>
      </div>
    );
  };

  /** Render one request row whose children are the flat Tasks it filed; it has no lifecycle of its own. */
  const renderRequest = (group: Extract<Root, { kind: "request" }>): ReactElement => {
    const key = `request:${group.requestId}`;
    const expanded = (searching ? searchExpansion : expansion)[key] ?? true;
    const toggle = searching ? setSearchExpansion : setExpansion;
    const closed = group.items.filter(({ state }) => state === "CLOSED").length;
    const visibleItems = group.items.filter(matches);
    const title = group.title || group.items[0]!.title;
    return (
      <div key={key} className="work-tree__node" role="treeitem" aria-level={1} aria-expanded={expanded}
        data-level="request" data-depth={0} data-request={group.requestId}>
        <div className="work-tree__row" data-level="request">
          <button type="button" className="work-tree__disclosure"
            aria-label={`${expanded ? "Collapse" : "Expand"} request ${title}`}
            aria-expanded={expanded} title={title}
            onClick={() => toggle((current) => ({ ...current, [key]: !expanded }))}>
            <span className="work-tree__twisty" aria-hidden="true" />
            <span className="work-tree__label">
              <span className="work-tree__title">{title}</span>
              <span className="work-tree__meta">
                <span className="work-tree__kind">Request · {group.items.length} {group.items.length === 1 ? "Task" : "Tasks"}</span>
                {visibleItems.length !== group.items.length && <span className="work-tree__filtered-count">{visibleItems.length} shown</span>}
              </span>
            </span>
            <span className="work-tree__trail">
              <progress className="work-tree__meter" aria-hidden="true" value={closed} max={group.items.length}
                data-complete={closed === group.items.length ? "true" : undefined} />
              <span className="work-tree__progress" aria-label={`${closed} of ${group.items.length} Tasks closed`}>{closed}/{group.items.length}</span>
            </span>
          </button>
        </div>
        {expanded && (
          <div className="work-tree__children" role="group">
            {results !== undefined && group.items.some(item => item.submissions.length > 0 || item.detail === "summary" ||
              item.latestResolution != null) && (
              <RequestResults title={title} items={group.items} results={results} onOpenWorkItem={onOpenWorkItem} />
            )}
            {visibleItems.map((item) => renderNode(item, 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="work-hierarchy" data-task-list={!byPhase || undefined} aria-label="Project work hierarchy">
      {!byPhase && (
        <header className="work-hierarchy__header" data-as-of={projection.asOfPosition}>
          <div className="work-heading">
            <h1 title={`Snapshot through project event ${projection.asOfPosition}`}>Work</h1>
            <span className="work-heading__count" role="status" aria-atomic="true">
              {filtered ? `${shown} of ` : ""}{projection.items.length} {projection.items.length === 1 ? "Task" : "Tasks"}
            </span>
            <p className="sr-only">
              The Tasks the Agent filed, who works on each, what each must deliver, and the results.
            </p>
          </div>
          {(roots.length > 0 || filtered) && <WorkStatusFilter selected={selectedStatuses} onChange={setSelectedStatuses} />}
          {roots.length > 0 && <div className="work-search">
            <FactoryIcon name="search" size={16} />
            <input type="search" ref={searchField} value={query} autoComplete="off" spellCheck={false}
              placeholder="Find by title, ID or owner" aria-label="Search Tasks by title, ID, owner or request"
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape" && query) {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery("");
                }
              }} />
            {query && <button type="button" aria-label="Clear Task search" title="Clear search"
              onClick={clearSearch}><FactoryIcon name="x" size={15} /></button>}
          </div>}
        </header>
      )}

      {byPhase ? (
        // Plan mode shows only the plan; Tasks filed outside it stay in the Work tab.
        <PlanningBoard plan={plan} items={projection.items} agents={agents} humanWaitDefaults={humanWaitDefaults}
          activityFor={agentActivity === undefined ? undefined : activityFor}
          {...(projection.playbooks === undefined ? {} : { playbooks: projection.playbooks })}
          {...(onOpenWorkItem === undefined ? {} : { onOpenWorkItem })}
          {...(onPlanDecision === undefined ? {} : { onPlanDecision })}
          {...(onClosePlan === undefined ? {} : { onClose: onClosePlan })}
          {...(planView === undefined ? {} : { view: planView })}
          {...(onPlanView === undefined ? {} : { onView: onPlanView })} />
      ) : (<>
      {(counts.size > 1 || execution !== undefined) && <div className="work-filters">
        <div className="work-filters__live" role="group" aria-label="Filter Tasks by current activity">
          <button type="button" aria-pressed={execution === undefined} onClick={() => setExecution(undefined)}>
            All <span>{groups.size}</span>
          </button>
          {EXECUTION_STATES.filter(state => counts.has(state) || execution === state).map(state => (
            <button type="button" key={state} data-execution={state} aria-pressed={execution === state} onClick={() => setExecution(state === execution ? undefined : state)}>
              {state === "done" ? "Closed" : EXECUTION_LABELS[state]} <span>{counts.get(state) ?? 0}</span>
            </button>
          ))}
        </div>
      </div>}

      {projection.truncated && (
        <p className="work-hierarchy__notice" role="status">
          Older Tasks aren&apos;t shown here.
        </p>
      )}

      {roots.length === 0 ? (
        <section className="work-hierarchy__empty">
          <strong>No work has been filed yet</strong>
          <p>Tasks the Agent or you assign will appear here.</p>
        </section>
      ) : visibleRoots.length === 0 && searching ? (
        <section className="work-hierarchy__empty" role="status">
          <strong>No matching Tasks</strong>
          <p>Try another title, Task ID, owner or request.</p>
          <button type="button" onClick={clearSearch}>Clear search</button>
          {(execution !== undefined || selectedStatuses.length !== LIFECYCLES.length) &&
            <button type="button" onClick={() => setSelectedStatuses(LIFECYCLES)}>Search all stages and activity</button>}
        </section>
      ) : visibleRoots.length === 0 && execution !== undefined ? (
        <section className="work-hierarchy__empty" role="status">
          <strong>No Tasks match this activity now</strong>
          <button type="button" onClick={() => setExecution(undefined)}>Show all activity</button>
        </section>
      ) : onlyClosed ? (
        <section className="work-hierarchy__empty" role="status">
          <strong>No open Tasks</strong>
          <p>{projection.items.length.toLocaleString()} {projection.items.length === 1 ? "Task is" : "Tasks are"} closed.</p>
          <button type="button" onClick={() => setSelectedStatuses(LIFECYCLES)}>Show closed Tasks</button>
        </section>
      ) : visibleRoots.length === 0 ? (
        <section className="work-hierarchy__empty" role="status">
          <strong>{selectedStatuses.length === 0 ? "No statuses selected" : "No tasks match the selected statuses"}</strong>
          <p>Select a status or show all statuses to see more work.</p>
          <button type="button" onClick={() => setSelectedStatuses(LIFECYCLES)}>Show all statuses</button>
        </section>
      ) : (
        <div className="work-tree" role="tree" aria-label="Tasks">
          {visibleRoots.map((root) => root.kind === "request" ? renderRequest(root) : renderNode(root.item, 0))}
        </div>
      )}
      </>)}
    </section>
  );
}

/**
 * UI-133/UI-159: the full record for one Work item, rendered in its own workspace
 * tab. The list carries titles and status only; every long Manager-authored field
 * lives here so browsing the work never scrolls past a paragraph.
 */
export function WorkItemDetailView({
  projection,
  results,
  agentActivity,
  recovery,
  workItemId,
  agents,
  loadTaskWorkingSetAudit,
  onOpenThread,
  taskUsage,
}: {
  readonly projection: WorkHierarchyProjection;
  readonly results?: WorkResultContext | undefined;
  readonly agentActivity?: AgentActivityProjection | undefined;
  readonly recovery?: WorkRecoveryContext | undefined;
  readonly workItemId: string;
  readonly agents: readonly WorkspaceAgent[];
  /** ADR-256: the project-bound usage client for this Task's token view. */
  readonly taskUsage?: { readonly projectId: string; readonly client: TaskUsageClientPort };
  readonly loadTaskWorkingSetAudit?: (
    taskId: string,
  ) => Promise<TaskWorkingSetAuditView | null>;
  readonly onOpenThread?: (threadRoute: string) => void;
  readonly onOpenWorkItem?: (item: WorkHierarchyItem) => void;
}) {
  const listed = projection.items.find(({ id }) => id === workItemId);
  const activityFor = useTaskActivity(projection.asOfPosition, agentActivity);
  const activity = listed === undefined ? undefined : activityFor(listed);
  // ADR-375: a closed Task comes as a summary, and an old one may be left out of the list; its details load when its tab opens.
  const detail = useTaskDetail(taskUsage, workItemId, listed?.version, listed === undefined || listed.detail === "summary");
  const item = listed === undefined ? detail.item : listed.detail === "summary" && detail.item !== undefined ? withTaskDetail(listed, detail.item) : listed;
  if (item === undefined) {
    return (
      <section className="work-detail work-detail--absent" aria-label="Work item detail">
        {detail.status === "failed" ? (
          <p role="alert">This Task could not be loaded. <button type="button" onClick={detail.retry}>Try again</button></p>
        ) : <p role="status" title={`Up to date through project event ${projection.asOfPosition}`}>
          {detail.status === "loading" ? "Loading this Task…"
            : "This Task is no longer in the Work list. It may have been replaced or moved out of view."}
        </p>}
      </section>
    );
  }

  /** Resolve the projected assignee’s display name, retaining its exact ID when roster metadata is absent. */
  const ownerLabel = (candidate: WorkHierarchyItem): string => {
    if (candidate.assignedTo === null) return "Unassigned";
    return (
      teamAgentLabel(agents, candidate.assignedTo.id) ??
      candidate.assignedTo.id
    );
  };

  return (
    <section className="work-detail" aria-label={`Task ${item.key} detail`}>
      <header className="work-detail__header">
        <span className="work-hierarchy__item-kind">Task · {item.key}</span>
        <h1>{item.title}</h1>
        <p className="work-detail__facts">
          <WorkStatus item={item} activity={activity} />
          <span>{ownerLabel(item)}</span>
        </p>
        {activity !== undefined && <WorkExecution activity={activity} />}
        {listed !== undefined && <WorkRecovery context={recovery} activity={activity} item={listed} agents={agents} />}
      </header>

      {item.detail === "summary" && detail.status === "loading" && (
        <p className="work-detail__loading" role="status">Loading the Task&apos;s details…</p>
      )}
      {item.detail === "summary" && detail.status === "failed" && (
        <p className="work-detail__loading" role="alert">
          The Task&apos;s details could not be loaded.{" "}
          <button type="button" onClick={detail.retry}>Try again</button>
        </p>
      )}
      <TaskDetails
        task={item}
        results={results}
        owner={ownerLabel(item)}
        active={false}
        {...(onOpenThread === undefined ? {} : { onOpenThread })}
        {...(loadTaskWorkingSetAudit === undefined ? {} : { loadTaskWorkingSetAudit })}
        {...(taskUsage === undefined ? {} : { taskUsage })}
      />
    </section>
  );
}

/** Show supplied ownership, lifecycle and progress figures without recalculating task completion. */
function WorkItemMetadata({
  item,
  label,
  owner,
}: {
  readonly item: WorkHierarchyItem;
  readonly label: "Task";
  readonly owner: string;
}) {
  return (
    <div className="work-hierarchy__metadata">
      <div className="work-hierarchy__badges" aria-label={`${label} status`}>
        <span>{item.priority}</span>
        {item.workKind !== null && <span>{item.workKind}</span>}
        <span>{owner}</span>
        <span className={`work-hierarchy__state work-hierarchy__state--${item.state.toLowerCase()}`}>
          Task stage · {LIFECYCLE_LABELS[item.state]}
        </span>
      </div>
      <span className="work-hierarchy__progress">
        {item.progress.completed} of {item.progress.total} complete · {item.progress.percent}%
      </span>
    </div>
  );
}

/** One paragraph, bullet list or numbered list of an authored Task's text. */
type BriefBlock =
  | { readonly kind: "paragraph"; readonly lines: string[] }
  | { readonly kind: "bullets" | "steps"; readonly start: number; readonly items: string[] };

const BRIEF_ITEM = /^(?:([-*•])|(\d{1,3})[.)])\s+(.+)$/u;

/**
 * ADR-397: the Agent writes a Task as a one-sentence goal and concise bullet points, so the brief keeps that shape:
 * blank lines end a paragraph, lines starting with "- ", "* ", "• " or "1." become list items, and an indented line
 * continues the item above it. Every line stays plain text that React escapes; nothing is fetched or read as markup.
 */
function briefBlocks(text: string): readonly BriefBlock[] {
  const blocks: BriefBlock[] = [];
  let open: BriefBlock | undefined;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0) { open = undefined; continue; }
    const marker = BRIEF_ITEM.exec(line);
    if (marker !== null) {
      const kind = marker[1] !== undefined ? "bullets" : "steps";
      if (open?.kind !== kind) {
        open = { kind, start: kind === "steps" ? Number(marker[2]) : 1, items: [] };
        blocks.push(open);
      }
      open.items.push(marker[3]!);
    } else if (open !== undefined && open.kind !== "paragraph" && raw !== raw.trimStart()) {
      open.items[open.items.length - 1] += ` ${line}`;
    } else {
      if (open?.kind !== "paragraph") { open = { kind: "paragraph", lines: [] }; blocks.push(open); }
      open.lines.push(line);
    }
  }
  return blocks;
}

/** Render authored text as its paragraphs and lists. */
function BriefText({ text }: { readonly text: string }) {
  return (
    <>
      {briefBlocks(text).map((block, index) => block.kind === "paragraph"
        ? <p key={index}>{block.lines.join("\n")}</p>
        : block.kind === "steps"
          ? <ol key={index} start={block.start}>{block.items.map((entry, at) => <li key={at}>{entry}</li>)}</ol>
          : <ul key={index}>{block.items.map((entry, at) => <li key={at}>{entry}</li>)}</ul>)}
    </>
  );
}

/** A criterion or check as its own text, without a bullet marker the Agent typed before it. */
function briefEntry(value: string): string {
  return value.trim().replace(/^[-*•]\s+/u, "");
}

/** ADR-397: the Task's brief comes first and reads like the Agent wrote it: instructions, what done means and the checks to show. */
function WorkItemBrief({ item }: { readonly item: WorkHierarchyItem }) {
  const contract = item.executionContract;
  const criteria = contract?.acceptanceCriteria ?? [];
  const checks = contract?.evidenceRequirements ?? [];
  if (item.description.trim().length === 0 && criteria.length === 0 && checks.length === 0) return null;
  return (
    <section className="work-hierarchy__description" aria-label="Task brief">
      {item.description.trim().length > 0 && (
        <div className="work-hierarchy__brief-part">
          <h3>Instructions</h3>
          <BriefText text={item.description} />
        </div>
      )}
      {criteria.length > 0 && (
        <div className="work-hierarchy__brief-part">
          <h3>Done when</h3>
          <ul>{criteria.map((value, index) => <li key={`${index}:${value}`}>{briefEntry(value)}</li>)}</ul>
        </div>
      )}
      {checks.length > 0 && (
        <div className="work-hierarchy__brief-part">
          <h3>Checks to show</h3>
          <ul>{checks.map((value, index) => <li key={`${index}:${value}`}>{briefEntry(value)}</li>)}</ul>
        </div>
      )}
    </section>
  );
}

/** Show projected attention overlays and correspondence routes without deriving elapsed time from the browser clock. */
function WorkItemContext({
  item,
  onOpenThread,
}: {
  readonly item: WorkHierarchyItem;
  readonly onOpenThread?: (threadRoute: string) => void;
}) {
  return (
    <>
      {item.overlay !== undefined && (
        <section
          className={`work-hierarchy__overlay work-hierarchy__overlay--${item.overlay.kind}`}
          aria-label={`${OVERLAY_LABELS[item.overlay.kind]} overlay`}
        >
          <h3>{OVERLAY_LABELS[item.overlay.kind]}</h3>
          <p>{item.overlay.reason}</p>
          <p className="work-hierarchy__overlay-clock">
            {formatProjectedMinutes(item.overlay.elapsed.minutes)} at{" "}
            <time dateTime={item.overlay.elapsed.asOf}>
              {formatProjectedInstant(item.overlay.elapsed.asOf)}
            </time>
          </p>
        </section>
      )}
      {item.correspondence !== undefined && onOpenThread !== undefined && (
        <section className="work-hierarchy__correspondence">
          <button
            type="button"
            onClick={() => onOpenThread(item.correspondence!.threadRoute)}
          >
            Open Task thread
          </button>
        </section>
      )}
    </>
  );
}

/** Format the service-projected elapsed duration as minutes or hours. */
function formatProjectedMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder === 0
    ? `${hours} ${hours === 1 ? "hour" : "hours"}`
    : `${hours}h ${remainder}m`;
}

/** Localize a supplied timestamp for display, retaining the source text when parsing fails. */
function formatProjectedInstant(value: string): string {
  const instant = new Date(value);
  if (Number.isNaN(instant.valueOf())) return value;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(instant);
}


/**
 * P10UXFIX-01: a Task opens on what it produced. Its owner's latest report and the Agent's decision come
 * before the brief, so a finished Task never hides its result under "Task details".
 */
function TaskResult({ task, results }: { readonly task: WorkHierarchyItem; readonly results?: WorkResultContext | undefined }) {
  const submission = task.submissions.at(-1);
  if (submission === undefined && task.latestResolution === null) return null;
  const settled = task.state === "CLOSED" || task.state === "RESOLVED";
  const decision = task.latestResolution && resolutionText(task.latestResolution);
  return (
    <section className="work-hierarchy__result" aria-label="Task result">
      {submission !== undefined && (
        <div className="work-hierarchy__brief-part">
          <h3>{settled ? "Result" : "Latest report"}</h3>
          {results === undefined ? <BriefText text={submission.summary} /> : <ReportBody source={submission.summary} results={results} />}
          <p className="work-hierarchy__result-time">
            Reported <time dateTime={submission.submittedAt}>{formatProjectedInstant(submission.submittedAt)}</time>
          </p>
          {results === undefined ? <>
            <DetailList title="Artifacts" values={submission.artifactRefs} />
            <DetailList title="Check references" values={submission.checkRefs} />
            <DetailList title="Evidence references" values={submission.evidenceRefs} />
          </> : <TaskEvidence task={task} results={results} />}
          <DetailList title="Reported risks" values={submission.risks} />
        </div>
      )}
      {decision && (
        <div className="work-hierarchy__brief-part work-hierarchy__resolution">
          <h3>{decision.receipt ? "Resolution" : "The Agent's decision"}</h3>
          <p>{decision.text}</p>
          {decision.receipt && <details><summary>Submission ID</summary><code>{decision.receipt}</code></details>}
        </div>
      )}
    </section>
  );
}

/** Present the Task's result, brief, contract and checks, keeping continuity audit loading explicit. */
function TaskDetails({
  results,
  task,
  owner,
  loadTaskWorkingSetAudit,
  active,
  onOpenThread,
  taskUsage,
}: {
  readonly task: WorkHierarchyItem;
  readonly results?: WorkResultContext | undefined;
  readonly owner: string;
  readonly active: boolean;
  readonly taskUsage?: { readonly projectId: string; readonly client: TaskUsageClientPort };
  readonly onOpenThread?: (threadRoute: string) => void;
  readonly loadTaskWorkingSetAudit?: (
    taskId: string,
  ) => Promise<TaskWorkingSetAuditView | null>;
}) {
  const contract = task.executionContract;
  return (
    <article
      className={`work-hierarchy__task${active ? " work-hierarchy__task--correspondence-active" : ""}`}
      data-work-item={task.id}
      data-correspondence-active={active ? "true" : undefined}
    >
      {/* The Task view's header already names the Task, so the body starts with its result, then its instructions. */}
      <TaskResult task={task} results={results} />
      {taskUsage && <TaskExecution key={task.id} taskId={task.id} projectId={taskUsage.projectId} agents={results?.agents ?? []}
        requested={contract?.helperProfileIds} client={taskUsage.client} />}
      {taskUsage && task.usageLimit === "task" && (
        <TaskUsagePanel projectId={taskUsage.projectId} taskId={task.id} client={taskUsage.client} />
      )}
      <WorkItemBrief item={task} />
      <details className="work-hierarchy__details">
        <summary aria-label={`Task details: ${task.title}`}>Task details</summary>
        <div className="work-hierarchy__task-body">
          <WorkItemMetadata item={task} label="Task" owner={owner} />
          <WorkItemContext item={task} onOpenThread={onOpenThread} />

          {contract !== null && (
            <section className="work-hierarchy__contract">
              <h3>Execution contract</h3>
              <dl>
                <div>
                  <dt>Action</dt>
                  <dd>{ACTION_LABELS[contract.action]}</dd>
                </div>
                <div>
                  <dt>Artifact policy</dt>
                  <dd>
                    {contract.artifactPolicy === undefined
                      ? "Not specified"
                      : ARTIFACT_LABELS[contract.artifactPolicy]}
                  </dd>
                </div>
              </dl>
              <div className="work-hierarchy__stop-condition">
                <strong>Stop condition</strong>
                <p>{contract.stopCondition}</p>
              </div>
            </section>
          )}

          {task.dependencyWorkItemIds.length > 0 && (
            <DetailList title="Dependencies" values={task.dependencyWorkItemIds} />
          )}

          {task.checks.length > 0 && (
            <section className="work-hierarchy__checks">
              <h3>Checks</h3>
              <ul>
                {task.checks.map((check) => (
                  <li key={`${check.key}:${check.version}`}>
                    <strong>{check.key}</strong>
                    <span>{check.state.replaceAll("_", " ").toLowerCase()}</span>
                    <small>{check.required ? "Required" : "Optional"} · {check.verifierKind.replaceAll("_", " ")}</small>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {((task.overlay === undefined && task.waitReason !== null) ||
            task.reconciliationRequired) && (
            <section className="work-hierarchy__attention" role="status">
              <h3>Needs attention</h3>
              {task.overlay === undefined && task.waitReason !== null && (
                <p>{task.waitReason}</p>
              )}
              {task.reconciliationRequired && <p>Runtime reconciliation is required.</p>}
            </section>
          )}

          {loadTaskWorkingSetAudit !== undefined && (
            <TaskWorkingSetAudit
              taskId={task.id}
              load={loadTaskWorkingSetAudit}
            />
          )}

          {taskUsage !== undefined && task.usageLimit !== "task" && (
            <TaskUsagePanel projectId={taskUsage.projectId} taskId={task.id} client={taskUsage.client} />
          )}

          {taskUsage?.client.loadAgentToolCalls !== undefined && (
            <TaskAgentToolCallsPanel projectId={taskUsage.projectId} taskId={task.id} client={taskUsage.client} />
          )}
        </div>
      </details>
    </article>
  );
}

type AuditLoadState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly audit: TaskWorkingSetAuditView | null }
  | { readonly status: "failed" };

/** Load retained continuity evidence on demand and distinguish unavailable evidence from an empty retained history. */
function TaskWorkingSetAudit({
  taskId,
  load,
}: {
  readonly taskId: string;
  readonly load: (taskId: string) => Promise<TaskWorkingSetAuditView | null>;
}) {
  const [state, setState] = useState<AuditLoadState>({ status: "idle" });

  /** Request the selected Task’s audit and retain only its loaded result or a bounded failure state. */
  const inspect = async (): Promise<void> => {
    setState({ status: "loading" });
    try {
      setState({ status: "loaded", audit: await load(taskId) });
    } catch {
      setState({ status: "failed" });
    }
  };
  return (
    <section className="work-hierarchy__continuity-audit">
      <div className="work-hierarchy__continuity-heading">
        <div>
          <h3>Continuity audit</h3>
          <p>
            Verified checkpoint, rehydration, and Task-transition coordinates.
            Semantic work notes and provider reasoning are not exposed.
          </p>
        </div>
        <button
          type="button"
          disabled={state.status === "loading"}
          onClick={() => void inspect()}
        >
          {state.status === "idle"
            ? "Inspect continuity"
            : state.status === "loading"
              ? "Loading continuity…"
              : "Refresh continuity"}
        </button>
      </div>

      {state.status === "failed" && (
        <p className="work-hierarchy__continuity-state" role="alert">
          Continuity audit could not be verified. No checkpoint details were shown.
        </p>
      )}
      {state.status === "loaded" && state.audit === null && (
        <p className="work-hierarchy__continuity-state" role="status">
          No retained working-set checkpoint exists for this Task.
        </p>
      )}
      {state.status === "loaded" && state.audit !== null && (
        <ContinuityAuditLineage audit={state.audit} />
      )}
    </section>
  );
}

/** Render verified checkpoint, rehydration and Task-transition coordinates with the supplied truncation notice. */
function ContinuityAuditLineage({
  audit,
}: {
  readonly audit: TaskWorkingSetAuditView;
}) {
  return (
    <div className="work-hierarchy__continuity-lineage">
      <p className="work-hierarchy__continuity-summary" role="status">
        {audit.checkpoints.length} verified checkpoint{audit.checkpoints.length === 1 ? "" : "s"}
        {" · "}{audit.rehydrations.length} rehydration{audit.rehydrations.length === 1 ? "" : "s"}
        {" · "}{audit.transitions.length} Task transition{audit.transitions.length === 1 ? "" : "s"}
      </p>
      {audit.truncatedBeforeSequence !== null && (
        <p className="work-hierarchy__continuity-state">
          Earlier checkpoint lineage is outside this bounded view. Visible lineage starts
          at sequence {audit.truncatedBeforeSequence}.
        </p>
      )}

      <details>
        <summary>Checkpoint lineage</summary>
        <ol className="work-hierarchy__continuity-list">
          {audit.checkpoints.map((checkpoint) => (
            <li key={checkpoint.checkpointId}>
              <strong>Sequence {checkpoint.sequence}</strong>
              <span>
                {checkpoint.integrityAlgorithm} verified · Task v{checkpoint.taskVersion}
                {" · "}assignment {checkpoint.assignmentGeneration}
                {" · "}Lease {checkpoint.leaseGeneration} / fence {checkpoint.fence}
              </span>
              <span>
                Agent {checkpoint.logicalAgentId} · {checkpoint.runtimeProfileId}
                {" / "}{checkpoint.modelProfileId}
              </span>
              <span>
                Attempt {checkpoint.attemptId} · context receipt {checkpoint.contextReceiptId}
              </span>
              <span>
                Coverage {checkpoint.sourceFromSequence}–{checkpoint.sourceThroughSequence}
                {" · "}{checkpoint.subjectRevisionCount} subject revision{checkpoint.subjectRevisionCount === 1 ? "" : "s"}
                {" · "}{checkpoint.unresolvedItemCount} unresolved
                {" · "}{checkpoint.unknownSideEffectCount} unknown side effect{checkpoint.unknownSideEffectCount === 1 ? "" : "s"}
                {" · "}{checkpoint.changedResourceCount} changed resource{checkpoint.changedResourceCount === 1 ? "" : "s"}
              </span>
              <code title="Checkpoint ID">{checkpoint.checkpointId}</code>
              {checkpoint.predecessorCheckpointId !== null && (
                <code title="Predecessor checkpoint ID">{checkpoint.predecessorCheckpointId}</code>
              )}
              <code title="Checkpoint manifest SHA-256">{checkpoint.checkpointManifestSha256}</code>
              <code title="Covered source hash">{checkpoint.coveredSourceHash}</code>
              <time dateTime={new Date(checkpoint.createdAtUnixMs).toISOString()}>
                Captured {new Date(checkpoint.createdAtUnixMs).toISOString()}
              </time>
            </li>
          ))}
        </ol>
      </details>

      <details>
        <summary>Rehydration receipts</summary>
        {audit.rehydrations.length === 0 ? (
          <p className="work-hierarchy__continuity-state">No rehydration receipt is retained.</p>
        ) : (
          <ol className="work-hierarchy__continuity-list">
            {audit.rehydrations.map((receipt) => (
              <li key={receipt.eventId}>
                <strong>Checkpoint {receipt.checkpointSequence} delivered</strong>
                <span>
                  {receipt.integrityAlgorithm} verified · Task v{receipt.taskVersion}
                  {" · "}authorization {receipt.authorizationGeneration}
                </span>
                <span>
                  Agent {receipt.logicalAgentId} · {receipt.destination}
                  {" · "}{receipt.invalidationDetailAvailable
                    ? `${receipt.changedAuthorityCount} authority changes, ${receipt.staleMemberCount} stale members, ${receipt.changedResourceWarningCount} resource warnings`
                    : "legacy receipt; invalidation detail unavailable"}
                </span>
                <span>Attempt {receipt.attemptId}</span>
                <code title="Context receipt ID">{receipt.receiptId}</code>
                <code title="Context receipt hash">{receipt.receiptHash}</code>
                <time dateTime={receipt.createdAt}>Rehydrated {receipt.createdAt}</time>
              </li>
            ))}
          </ol>
        )}
      </details>

      <details>
        <summary>Task transition lineage</summary>
        <ol className="work-hierarchy__continuity-list">
          {audit.transitions.map((transition) => (
            <li key={transition.eventId}>
              <strong>{transition.action.replaceAll("_", " ")}</strong>
              <span>
                Task v{transition.taskVersion} · {transition.lifecycle.replaceAll("_", " ")}
                {" · "}actor {transition.actorKind}:{transition.actorId}
              </span>
              <span>
                Assignment {transition.assignmentGeneration}
                {transition.ownerId === null ? "" : ` · owner ${transition.ownerId}`}
                {transition.submissionId === null ? "" : ` · submission ${transition.submissionId}`}
              </span>
              <time dateTime={transition.occurredAt}>{transition.occurredAt}</time>
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

/** Render a nonempty list of supplied text entries without creating placeholder evidence. */
function DetailList({
  title,
  values,
}: {
  readonly title: string;
  readonly values: readonly string[];
}) {
  if (values.length === 0) return null;
  return (
    <section className="work-hierarchy__list">
      <h3>{title}</h3>
      <ul>
        {values.map((value, index) => <li key={`${index}:${value}`}>{value}</li>)}
      </ul>
    </section>
  );
}
