/**
 * ADR-312/315: Plan mode's tabs, as one row of capsules. ADR-405: the mind map is the flow's first step of
 * its own, so the row opens on Phases, then the optional Architecture, Flowchart and Sequence diagrams. The
 * plan's four layouts sit beside the Phases tab while it is open; they draw the blank plan before the project
 * has one.
 */

export type PlanLayout = "flow" | "list" | "board" | "outline";
export type DiagramView = "flowchart" | "mindmap" | "architecture" | "sequence";
export type PlanView = PlanLayout | DiagramView;

/** Where a project's Plan mode was left: its tab, the plan's layout, and the diagram last opened on each diagram tab. */
export interface PlanPlace {
  readonly view: PlanView;
  /** The plan's layout the Phases tab returns to. */
  readonly layout?: PlanLayout;
  readonly diagram?: { readonly [kind in DiagramView]?: string };
}

const LABELS: Record<PlanView, string> = {
  flow: "Flow", list: "List", board: "Board", outline: "Outline", flowchart: "Flowchart", mindmap: "Mind map", architecture: "Architecture", sequence: "Sequence",
};
const LAYOUTS: readonly PlanLayout[] = ["flow", "list", "board", "outline"];
const DIAGRAMS: readonly DiagramView[] = ["flowchart", "mindmap", "architecture", "sequence"];
/** ADR-405: the diagrams Plan mode keeps beside the phases; a mind map has the flow's Mind map step instead. */
const PLAN_DIAGRAMS: readonly DiagramView[] = ["architecture", "flowchart", "sequence"];

/** A diagram tab rather than one of the plan's layouts. */
export const isDiagramView = (view: PlanView): view is DiagramView => (DIAGRAMS as readonly PlanView[]).includes(view);

/** Whether Plan mode draws this view: a layout of the phases or one of its optional diagrams. */
export const isPlanModeView = (view: PlanView): boolean => !isDiagramView(view) || PLAN_DIAGRAMS.includes(view);

/** The row of tabs; the diagram tabs show only where diagrams can be drawn, in Plan mode. */
export function PlanTabs({ view, layout, plan, diagrams, onView }: {
  readonly view: PlanView;
  /** The plan's layout the Phases tab opens on; the one on show while it is open. */
  readonly layout?: PlanLayout;
  /** Whether there is a plan to draw, recorded or blank, in its four layouts. */
  readonly plan: boolean;
  readonly diagrams: boolean;
  readonly onView: (view: PlanView) => void;
}) {
  const phases = !isDiagramView(view);
  const layouts = plan && phases && (
    <div className="planning-board__layouts" role="group" aria-label="Phase layout">
      {LAYOUTS.map((value) => (
        <button key={value} type="button" aria-pressed={view === value} onClick={() => onView(value)}>{LABELS[value]}</button>
      ))}
    </div>
  );
  if (!diagrams) return layouts === false ? null : layouts;
  return (
    <>
      <div className="planning-board__layouts planning-board__views" role="group" aria-label="Plan mode">
        <button type="button" aria-pressed={phases} onClick={() => onView(phases ? view : layout ?? "flow")}>Phases</button>
        <span className="planning-board__divider" aria-hidden="true" />
        {PLAN_DIAGRAMS.map((value) => (
          <button key={value} type="button" aria-pressed={view === value} onClick={() => onView(value)}>{LABELS[value]}</button>
        ))}
      </div>
      {layouts}
    </>
  );
}
