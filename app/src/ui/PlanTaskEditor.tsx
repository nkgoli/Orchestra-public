/**
 * ADR-312 step 3: editing a planned task on the board. One save sends its title, owner and
 * phase as one typed edit, so the Agent hears of it once; Move up and Move down reorder it
 * within its phase. The service validates every change and projects the result (UI-157).
 */

import { useState } from "react";
import type { ProjectPlanDecision, ProjectPlanEditOp, WorkPlanNode, WorkPlanPhase, WorkPlanProjection } from "../core/project-plan.js";

const OWNER_LABELS: Record<WorkPlanNode["owner"], string> = { you: "You", agent: "Agent", team: "Team" };

/** The editor for one planned task of a phase that is neither done nor waiting for review. */
export function PlanTaskEditor({ plan, phase, node, onPlanDecision }: {
  readonly plan: WorkPlanProjection;
  readonly phase: WorkPlanPhase;
  readonly node: WorkPlanNode & { readonly planTaskId: string };
  readonly onPlanDecision: (decision: ProjectPlanDecision) => Promise<boolean>;
}) {
  const [title, setTitle] = useState(node.title);
  const [owner, setOwner] = useState(node.owner);
  const [stageId, setStageId] = useState(phase.id);
  const [pending, setPending] = useState(false);
  const taskId = node.planTaskId;
  // Planned tasks come first in a phase, in plan order; Tasks filed outside the plan are not reordered.
  const planned = phase.nodes.flatMap(({ key, planTaskId }) => planTaskId === undefined ? [] : [{ key, planTaskId }]);
  const index = planned.findIndex(({ key }) => key === node.key);
  const trimmed = title.trim();
  const changes: ProjectPlanEditOp[] = [
    ...(trimmed === node.title && owner === node.owner ? [] : [{ op: "updateTask" as const, taskId,
      ...(trimmed === node.title ? {} : { title: trimmed }), ...(owner === node.owner ? {} : { owner }) }]),
    ...(stageId === phase.id ? [] : [{ op: "moveTask" as const, taskId, stageId }]),
  ];

  /** Send one typed edit batch; the projection shows the result. */
  const send = async (ops: readonly ProjectPlanEditOp[]): Promise<void> => {
    setPending(true);
    try {
      await onPlanDecision({ kind: "edit", expectedVersion: plan.version, ops });
    } finally {
      setPending(false);
    }
  };
  /** Moves the task before the planned task at a position, or to the end when there is none. */
  const moveBefore = (position: number): Promise<void> => {
    const before = planned[position]?.planTaskId;
    return send([{ op: "moveTask", taskId, stageId: phase.id, ...(before === undefined ? {} : { before }) }]);
  };

  return (
    <form className="planning-editor" aria-label={`Edit ${node.title}`} onSubmit={(event) => {
      event.preventDefault();
      if (trimmed !== "" && changes.length > 0) void send(changes);
    }}>
      <label>
        Title
        <input value={title} maxLength={32} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label>
        Owner
        <select value={owner} onChange={(event) => setOwner(event.target.value as WorkPlanNode["owner"])}>
          {(Object.keys(OWNER_LABELS) as WorkPlanNode["owner"][]).map((value) => <option key={value} value={value}>{OWNER_LABELS[value]}</option>)}
        </select>
      </label>
      <label>
        Phase
        <select value={stageId} onChange={(event) => setStageId(event.target.value)}>
          {plan.phases.filter(({ status }) => status !== "done" && status !== "inReview").map((candidate) => (
            <option key={candidate.id} value={candidate.id}>Phase {candidate.number}: {candidate.title}</option>
          ))}
        </select>
      </label>
      <div className="planning-editor__actions">
        <button type="submit" disabled={pending || trimmed === "" || changes.length === 0}>Save changes</button>
        <button type="button" disabled={pending || index <= 0} onClick={() => void moveBefore(index - 1)}>Move up</button>
        <button type="button" disabled={pending || index < 0 || index >= planned.length - 1} onClick={() => void moveBefore(index + 2)}>Move down</button>
      </div>
    </form>
  );
}
