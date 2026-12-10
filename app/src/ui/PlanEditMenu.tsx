/**
 * Plan mode's right-click menu: one click adds or deletes a task or a phase, renames one, or starts a draft
 * at a later phase. Each action is one typed plan edit the service validates (UI-157); the menu offers only
 * what the plan's rules allow, from the projected phase status, and the service stays the judge.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ProjectPlanEditOp, WorkPlanNode, WorkPlanPhase, WorkPlanProjection } from "../core/project-plan.js";

/** What was right-clicked: a planned task, a phase, or the plan itself. */
export type PlanMenuTarget =
  | { readonly kind: "task"; readonly phase: WorkPlanPhase; readonly node: WorkPlanNode }
  | { readonly kind: "phase"; readonly phase: WorkPlanPhase }
  | { readonly kind: "plan" };

/** One menu entry: a typed edit to send, a name to type, or the start-here confirmation. */
export interface PlanMenuAction {
  readonly label: string;
  readonly run:
    | { readonly kind: "edit"; readonly ops: readonly ProjectPlanEditOp[]; readonly rename?: { readonly key: string; readonly title: string } }
    | { readonly kind: "rename"; readonly key: string; readonly title: string }
    | { readonly kind: "startHere"; readonly phase: WorkPlanPhase }
    | { readonly kind: "open" };
  readonly danger?: boolean;
}

/** A new plan identifier, unique enough for one plan; the service rejects a duplicate. */
export function newPlanId(prefix: "task" | "phase"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return `${prefix}-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The actions the plan allows on a target; a task filed outside the plan only opens. */
export function planMenuActions(plan: WorkPlanProjection, target: PlanMenuTarget, canOpenTask: boolean): readonly PlanMenuAction[] {
  if (target.kind === "plan") {
    const id = newPlanId("phase");
    return [{ label: "Add phase", run: { kind: "edit", ops: [{ op: "addStage", id, title: "New phase" }], rename: { key: `phase:${id}`, title: "New phase" } } }];
  }
  const { phase } = target;
  // A done phase or one waiting for review keeps its tasks; active phases stay in place.
  const editable = phase.status !== "done" && phase.status !== "inReview";
  if (target.kind === "task") {
    const taskId = target.node.planTaskId;
    if (taskId === undefined) return canOpenTask ? [{ label: "Open Task", run: { kind: "open" } }] : [];
    if (!editable) return canOpenTask && target.node.workItemId !== undefined ? [{ label: "Open Task", run: { kind: "open" } }] : [];
    const id = newPlanId("task");
    return [
      ...(target.node.done === undefined ? [{ label: "Rename", run: { kind: "rename", key: target.node.key, title: target.node.title } } as const] : []),
      { label: "Add task after", run: { kind: "edit", ops: [{ op: "addTask", stageId: phase.id, id, title: "New task", after: [taskId] }],
        rename: { key: `plan:${id}`, title: "New task" } } },
      ...(canOpenTask && target.node.workItemId !== undefined ? [{ label: "Open Task", run: { kind: "open" } } as const] : []),
      { label: "Delete task", run: { kind: "edit", ops: [{ op: "removeTask", taskId }] }, danger: true },
    ];
  }
  const index = plan.phases.findIndex(({ id }) => id === phase.id);
  const next = plan.phases[index + 1];
  const previous = plan.phases[index - 1];
  const task = newPlanId("task");
  const stage = newPlanId("phase");
  // ADR-359: a phase runs alongside the unfinished phase before it, or waits for it; a running phase never starts waiting.
  const after = phase.after;
  const pairing = !editable || after === undefined || previous === undefined || previous.number === 0 || previous.status === "done" ? []
    : after.includes(previous.id)
      ? [{ label: `Run alongside Phase ${previous.number}`, run: { kind: "edit", ops: [{ op: "updateStage", stageId: phase.id,
        after: after.filter((id) => id !== previous.id) }] } } as const]
      : phase.status === "active" ? []
        : [{ label: `Wait for Phase ${previous.number}`, run: { kind: "edit", ops: [{ op: "updateStage", stageId: phase.id, after: [...after, previous.id] }] } } as const];
  return [
    { label: "Rename", run: { kind: "rename", key: `phase:${phase.id}`, title: phase.title } },
    ...(editable ? [{ label: "Add task", run: { kind: "edit", ops: [{ op: "addTask", stageId: phase.id, id: task, title: "New task" }],
      rename: { key: `plan:${task}`, title: "New task" } } } as const] : []),
    // New phases go after any phase not yet done; done phases never change.
    ...(phase.status !== "done" ? [{ label: "Add phase after", run: { kind: "edit", ops: [{ op: "addStage", id: stage, title: "New phase",
      ...(next === undefined ? {} : { before: next.id }) }], rename: { key: `phase:${stage}`, title: "New phase" } } } as const] : []),
    ...pairing,
    ...(!plan.accepted && plan.review === undefined && phase.number > 0 ? [{ label: "Start the plan here", run: { kind: "startHere", phase } } as const] : []),
    ...(editable && phase.status !== "active" ? [{ label: "Delete phase", run: { kind: "edit", ops: [{ op: "removeStage", stageId: phase.id }] },
      danger: true } as const] : []),
  ];
}

/**
 * The menu at the pointer, above the page so it never scrolls the plan, and inside the window:
 * near the bottom or the right edge it opens upward or to the left. Escape, a click elsewhere,
 * turning the wheel, resizing or leaving the window closes it; the conversation scrolling to a
 * new message below does not. Design mode's screen menu uses it with its own actions.
 */
export function PlanEditMenu<Action extends { readonly label: string; readonly danger?: boolean } = PlanMenuAction>({ x, y, label, actions, onChoose, onClose }: {
  readonly x: number;
  readonly y: number;
  readonly label: string;
  readonly actions: readonly Action[];
  readonly onChoose: (action: Action) => void;
  readonly onClose: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const box = menu.current?.getBoundingClientRect();
    if (box === undefined) return;
    const margin = 8;
    setPosition({
      left: Math.max(margin, Math.min(x, window.innerWidth - box.width - margin)),
      top: y + box.height + margin <= window.innerHeight ? y : Math.max(margin, y - box.height),
    });
  }, [x, y]);
  useEffect(() => {
    menu.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    const away = (event: Event) => { if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) onClose(); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    document.addEventListener("wheel", away, { capture: true, passive: true });
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
      document.removeEventListener("wheel", away, { capture: true });
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
  return createPortal(
    <div ref={menu} className="planning-menu" role="menu" aria-label={label} style={position}>
      {actions.map((action) => (
        <button key={action.label} type="button" role="menuitem" data-danger={action.danger ? "true" : undefined}
          onClick={() => { onClose(); onChoose(action); }}>
          {action.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
