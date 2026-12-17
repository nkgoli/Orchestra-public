/**
 * ADR-405: the words for the project's one flow. The service projects where each step stands
 * (`workHierarchy.flow`); this formats its numbers and states for the rail, and an empty step's request for
 * the message box (UI-157). Nothing here advances a step or sends a word.
 */
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";

export type WorkFlow = NonNullable<NonNullable<ProjectCockpitProjection["workHierarchy"]>["flow"]>;
export type FlowStep = WorkFlow["current"];

/** The flow in order; the rail numbers its steps from one. */
export const FLOW_STEPS: readonly FlowStep[] = ["mindmap", "design", "plan", "code"];

/** A count with its noun, such as "1 mind map" or "3 screens". */
const count = (value: number, one: string, many: string): string => `${value} ${value === 1 ? one : many}`;

/** A saved design can still be waiting for individual screens while the plan moves ahead. */
export function pendingDesignProgress({ readyScreens, screens }: WorkFlow["design"]): string | undefined {
  return readyScreens !== undefined && readyScreens < screens ? `${readyScreens} of ${count(screens, "screen", "screens")} ready` : undefined;
}

/** A step as the rail shows it, including Design while other stages run in parallel. */
export function flowStepView(flow: WorkFlow, step: FlowStep, continuing = false): { readonly text: string; readonly status: "current" | "inProgress" | "done" | "notStarted" } {
  const text = step === "mindmap" ? flow.mindmap.mindMaps === 0 ? "Not started" : count(flow.mindmap.mindMaps, "mind map", "mind maps")
    : step === "design" ? flow.design.designs === 0 ? "Not started"
      : `${count(flow.design.designs, "design", "designs")} · ${count(flow.design.screens, "screen", "screens")}`
    : continuing && flow[step].state === "inReview" ? "Continuing automatically"
    : step === "plan" ? planText(flow.plan) : codeText(flow.code);
  if (step === "design" && flow.design.readyScreens !== undefined && flow.design.screens > 0) {
    const progress = pendingDesignProgress(flow.design);
    return progress ? { text: "Design in progress · " + progress, status: "inProgress" } : { text, status: "done" };
  }
  const at = FLOW_STEPS.indexOf(step), current = FLOW_STEPS.indexOf(flow.current);
  // A step behind the one in hand is done when it holds work; one the project skipped stays not started.
  const holdsWork = step === "mindmap" ? flow.mindmap.mindMaps > 0 : step === "design" ? flow.design.designs > 0
    : step === "plan" ? flow.plan.state === "accepted" : flow.code.state === "done";
  const status = at === current ? step === "code" && flow.code.state === "done" ? "done" : "current"
    : at < current && holdsWork ? "done" : "notStarted";
  return { text, status };
}

function planText(plan: WorkFlow["plan"]): string {
  const phases = plan.phases === 0 ? "" : ` · ${count(plan.phases, "phase", "phases")}`;
  return plan.state === "notStarted" ? "Not started" : plan.state === "draft" ? `Draft${phases}`
    : plan.state === "inReview" ? "Waiting for your approval" : `Approved${phases}`;
}

function codeText(code: WorkFlow["code"]): string {
  const phase = code.phase === undefined ? undefined : `phase ${code.phase.position} of ${code.phase.of}`;
  return code.state === "notStarted" ? "After the plan" : code.state === "done" ? "Done"
    : code.state === "inReview" ? phase === undefined ? "Waiting for your approval" : `${phase[0]!.toUpperCase()}${phase.slice(1)} waits for you`
      : phase === undefined ? "Building" : `Building ${phase}`;
}

/**
 * ADR-405: an empty step's request, citing the step before it, for the human to change and send. The Mind map step asks for
 * the project's mind map, Design for the newest mind map's screens, and Plan, while no plan is recorded, for a plan that
 * builds the newest design's screens.
 */
export function flowStarter(flow: WorkFlow, step: FlowStep): { readonly label: string; readonly words: string } | undefined {
  if (step === "mindmap") return flow.mindmap.mindMaps > 0 ? undefined
    : { label: "Ask the Agent for a mind map", words: "Mind map this project: its people, its features and its constraints." };
  if (step === "design") return flow.design.designs > 0 ? undefined : { label: "Ask the Agent to design the screens",
    words: flow.mindmap.latest === undefined ? "Design the main screens of this app."
      : `Design the screens for the features in Diagrams/${flow.mindmap.latest.name}.` };
  if (step === "plan") return flow.plan.state !== "notStarted" || flow.design.latest === undefined ? undefined
    : { label: "Ask the Agent to plan it", words: `Plan how to build the screens in Designs/${flow.design.latest.name}, in phases.` };
  return undefined;
}
