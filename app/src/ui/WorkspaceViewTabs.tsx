/**
 * ADR-409: the project's views as pill tabs in the top bar, Chat and then the flow's numbered steps
 * (ADR-405). Where each step stands is the service's projection; the pills only draw it (UI-157).
 */
import { useId } from "react";
import { FLOW_STEPS, flowStepView, type FlowStep, type WorkFlow } from "./flow-steps.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import "./workspace-view-tabs.css";

/** The views the top bar switches between. */
export type WorkspaceView = "chat" | "map" | "design" | "plan" | "code";

type ProjectTab = WorkspaceView | "progress";

const LABELS: Record<ProjectTab, string> = { progress: "Progress", chat: "Chat", map: "Mind map", design: "Design", plan: "Plan", code: "Code" };
const ICONS = { progress: "activity", chat: "messages", map: "mindmap", design: "palette", plan: "brain", code: "code" } as const satisfies Record<ProjectTab, string>;
/** What a pill opens, for its hover description while its step has nothing to say. */
const ABOUT: Record<ProjectTab, string> = { progress: "Project progress, feedback and mode", chat: "Chat with the Agent", map: "Mind map: map the project with the Agent",
  design: "Design: review the project’s visual direction and artifacts", plan: "Plan: plan the build with the Agent", code: "Code: the project's files" };
/** The flow's step each pill stands for. */
const STEPS: Readonly<Partial<Record<ProjectTab, FlowStep>>> = { map: "mindmap", design: "design", plan: "plan", code: "code" };

export interface WorkspaceViewTabsProps {
  /** The view on show; none on team setup, which is not one of the views. */
  readonly view?: ProjectTab | undefined;
  readonly onProgress?: (() => void) | undefined;
  /** Shows Chat or Code. */
  readonly onViewChange?: (view: "chat" | "code") => void;
  /** Paint the project's navigation before its authenticated actions are available. */
  readonly pending?: boolean;
  /** The steps with a view of their own open through these; a step without one has no pill. */
  readonly onOpenMap?: (() => void) | undefined;
  readonly onOpenDesign?: (() => void) | undefined;
  readonly onOpenPlan?: (() => void) | undefined;
  /** The Mind map, Design and Plan views work with the project's Agent. */
  readonly agentReady: boolean;
  /** Where each step stands, as the service projects it. */
  readonly flow?: WorkFlow | undefined;
  /** ADR-311: how many things in the plan wait on the human. */
  readonly planWaiting?: number | undefined;
  readonly planContinuing?: boolean | undefined;
}

/** ADR-409: one track of pills; the view on show is raised, and each pill says where its step stands on hover and focus. */
export function WorkspaceViewTabs({ view, onProgress, onViewChange, onOpenMap, onOpenDesign, onOpenPlan, agentReady, flow, planWaiting, planContinuing, pending = false }: WorkspaceViewTabsProps) {
  const id = useId();
  const views: readonly ProjectTab[] = ["chat", ...(onProgress ? ["progress" as const] : []), ...(onOpenMap || pending ? ["map" as const] : []),
    ...(onOpenDesign || pending ? ["design" as const] : []), ...(onOpenPlan || pending ? ["plan" as const] : []), "code"];
  // Mind map, Design and Plan work with the Agent; from team setup, so does the conversation.
  const enabled = (next: ProjectTab): boolean => !pending && (next === "progress" || next === "code" || agentReady || (next === "chat" && view !== undefined));
  /** Opens a view; the view on show stays, so its own pill never closes it. */
  const choose = (next: ProjectTab): void => {
    if (next === view) return;
    if (next === "progress") onProgress?.();
    else if (next === "map") onOpenMap?.();
    else if (next === "design") onOpenDesign?.();
    else if (next === "plan") onOpenPlan?.();
    else onViewChange?.(next);
  };
  const waiting = planWaiting ?? 0;
  // One pill takes the Tab key: the view on show, or the first that opens.
  const tabbable = view ?? views.find(enabled);
  return (
    <div className="workspace-view-tabs" role="tablist" aria-label="Project navigation">
      {views.map((tab) => {
        const step = STEPS[tab];
        const state = step === undefined || flow === undefined ? undefined : flowStepView(flow, step, planContinuing);
        const said = [state?.text, tab === "plan" && waiting > 0 ? `${waiting} waiting on you` : undefined]
          .filter((part): part is string => part !== undefined).join(" · ");
        return (
          <button key={tab} type="button" role="tab" id={`${id}-${tab}`} aria-selected={view === tab}
            aria-labelledby={`${id}-${tab}-label`} {...(said.length === 0 ? {} : { "aria-describedby": `${id}-${tab}-state` })}
            aria-current={state?.status === "current" || (state?.status === "inProgress" && flow?.current === step) ? "step" : undefined} data-flow={state?.status}
            data-tip={said.length === 0 ? ABOUT[tab] : `${LABELS[tab]} · ${said}`}
            tabIndex={tab === tabbable ? 0 : -1} disabled={!enabled(tab)}
            onClick={() => choose(tab)}
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const open = views.filter(enabled);
              const at = open.indexOf(tab);
              const next = event.key === "Home" ? open[0]! : event.key === "End" ? open.at(-1)!
                : open[(at + (event.key === "ArrowRight" ? 1 : open.length - 1)) % open.length]!;
              choose(next);
              event.currentTarget.ownerDocument.getElementById(`${id}-${next}`)?.focus();
            }}>
            {/* A step's number and the Plan's count are drawn from data attributes, so the pill's text stays its name (WCAG 2.5.3); a done
                step shows a check, and the description says what waits. */}
            {step !== undefined && <span className="workspace-view-tabs__number" data-number={FLOW_STEPS.indexOf(step) + 1} aria-hidden="true">
              {state?.status === "done" && <FactoryIcon name="check" size={10} />}
            </span>}
            <span className="workspace-view-tabs__icon" aria-hidden="true"><FactoryIcon name={ICONS[tab]} size={14} /></span>
            <span className="workspace-view-tabs__label" id={`${id}-${tab}-label`}>{LABELS[tab]}</span>
            {tab === "plan" && waiting > 0 && <span className="workspace-toolbar__badge" data-count={waiting} aria-hidden="true" />}
            {said.length > 0 && <span className="sr-only" id={`${id}-${tab}-state`}>{said}</span>}
          </button>
        );
      })}
    </div>
  );
}
