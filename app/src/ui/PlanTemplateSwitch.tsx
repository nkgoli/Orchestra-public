/**
 * The plan's template in Plan mode. A plan still empty, such as the blank plan a project starts on, starts
 * from a built-in playbook at once, to get things rolling. A draft can switch to another: when the plan
 * changed since its playbook was applied, or never came from one, the human confirms first, because the
 * switch replaces its phases and tasks. Either is one typed edit the service validates (UI-157).
 */

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { isEmptyPlan, type WorkPlanPlaybook, type WorkPlanProjection } from "../core/project-plan.js";

/** The edit a chosen template makes: start an empty plan from it, or switch a draft to it. */
export interface PlanTemplateEdit {
  readonly op: "applyPlaybook" | "switchPlaybook";
  readonly playbookId: string;
}

export { isEmptyPlan };

/**
 * How far a popover below the template moves left to stay inside the panel that clips it, such
 * as a scrolling view: one that would run past its right edge moves left, never past its left.
 */
function useInsideClip(popover: RefObject<HTMLDivElement | null>, shown: unknown): number {
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    const element = popover.current;
    const anchor = element?.parentElement;
    if (element === null || element === undefined || anchor === null || anchor === undefined) return;
    let clip = anchor.parentElement;
    while (clip !== null && getComputedStyle(clip).overflowX === "visible") clip = clip.parentElement;
    const bounds = (clip ?? document.documentElement).getBoundingClientRect();
    const left = anchor.getBoundingClientRect().left;
    const over = left + element.offsetWidth - (bounds.right - 8);
    setShift(over > 0 ? -Math.min(over, Math.max(0, left - bounds.left - 8)) : 0);
  }, [popover, shown]);
  return shift;
}

/** The current template and the others a draft can start from or switch to. */
export function PlanTemplateSwitch({ plan, playbooks, onSwitch }: {
  readonly plan: WorkPlanProjection;
  readonly playbooks: readonly WorkPlanPlaybook[];
  readonly onSwitch?: (edit: PlanTemplateEdit) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<WorkPlanPlaybook>();
  const [pending, setPending] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const warning = useRef<HTMLDivElement>(null);
  const menuShift = useInsideClip(menu, open);
  const warningShift = useInsideClip(warning, confirm);
  const current = plan.playbook;
  const others = playbooks.filter(({ id }) => id !== current?.id);
  // Only a draft switches, and never while Phase 0 waits for your review.
  const draft = !plan.accepted && plan.review === undefined;
  const empty = isEmptyPlan(plan);

  /** Sends the start or the switch; the projection shows the new plan. */
  const switchTo = async (playbook: WorkPlanPlaybook): Promise<void> => {
    if (onSwitch === undefined) return;
    setPending(true);
    try {
      if (await onSwitch({ op: empty ? "applyPlaybook" : "switchPlaybook", playbookId: playbook.id })) setConfirm(undefined);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="planning-template">
      <button type="button" className="planning-template__current" aria-haspopup="menu" aria-expanded={open}
        disabled={onSwitch === undefined || !draft || others.length === 0 || pending}
        title={!draft ? "A plan switches templates only while it is a draft" : empty ? "Start this plan from a template" : "Switch this plan to another template"}
        onClick={() => setOpen((value) => !value)}>
        {empty ? "Start from a template" : `Template: ${current?.title ?? "Custom"}`}
      </button>
      {open && (
        <div ref={menu} className="planning-template__menu" role="menu" aria-label={empty ? "Start from a template" : "Switch template"} style={{ left: menuShift }}>
          {others.map((playbook) => (
            <button key={playbook.id} type="button" role="menuitem" onClick={() => {
              setOpen(false);
              // An empty plan or an untouched template switches at once; anything else asks before its changes are lost.
              if (empty || (current !== undefined && !current.changed)) void switchTo(playbook);
              else setConfirm(playbook);
            }}>
              <strong>{playbook.title}</strong>
              <span>{playbook.summary}</span>
            </button>
          ))}
        </div>
      )}
      {confirm !== undefined && (
        <div ref={warning} className="planning-template__confirm" role="alertdialog" aria-label={`Switch to the ${confirm.title} template`}
          style={{ left: warningShift }}>
          <p>
            <strong>Switch to the {confirm.title} template?</strong>{" "}
            {current === undefined
              ? "It replaces this plan's phases and tasks, and they will be lost."
              : `You changed this plan since you started from ${current.title}. Switching replaces its phases and tasks, and your changes will be lost.`}
            {" "}Tasks already filed stay in Work.
          </p>
          <button type="button" data-danger="true" disabled={pending} onClick={() => void switchTo(confirm)}>Switch and lose changes</button>
          <button type="button" disabled={pending} onClick={() => setConfirm(undefined)}>Keep my plan</button>
        </div>
      )}
    </div>
  );
}
