/** The Progress timeline follows the saved build phases and shares Task status with the planning board. */
import { useId, useState } from "react";
import type { WorkPlanPhase, WorkPlanProjection } from "../core/project-plan.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { EXECUTION_LABELS, nodeExecution, phaseLabel } from "./plan-execution.js";
import { useTaskActivity } from "./task-execution.js";
import type { ProjectJourneyInput } from "./use-project-journey.js";
import "./journey-phases.css";

interface PhaseProps {
  readonly input: ProjectJourneyInput;
  readonly plan: WorkPlanProjection;
  readonly automaticStages: ReadonlySet<string>;
  readonly animate: boolean;
}

const current = (phase: WorkPlanPhase) => phase.status === "active" || phase.status === "inReview";

/** Follow the current phase on updates. Parallel phases take precedence over adjacent history. */
function nearby(phases: readonly WorkPlanPhase[]) {
  const live = phases.filter(current);
  if (live.length > 1) return live;
  const index = live[0] ? phases.indexOf(live[0]) : phases.findIndex(phase => phase.status !== "done");
  const focus = index === -1 ? phases.length : index;
  const start = Math.max(0, Math.min(focus - 1, phases.length - 3));
  return phases.slice(start, start + 3);
}

/** Phase 0 is already represented by the plan card. A phase in review still counts as unfinished. */
export function JourneyPhases({ input, plan, automaticStages, animate }: PhaseProps) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const phases = plan.phases?.filter(phase => phase.number > 0) ?? [];
  if (phases.length === 0) return null;
  // The summary prioritizes a phase in review. Only that step is current for assistive technology.
  const position = input.projection.workHierarchy?.flow?.code.phase?.position;
  const primary = phases.find(phase => current(phase) && phase.number === position) ?? phases.find(current);
  const done = phases.filter(phase => phase.status === "done").length;
  const preview = phases.length <= 4 ? phases : nearby(phases);
  const canExpand = preview.length < phases.length;
  return <section className="journey-phases" aria-label="Phase progress" data-motion={animate}>
    <div className="journey-overview__heading">
      <h2>Phase progress</h2>
      <span>{done} of {phases.length} complete</span>
      {canExpand && <button type="button" aria-controls={listId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show fewer" : "Show all phases"}<FactoryIcon name="chevronDown" size={15} />
      </button>}
    </div>
    {/* At high counts, a continuous meter keeps progress legible without a subpixel mark per phase. */}
    {phases.length <= 40
      ? <div className="journey-phases__track" aria-hidden="true">
        {phases.map(phase => <span key={phase.id} data-state={phase.status} />)}
      </div>
      : <progress value={done} max={phases.length} aria-label="Completed phases" />}
    <ol id={listId} className="journey-phases__list" data-expanded={expanded || preview.length > 4}>
      {(expanded ? phases : preview).map(phase => <PhaseRow key={phase.id} phase={phase} input={input} primary={phase === primary}
        automatic={automaticStages.has(phase.id)} />)}
    </ol>
  </section>;
}

function PhaseRow({ phase, input, automatic, primary }: {
  phase: WorkPlanPhase; input: ProjectJourneyInput; automatic: boolean; primary: boolean;
}) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const hasDetails = !!phase.goal || phase.nodes.length > 0 || !!input.onOpenAssets;
  const label = automatic ? "Continuing automatically" : phaseLabel(phase);
  const line = <>
    <span className="journey-phase__number"><span aria-hidden="true" className="journey-phase__dot">
      {phase.status === "done" && <FactoryIcon name="check" size={13} />}
    </span>Phase {phase.number}</span>
    <strong>{phase.title}</strong>
    {!!phase.progress?.total && <span className="journey-phase__tasks">
      {phase.progress.done} of {phase.progress.total} {phase.progress.total === 1 ? "Task" : "Tasks"} done
    </span>}
    <span className="journey-phase__status">{label}</span>
    {hasDetails && <FactoryIcon name="chevronDown" size={15} />}
  </>;
  return <li data-state={phase.status} data-current={current(phase)} aria-current={primary ? "step" : undefined}>
    {hasDetails ? <button className="journey-phase__row" type="button" aria-expanded={open} aria-controls={detailId}
      onClick={() => setOpen(!open)}>{line}</button> : <div className="journey-phase__row">{line}</div>}
    {hasDetails && <div id={detailId} hidden={!open} className="journey-phase__details">
      {open && <PhaseDetails input={input} phase={phase} />}
    </div>}
  </li>;
}

/** Resolve owner activity and links only for inspected phases, including when older Tasks arrive on demand. */
function PhaseDetails({ input, phase }: { input: ProjectJourneyInput; phase: WorkPlanPhase }) {
  const work = input.projection.workHierarchy;
  const activityFor = useTaskActivity(work?.asOfPosition ?? "", input.projection.agentActivity);
  const items = new Map(work?.items.map(item => [item.id, item]));
  const openTask = input.onOpenTask;
  return <>
    {phase.goal && <p>{phase.goal}</p>}
    {phase.nodes.length > 0 && <ul aria-label={"Tasks in Phase " + phase.number}>
      {phase.nodes.map(node => {
        const item = node.workItemId ? items.get(node.workItemId) : undefined;
        const execution = nodeExecution(node, item, phase, activityFor);
        return <li key={node.key}>
          {item && openTask ? <button type="button" onClick={() => openTask(item)}>
            {node.title}<FactoryIcon name="arrowRight" size={13} />
          </button> : <span>{node.title}</span>}
          <small>{execution.label ?? EXECUTION_LABELS[execution.state]}</small>
        </li>;
      })}
    </ul>}
    {input.onOpenAssets && <button type="button" className="journey-phase__assets" onClick={() => input.onOpenAssets?.(phase.id)}>
      <FactoryIcon name="image" size={15} />View assets
    </button>}
  </>;
}
