/**
 * ADR-312: the planning board in Plan mode. Flow draws the plan left to right with task cards as leaves (the
 * default); List and Board show the same tasks as rows and execution columns; Outline shows the plan as text
 * to type. Everything is read from the service projection, including each task's execution. The human edits
 * the plan in place: right-click a task, a phase or the plan to add or delete, double-click a name to rename
 * it, and start an empty plan from a template or switch a draft's. A project without a plan opens on the
 * blank plan, which its first edit records. Each change is one typed edit (UI-157); decisions and the human's
 * own tasks are answered in the conversation below.
 */

import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactElement } from "react";
import { findTeamAgent, teamAgentLabel } from "../core/subagent.js";
import type { ProjectPlanDecision, ProjectPlanEditOp, WorkPlanNode, WorkPlanPhase, WorkPlanPlaybook, WorkPlanProjection } from "../core/project-plan.js";
import type { AgentActivityTask } from "../core/agent-activity.js";
import { taskLine, taskStatus } from "./task-execution.js";
import type { WorkHierarchyItem } from "../core/work-hierarchy.js";
import type { WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import type { HumanWaitDefault } from "../core/agent-question.js";
import { phaseName, planAttention } from "../core/project-plan.js";
import { PlanTaskEditor } from "./PlanTaskEditor.js";
import { PlanOutline } from "./PlanOutline.js";
import { PlanEditMenu, planMenuActions, type PlanMenuAction, type PlanMenuTarget } from "./PlanEditMenu.js";
import { isEmptyPlan, PlanTemplateSwitch, type PlanTemplateEdit } from "./PlanTemplateSwitch.js";
import { EXECUTION_LABELS, EXECUTION_STATES, phaseAfterLine, phaseLabel, phaseRunLine, workExecution, type ExecutionState } from "./plan-execution.js";
import { InfoGlyph, OwnerGlyph, PhaseStateGlyph } from "./plan-glyphs.js";
import { isDiagramView, PlanTabs, type PlanLayout, type PlanView } from "./plan-tabs.js";

export interface PlanningBoardProps {
  readonly humanWaitDefaults?: readonly HumanWaitDefault[] | undefined;
  readonly plan: WorkPlanProjection;
  readonly activityFor?: ((item: WorkHierarchyItem) => AgentActivityTask | undefined) | undefined;
  readonly items: readonly WorkHierarchyItem[];
  readonly agents: readonly WorkspaceAgent[];
  /** The built-in playbooks an empty plan starts from and a draft can switch to. */
  readonly playbooks?: readonly WorkPlanPlaybook[];
  readonly onOpenWorkItem?: (item: WorkHierarchyItem) => void;
  readonly onPlanDecision?: (decision: ProjectPlanDecision) => Promise<boolean>;
  /** Leaves Plan mode; the plan's own row carries it, since Plan mode has no workspace bar. */
  readonly onClose?: () => void;
  /** The layout to open in. */
  readonly view?: PlanLayout;
  /** Plan mode's tabs: a chosen layout, or a diagram tab, which Plan mode draws in the board's place (ADR-315). */
  readonly onView?: (view: PlanView) => void;
}

/** A name being typed in place: `phase:<id>` or a node key. */
interface Renaming { readonly key: string; readonly title: string }

interface Execution {
  readonly state: ExecutionState;
  readonly label?: string;
  readonly since?: string;
  readonly step?: string | undefined;
}

/** Use current owner activity for open Tasks. A lifecycle timestamp is not a running turn's start time. */
function nodeExecution(node: WorkPlanNode, item: WorkHierarchyItem | undefined, phase: WorkPlanPhase,
  activityFor: PlanningBoardProps["activityFor"]): Execution {
  // The saved plan derives "running" from IN_PROGRESS, even before a subagent starts.
  const saved = node.execution?.state === "running" ? { ...node.execution, state: "inProgress" as const } : node.execution;
  if (item === undefined) return saved ??
    { state: node.done !== undefined ? "done" : node.owner === "you" && phase.status === "active" ? "waitingOnYou" : "notStarted" };
  if (item.state === "CLOSED" || item.state === "CANCELLED") {
    return node.execution !== undefined && ["done", "stopped", "failed"].includes(node.execution.state)
      ? node.execution : { state: workExecution(item, undefined) };
  }
  const task = activityFor?.(item);
  if (task !== undefined) return { state: workExecution(item, task), label: taskStatus(task), step: taskLine(task) };
  if (saved !== undefined && (saved.state !== "inProgress" || workExecution(item, undefined) === "inProgress")) return saved;
  return { state: workExecution(item, undefined) };
}

/** A projected instant as a time of day, or with its date in full; the source text when it does not parse. */
function formatSince(value: string, full = false): string {
  const instant = new Date(value);
  if (Number.isNaN(instant.valueOf())) return value;
  return new Intl.DateTimeFormat(undefined, full ? { dateStyle: "medium", timeStyle: "short" } : { timeStyle: "short" }).format(instant);
}

/** Display the planning board for the supplied plan and its filed Tasks. */
export function PlanningBoard({ plan, humanWaitDefaults, items, activityFor, agents, playbooks = [], onOpenWorkItem, onPlanDecision, onClose, view, onView }: PlanningBoardProps) {
  const [layout, setLayout] = useState<PlanLayout>(view ?? "flow");
  const [selectedKey, setSelectedKey] = useState<string | undefined>();
  const [menu, setMenu] = useState<{ readonly x: number; readonly y: number; readonly target: PlanMenuTarget; readonly actions: readonly PlanMenuAction[] }>();
  const [renaming, setRenaming] = useState<Renaming>();
  const [starting, setStarting] = useState<WorkPlanPhase>();
  const [pending, setPending] = useState(false);
  // The name being typed, read once when it is saved so Enter and leaving the field save it once.
  const renamingRef = useRef<Renaming | undefined>(undefined);
  renamingRef.current = renaming;
  const itemById = new Map(items.map((item) => [item.id, item]));
  const itemOf = (node: WorkPlanNode) => node.workItemId === undefined ? undefined : itemById.get(node.workItemId);
  // A single reading per node keeps the board, phase counts, tooltips and details in sync.
  const executions = new Map<WorkPlanNode, Execution>();
  const executionOf = (node: WorkPlanNode, phase: WorkPlanPhase) => {
    const previous = executions.get(node);
    if (previous !== undefined) return previous;
    const execution = nodeExecution(node, itemOf(node), phase, activityFor);
    executions.set(node, execution);
    return execution;
  };
  const columns = new Map<ExecutionState, { node: WorkPlanNode; phase: WorkPlanPhase }[]>();
  if (layout === "board") {
    for (const phase of plan.phases) for (const node of phase.nodes) {
      const { state } = executionOf(node, phase);
      const column = columns.get(state) ?? [];
      column.push({ node, phase });
      columns.set(state, column);
    }
  }
  const editing = onPlanDecision !== undefined;
  // ADR-359: several phases may wait for the human's review at once.
  const { reviews, automaticStages } = planAttention(plan, humanWaitDefaults);
  const inReview = new Set(reviews.map(({ stageId }) => stageId));

  /** Sends one typed edit; the projection shows the result. */
  const send = async (ops: readonly ProjectPlanEditOp[]): Promise<boolean> => {
    if (onPlanDecision === undefined) return false;
    setPending(true);
    try {
      return await onPlanDecision({ kind: "edit", expectedVersion: plan.version, ops });
    } finally {
      setPending(false);
    }
  };

  /** Right-click: the actions this target allows, at the pointer. */
  const openMenu = (event: ReactMouseEvent, target: PlanMenuTarget): void => {
    if (!editing) return;
    event.preventDefault();
    event.stopPropagation();
    const actions = planMenuActions(plan, target, onOpenWorkItem !== undefined);
    if (actions.length > 0) setMenu({ x: event.clientX, y: event.clientY, target, actions });
  };
  const closeMenu = useCallback(() => setMenu(undefined), []);

  /** Runs the chosen action: an edit, typing a name, the start-here confirmation, or opening the Task. */
  const choose = (target: PlanMenuTarget, action: PlanMenuAction): void => {
    const run = action.run;
    if (run.kind === "rename") setRenaming({ key: run.key, title: run.title });
    else if (run.kind === "startHere") setStarting(run.phase);
    else if (run.kind === "open") {
      const item = target.kind === "task" ? itemOf(target.node) : undefined;
      if (item !== undefined) onOpenWorkItem?.(item);
    } else {
      // A new task or phase opens for its name as soon as it exists.
      void send(run.ops).then((accepted) => { if (accepted && run.rename !== undefined) setRenaming(run.rename); });
    }
  };

  /** Saves the typed name once; an empty or unchanged name changes nothing. */
  const saveName = (): void => {
    const current = renamingRef.current;
    renamingRef.current = undefined;
    setRenaming(undefined);
    const title = current?.title.trim() ?? "";
    if (current === undefined || title === "") return;
    if (current.key === "plan") {
      if (plan.goal !== title) void send([{ op: "setGoal", goal: title }]);
      return;
    }
    if (current.key.startsWith("phase:")) {
      const phase = plan.phases.find(({ id }) => `phase:${id}` === current.key);
      if (phase !== undefined && phase.title !== title) void send([{ op: "updateStage", stageId: phase.id, title }]);
      return;
    }
    const node = plan.phases.flatMap(({ nodes }) => nodes).find(({ key }) => key === current.key);
    if (node?.planTaskId !== undefined && node.title !== title) void send([{ op: "updateTask", taskId: node.planTaskId, title }]);
  };

  /** The name field in place of a title while it is typed; the plan's title is its goal, which may be longer. */
  const nameField = (key: string, label: string): ReactElement | undefined => renaming?.key !== key ? undefined : (
    <input className="planning-rename" aria-label={`New name for ${label}`} value={renaming.title} maxLength={key === "plan" ? 600 : 32} autoFocus
      onChange={(event) => setRenaming({ key, title: event.target.value })}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") { event.preventDefault(); saveName(); }
        if (event.key === "Escape") { renamingRef.current = undefined; setRenaming(undefined); }
      }}
      onBlur={saveName} onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()} />
  );
  /** Double-click renames a phase, or a task of an editable phase that is not done. */
  const renamePhase = (phase: WorkPlanPhase) => editing ? () => setRenaming({ key: `phase:${phase.id}`, title: phase.title }) : undefined;
  const renameTask = (node: WorkPlanNode, phase: WorkPlanPhase) =>
    editing && node.planTaskId !== undefined && node.done === undefined && phase.status !== "done" && phase.status !== "inReview"
      ? () => setRenaming({ key: node.key, title: node.title }) : undefined;

  /** You, the Agent, or the profile of the subagent that owns a filed Task; details name the subagent itself. */
  const ownerLabel = (node: WorkPlanNode, full = false): string => {
    if (node.owner === "you") return "You";
    if (node.owner === "agent") return "Agent";
    const owner = itemOf(node)?.assignedTo;
    if (owner === null || owner === undefined) return "Team";
    return (full ? teamAgentLabel(agents, owner.id) : findTeamAgent(agents, owner.id)?.name) ?? "Team";
  };

  const selected = (() => {
    for (const phase of plan.phases) {
      const node = phase.nodes.find(({ key }) => key === selectedKey);
      if (node !== undefined) return { phase, node, execution: executionOf(node, phase) };
    }
    return undefined;
  })();

  /** A node button shared by the three layouts; while its name is typed, the field takes its place. */
  const nodeCard = (node: WorkPlanNode, phase: WorkPlanPhase, variant: "flow" | "row" | "card"): ReactElement => {
    const item = itemOf(node);
    const execution = executionOf(node, phase);
    const round = node.round !== undefined && node.round > 1 ? `Round ${node.round}` : undefined;
    const files = item?.submissions.at(-1)?.artifactRefs ?? [];
    const state = `${execution.label ?? EXECUTION_LABELS[execution.state]}${execution.since === undefined ? "" : ` since ${formatSince(execution.since)}`}`;
    const field = nameField(node.key, node.title);
    if (field !== undefined) {
      return <div key={node.key} className={`planning-node planning-node--${variant}`} data-status={execution.state} data-renaming="true">{field}</div>;
    }
    if (variant === "flow") {
      // One line per task. The dot says how it runs, the icon who owns it; the words, the Task key and its
      // files are in its tooltip and details.
      const tooltip = [node.title, state, execution.step, item === undefined ? undefined : `Task ${item.key}`, ownerLabel(node, true), round,
        files.length > 0 && execution.state === "done" ? files.join(", ") : undefined].filter((part) => part !== undefined).join(" · ");
      return (
        <button type="button" key={node.key} className="planning-node planning-node--flow" data-status={execution.state}
          data-selected={selectedKey === node.key ? "true" : undefined} aria-pressed={selectedKey === node.key} title={tooltip}
          aria-label={`${node.title}, ${state}${item === undefined ? "" : `, Task ${item.key}`}, ${ownerLabel(node)}`}
          onClick={() => setSelectedKey((current) => current === node.key ? undefined : node.key)}
          onDoubleClick={renameTask(node, phase)}
          onContextMenu={(event) => openMenu(event, { kind: "task", phase, node })}>
          <span className="planning-node__icon" aria-hidden="true" />
          <span className="planning-node__title">{node.title}</span>
          {node.done?.choice !== undefined && <span className="planning-node__files">{node.done.choice}</span>}
          {node.round !== undefined && node.round > 1 && <span className="planning-node__round" aria-hidden="true">{node.round}</span>}
          <span className="planning-node__owner">
            <OwnerGlyph owner={node.owner} />
            {node.owner === "team" && ownerLabel(node) !== "Team" && <span>{ownerLabel(node)}</span>}
          </span>
        </button>
      );
    }
    return (
      <button type="button" key={node.key} className={`planning-node planning-node--${variant}`} data-status={execution.state}
        data-selected={selectedKey === node.key ? "true" : undefined}
        aria-pressed={selectedKey === node.key}
        aria-label={`${node.title}, ${state}${item === undefined ? "" : `, Task ${item.key}`}, ${ownerLabel(node)}`}
        onClick={() => setSelectedKey((current) => current === node.key ? undefined : node.key)}
        onDoubleClick={renameTask(node, phase)}
        onContextMenu={(event) => openMenu(event, { kind: "task", phase, node })}>
        <span className="planning-node__icon" aria-hidden="true" />
        <span className="planning-node__title">{node.title}</span>
        {variant === "row" && <span className="planning-node__key">{item?.key ?? "—"}</span>}
        <span className="planning-node__meta">
          {variant !== "row" && item !== undefined && <span className="planning-node__key">{item.key}</span>}
          <span className="planning-node__owner" title={ownerLabel(node, true)}>{ownerLabel(node)}</span>
          {variant === "card" && <span className="planning-node__phase">Phase {phase.number}</span>}
          <span className="planning-node__status" title={execution.since === undefined ? undefined : formatSince(execution.since, true)}>
            {state}{round === undefined ? "" : ` · ${round}`}
          </span>
          {node.done?.choice !== undefined
            ? <span className="planning-node__files" title={`You chose ${node.done.choice}`}>{node.done.choice}</span>
            : files.length > 0 && execution.state === "done"
              ? <span className="planning-node__files" title={files.join(", ")}>{files[0]}</span> : null}
        </span>
      </button>
    );
  };

  // One slim row: the layouts and diagram tabs, the template, and in Flow its zoom.
  const toolbar = (
    <>
      <PlanTabs view={layout} plan diagrams={onView !== undefined} onView={(next) => {
        if (!isDiagramView(next)) setLayout(next);
        onView?.(next);
      }} />
      <PlanTemplateSwitch plan={plan} playbooks={playbooks} {...(editing ? { onSwitch: (edit: PlanTemplateEdit) => send([edit]) } : {})} />
      {/* How to edit, as an icon with its tooltip rather than a line of text. */}
      {editing && (
        <span className="planning-board__hint" title="Right-click to add or delete · double-click a name to change it">
          <InfoGlyph /><span className="sr-only">Right-click to add or delete · double-click a name to change it</span>
        </span>
      )}
      {onClose !== undefined && <button type="button" className="planning-board__close" aria-label="Close the plan" title="Close the plan" onClick={onClose}>×</button>}
    </>
  );

  return (
    <section className="planning-board" data-layout={layout} aria-label="Planning board" onContextMenu={(event) => openMenu(event, { kind: "plan" })}>
      {layout !== "flow" && <div className="planning-board__toolbar">{toolbar}</div>}

      {starting !== undefined && (
        <div className="planning-board__confirm" role="alertdialog" aria-label={`Start the plan at ${phaseName(plan, starting.id)}`}>
          <p>Start the plan at {phaseName(plan, starting.id)}? The phases before it count as done, and their unanswered tasks are removed.</p>
          <button type="button" disabled={pending}
            onClick={() => void send([{ op: "startAt", stageId: starting.id }]).then((accepted) => { if (accepted) setStarting(undefined); })}>
            Start here
          </button>
          <button type="button" disabled={pending} onClick={() => setStarting(undefined)}>Cancel</button>
        </div>
      )}

      <div className="planning-board__body" data-details={selected === undefined ? undefined : "open"}>
        <div className="planning-board__view">
          {layout === "flow" && <PlanFlow plan={plan} automaticStages={automaticStages} nodeCard={nodeCard} toolbar={toolbar} blank={editing && isEmptyPlan(plan)}
            nodeState={(node, phase) => executionOf(node, phase).state}
            phaseTitle={(phase) => nameField(`phase:${phase.id}`, `Phase ${phase.number}`) ?? <strong>{phase.title}</strong>}
            planTitle={() => nameField("plan", "the plan") ?? <strong>{plan.goal || "No goal yet"}</strong>}
            onPhaseMenu={(event, phase) => openMenu(event, { kind: "phase", phase })}
            onPhaseRename={renamePhase}
            {...(editing ? { onPlanRename: () => setRenaming({ key: "plan", title: plan.goal }) } : {})} />}
          {layout === "outline" && <PlanOutline plan={plan} {...(onPlanDecision === undefined ? {} : { onPlanDecision })} />}
          {layout === "list" && (
            <div className="planning-list">
              {plan.phases.map((phase) => (
                <details key={phase.id} className="planning-list__phase" data-status={phase.status} open={phase.status !== "later"}>
                  <summary onContextMenu={(event) => openMenu(event, { kind: "phase", phase })} onDoubleClick={renamePhase(phase)}>
                    <span className="planning-list__number">Phase {phase.number}</span>
                    {nameField(`phase:${phase.id}`, `Phase ${phase.number}`) ?? <strong>{phase.title}</strong>}
                    <span className="planning-list__status">{automaticStages.has(phase.id) ? "Continuing" : phaseLabel(phase)}</span>
                    {!automaticStages.has(phase.id) && <span className="planning-list__run">{phaseRunLine(phase, phase.nodes.map(node => executionOf(node, phase).state))}</span>}
                    {phaseAfterLine(plan, phase) !== undefined && <span className="planning-list__after">{phaseAfterLine(plan, phase)}</span>}
                    <span className="planning-list__progress">{phase.progress.done}/{phase.progress.total}</span>
                    {phase.status === "active" || phase.status === "inReview"
                      ? <span className="planning-list__rounds">Round {Math.max(1, phase.rounds)} of {phase.roundLimit}</span> : null}
                  </summary>
                  {phase.nodes.length === 0
                    ? <p className="planning-list__empty">No tasks yet.</p>
                    : <div className="planning-list__rows">{phase.nodes.map((node) => nodeCard(node, phase, "row"))}</div>}
                  <p className="planning-list__approval" data-waiting={inReview.has(phase.id) ? "true" : undefined}>
                    <span>Approval</span>
                    <span>{automaticStages.has(phase.id) ? "Automatic" : phase.gate === "human" ? "You approve this phase" : "The Agent completes this phase"}</span>
                    <span>{phase.status === "done" ? "Approved" : inReview.has(phase.id) ? "Waiting on you" : automaticStages.has(phase.id) ? "Submitted" : "Not submitted"}</span>
                  </p>
                </details>
              ))}
            </div>
          )}
          {layout === "board" && (
            <div className="planning-columns">
              {columns.size === 0 && reviews.length === 0 && <p className="workspace-tabs__state">No Tasks in this plan yet.</p>}
              {EXECUTION_STATES.filter(state => columns.has(state) || state === "waitingOnYou" && reviews.length > 0).map(state => (
                <section key={state} className="planning-columns__column" aria-label={EXECUTION_LABELS[state]}>
                  <h2>{EXECUTION_LABELS[state]}</h2>
                  {columns.get(state)?.map(({ node, phase }) => nodeCard(node, phase, "card"))}
                  {state === "waitingOnYou" && reviews.map((review) => (
                    <p key={review.approvalId} className="planning-columns__approval">Approve {phaseName(plan, review.stageId)}</p>
                  ))}
                </section>
              ))}
            </div>
          )}
        </div>
        {selected !== undefined && (
          <aside className="planning-details" aria-label={`${selected.node.title} details`}>
            <header>
              <span className="planning-details__phase">Phase {selected.phase.number}: {selected.phase.title}</span>
              <h2>{selected.node.title}</h2>
              <button type="button" className="planning-details__close" aria-label="Close details" onClick={() => setSelectedKey(undefined)}>×</button>
            </header>
            <dl>
              <div><dt>Execution</dt><dd>{((execution) => `${execution.label ?? EXECUTION_LABELS[execution.state]}${execution.since === undefined ? ""
                : ` since ${formatSince(execution.since, true)}`}`)(selected.execution)}</dd></div>
              {selected.execution.step && <div><dt>Activity</dt><dd>{selected.execution.step}</dd></div>}
              <div><dt>Owner</dt><dd>{ownerLabel(selected.node, true)}</dd></div>
              {selected.node.round !== undefined && <div><dt>Round</dt><dd>{selected.node.round}</dd></div>}
              {selected.node.doneWhen !== "" && <div><dt>Done when</dt><dd>{selected.node.doneWhen}</dd></div>}
              {selected.node.after.length > 0 && (
                <div><dt>After</dt><dd>{selected.node.after.map((key) => selected.phase.nodes.find((node) => node.key === key)?.title ?? key).join(", ")}</dd></div>
              )}
              {selected.node.choices !== undefined && <div><dt>Choices</dt><dd>{selected.node.choices.join(" · ")}</dd></div>}
              {selected.node.done !== undefined && (
                <div><dt>Your answer</dt><dd>{selected.node.done.choice ?? "Done"}{selected.node.done.note === undefined ? "" : ` (${selected.node.done.note})`}</dd></div>
              )}
            </dl>
            {(itemOf(selected.node)?.submissions.at(-1)?.artifactRefs.length ?? 0) > 0 && (
              <section className="planning-details__files">
                <h3>Result files</h3>
                <ul>{itemOf(selected.node)!.submissions.at(-1)!.artifactRefs.map((file) => <li key={file}>{file}</li>)}</ul>
              </section>
            )}
            {itemOf(selected.node) !== undefined && onOpenWorkItem !== undefined && (
              <button type="button" onClick={() => onOpenWorkItem(itemOf(selected.node)!)}>Open Task {itemOf(selected.node)!.key}</button>
            )}
            {itemOf(selected.node) === undefined && selected.node.done === undefined && (
              <p className="planning-details__note">{selected.node.owner !== "you"
                ? `Not started. The Agent files it as a Task when ${phaseName(plan, selected.phase.id)} runs.`
                : selected.phase.status === "active" ? "Waiting on you. Answer it in the conversation." : `Yours when ${phaseName(plan, selected.phase.id)} runs.`}</p>
            )}
            {onPlanDecision !== undefined && selected.node.planTaskId !== undefined && selected.node.done === undefined &&
              selected.phase.status !== "done" && selected.phase.status !== "inReview" && (
              <PlanTaskEditor key={`${selected.node.key}:${plan.version}`} plan={plan} phase={selected.phase}
                node={{ ...selected.node, planTaskId: selected.node.planTaskId }} onPlanDecision={onPlanDecision} />
            )}
          </aside>
        )}
      </div>

      {menu !== undefined && (
        <PlanEditMenu x={menu.x} y={menu.y} actions={menu.actions} onClose={closeMenu}
          label={menu.target.kind === "plan" ? "Plan" : menu.target.kind === "phase" ? `Phase ${menu.target.phase.number}` : menu.target.node.title}
          onChoose={(action) => choose(menu.target, action)} />
      )}
    </section>
  );
}

const TREE = { pad: 24, colGap: 44, widths: [180, 208, 232], heights: { root: 44, phase: 44, task: 34 } } as const;
/** Phases take these branch colors in turn, as a mind map's branches do. */
const BRANCHES = 6;

interface TreeNode {
  readonly key: string;
  readonly kind: "root" | "phase" | "task";
  readonly phase?: WorkPlanPhase;
  readonly node?: WorkPlanNode;
  /** The phase's branch color, from 1 to BRANCHES; the plan itself has none. */
  readonly branch?: number;
  readonly children: TreeNode[];
  x: number; y: number; w: number; h: number; cy: number; span: number; childSpan: number;
}

/** Column width by depth: the project, its phases, then task cards. */
const columnWidth = (depth: number): number => TREE.widths[Math.min(depth, TREE.widths.length - 1)]!;
/** Left edge of a column. */
const columnX = (depth: number): number => {
  let x = TREE.pad;
  for (let index = 0; index < depth; index += 1) x += columnWidth(index) + TREE.colGap;
  return x;
};

/** Build the left-to-right tree: plan, phases, then each task under the first earlier task it comes after. */
function planTree(plan: WorkPlanProjection): TreeNode {
  const make = (key: string, kind: TreeNode["kind"], extra: Partial<Pick<TreeNode, "phase" | "node" | "branch">> = {}): TreeNode =>
    ({ key, kind, ...extra, children: [], x: 0, y: 0, w: 0, h: 0, cy: 0, span: 0, childSpan: 0 });
  const root = make("plan", "root");
  for (const [index, phase] of plan.phases.entries()) {
    const branch = (index % BRANCHES) + 1;
    const phaseNode = make(`phase:${phase.id}`, "phase", { phase, branch });
    root.children.push(phaseNode);
    const nodes = new Map(phase.nodes.map((node) => [node.key, make(node.key, "task", { phase, node, branch })]));
    // Attach in passes so a task hangs under a task already in the tree; anything left (a cycle) hangs under its phase.
    const attached = new Set<string>();
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const node of phase.nodes) {
        if (attached.has(node.key)) continue;
        const parents = node.after.filter((key) => key !== node.key && nodes.has(key));
        const parent = parents.find((key) => attached.has(key));
        if (parents.length > 0 && parent === undefined) continue;
        (parent === undefined ? phaseNode : nodes.get(parent)!).children.push(nodes.get(node.key)!);
        attached.add(node.key);
        progressed = true;
      }
    }
    for (const node of phase.nodes) if (!attached.has(node.key)) phaseNode.children.push(nodes.get(node.key)!);
  }
  const gap = (node: TreeNode) => node.kind === "root" ? 20 : 10;
  const measure = (node: TreeNode): number => {
    node.h = TREE.heights[node.kind];
    if (node.children.length === 0) { node.span = node.h; return node.span; }
    node.childSpan = node.children.reduce((sum, child) => sum + measure(child), 0) + gap(node) * (node.children.length - 1);
    node.span = Math.max(node.h, node.childSpan);
    return node.span;
  };
  const position = (node: TreeNode, top: number, depth: number): void => {
    node.x = columnX(depth);
    node.w = columnWidth(depth);
    node.cy = top + node.span / 2;
    node.y = node.cy - node.h / 2;
    let y = top + (node.span - node.childSpan) / 2;
    for (const child of node.children) {
      position(child, y, depth + 1);
      y += child.span + gap(node);
    }
  };
  measure(root);
  position(root, TREE.pad, 0);
  return root;
}

/** A smooth curve from a parent's right edge to a child's left edge, as a mind map's branches run. */
function curve(from: TreeNode, to: TreeNode): string {
  const x1 = from.x + from.w, y1 = from.cy, x2 = to.x, y2 = to.cy, bend = (x2 - x1) * 0.55;
  return `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`;
}

/** The branch color a node or connector draws in. */
const branchColor = (branch: number | undefined): string | undefined => branch === undefined ? undefined : `var(--o-branch-${branch})`;

/** Flow: the plan as a left-to-right tree with task cards as leaves, zoomable and fitted to the width by default. */
function PlanFlow({ plan, automaticStages, blank, nodeCard, nodeState, toolbar, phaseTitle, planTitle, onPhaseMenu, onPhaseRename, onPlanRename }: {
  readonly plan: WorkPlanProjection;
  readonly automaticStages: ReadonlySet<string>;
  /** An empty plan the human can edit, such as the blank plan a project starts on, which says how to begin. */
  readonly blank?: boolean;
  /** The board's own controls, drawn in the zoom row. */
  readonly toolbar: ReactElement;
  readonly nodeCard: (node: WorkPlanNode, phase: WorkPlanPhase, variant: "flow") => ReactElement;
  /** Each task's run state, which its phase shows as one pip. */
  readonly nodeState: (node: WorkPlanNode, phase: WorkPlanPhase) => ExecutionState;
  /** A phase's name, or the field that renames it. */
  readonly phaseTitle: (phase: WorkPlanPhase) => ReactElement;
  /** The plan's title (its goal), or the field that changes it. */
  readonly planTitle: () => ReactElement;
  readonly onPhaseMenu: (event: ReactMouseEvent, phase: WorkPlanPhase) => void;
  /** Double-clicking a phase renames it; absent when the plan is read-only. */
  readonly onPhaseRename: (phase: WorkPlanPhase) => (() => void) | undefined;
  readonly onPlanRename?: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<number | undefined>();
  /** A phase's status, what it runs or waits for, and the phases it comes after (ADR-359). */
  const phaseLine = (phase: WorkPlanPhase): string => automaticStages.has(phase.id) ? "Continuing automatically"
    : [phaseLabel(phase), phaseRunLine(phase, phase.nodes.map(node => nodeState(node, phase))), phaseAfterLine(plan, phase)]
    .filter((part) => part !== undefined).join(". ");
  const [available, setAvailable] = useState(0);
  const root = planTree(plan);
  const all: TreeNode[] = [];
  const edges: { from: TreeNode; to: TreeNode }[] = [];
  const walk = (node: TreeNode) => { all.push(node); for (const child of node.children) { edges.push({ from: node, to: child }); walk(child); } };
  walk(root);
  const width = Math.max(...all.map((node) => node.x + node.w)) + TREE.pad;
  const height = root.span + TREE.pad * 2;
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    const update = () => setAvailable(element.clientWidth);
    update();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, []);
  // Fit to the width, but never below a size that stays readable; a wider plan scrolls.
  const fitted = available > 0 ? Math.min(1, Math.max(0.8, (available - 4) / width)) : 1;
  const scale = zoom ?? fitted;
  return (
    <div className="planning-flow">
      <div className="planning-board__toolbar">{toolbar}</div>
      {/* The zoom sits inside the diagram's panel rather than on a row of its own. */}
      <div className="planning-flow__toolbar" role="group" aria-label="Zoom">
        <button type="button" aria-label="Zoom out" disabled={scale <= 0.5} onClick={() => setZoom(Math.max(0.5, Math.round((scale - 0.1) * 10) / 10))}>−</button>
        <span className="planning-flow__zoom" aria-live="polite">{Math.round(scale * 100)}%</span>
        <button type="button" aria-label="Zoom in" disabled={scale >= 1.5} onClick={() => setZoom(Math.min(1.5, Math.round((scale + 0.1) * 10) / 10))}>+</button>
        <button type="button" aria-pressed={zoom === undefined} onClick={() => setZoom(undefined)}>Fit</button>
      </div>
      <div ref={scroller} className="planning-flow__scroll">
        <div className="planning-flow__size" style={{ width: width * scale, height: height * scale }}>
          <div className="planning-flow__canvas" role="group" aria-label="Plan flowchart"
            style={{ width, height, transform: `scale(${scale})`, transformOrigin: "0 0" }}>
            <svg className="planning-flow__edges" width={width} height={height} aria-hidden="true">
              {edges.map(({ from, to }) => (
                <path key={`${from.key}->${to.key}`} d={curve(from, to)} data-from={from.kind} style={{ stroke: branchColor(to.branch) }} />
              ))}
            </svg>
            {all.map((node) => (
              <div key={node.key} className={`planning-flow__node planning-flow__node--${node.kind}`}
                style={{ left: node.x, top: node.y, width: node.w, height: node.h,
                  ...(node.branch === undefined ? {} : { "--branch": branchColor(node.branch) }) } as CSSProperties}>
                {node.kind === "root" && (
                  <div className="planning-flow__root" title={plan.goal || undefined} onDoubleClick={onPlanRename}>
                    {planTitle()}
                  </div>
                )}
                {node.kind === "phase" && node.phase !== undefined && (
                  <div className="planning-flow__phase" data-status={node.phase.status}
                    title={phaseLine(node.phase)}
                    onContextMenu={(event) => onPhaseMenu(event, node.phase!)} onDoubleClick={onPhaseRename(node.phase)}>
                    <span className="planning-flow__phase-number" aria-label={`Phase ${node.phase.number}`}>{node.phase.number}</span>
                    {phaseTitle(node.phase)}
                    <PhaseStateGlyph status={node.phase.status} />
                    {/* One pip per task says how it runs, as a strip along the card's edge; the words are for screen readers. */}
                    <span className="planning-flow__pips" aria-hidden="true">
                      {node.phase.nodes.map((task) => <span key={task.key} className="planning-flow__pip" data-status={nodeState(task, node.phase!)} />)}
                    </span>
                    <span className="planning-flow__run sr-only">{phaseLine(node.phase)}</span>
                  </div>
                )}
                {node.kind === "task" && node.node !== undefined && node.phase !== undefined && nodeCard(node.node, node.phase, "flow")}
              </div>
            ))}
          </div>
        </div>
        {blank === true && (
          <p className="planning-flow__blank">
            A blank plan. Double-click a name to change it, right-click to add phases and tasks, or start from a template to get things rolling.
          </p>
        )}
      </div>
    </div>
  );
}
