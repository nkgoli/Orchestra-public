/** Show the projected Plan Version and its requirement binding, delegating explicit acceptance or revision requests to supplied command callbacks. */
import { useState } from "react";
import type { PlanReviewProjection } from "../core/plan-review.js";

/** An exact review projection and optional decision capabilities; absent callbacks disable their controls. */
export interface PlanReviewPanelProps {
  readonly review: PlanReviewProjection;
  readonly onAccept?: (review: PlanReviewProjection) => Promise<boolean>;
  readonly onRequestChanges?: (
    review: PlanReviewProjection,
    reason: string,
  ) => Promise<boolean>;
}

/** Render plan structure, acceptance mappings and risks without treating local button feedback as plan acceptance. */
export function PlanReviewPanel({ review, onAccept, onRequestChanges }: PlanReviewPanelProps) {
  const [expanded, setExpanded] = useState(true);
  const [requesting, setRequesting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  /** Hold the local busy state around the selected callback and release it on either settlement; the parent owns decision results. */
  const act = async (operation: () => Promise<boolean>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try { await operation(); } finally { setBusy(false); }
  };
  return (
    <section className="requirement-review plan-review" aria-label="Plan Version review">
      <header>
        <div>
          <span className="requirement-review__eyebrow">Decision required</span>
          <strong>Plan Version {review.version.ordinal}</strong>
          <span className="requirement-review__materiality">Blueprint proposal</span>
        </div>
        <button
          type="button"
          className="requirement-review__collapse"
          aria-expanded={expanded}
          aria-label={expanded ? "Collapse plan review" : "Expand plan review"}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Hide" : "Show"}
        </button>
      </header>
      {expanded && (
        <div className="requirement-review__body">
          <div className="requirement-review__outcome">
            <small>Accepted Requirement Set</small>
            <p>
              Version {review.version.requirementSetBinding.requirementSetOrdinal}{" "}
              <code>{review.version.requirementSetBinding.requirementSetVersionId}</code>
            </p>
          </div>
          <div className="requirement-review__summary">
            <span>{review.version.content.milestones.length} iterations</span>
            <span>{review.version.content.features.length} features</span>
            <span>{review.version.content.tasks.length} planned tasks</span>
            <span>{review.version.content.openQuestions.length} open questions</span>
          </div>
          {review.version.content.milestones.map((milestone) => (
            <details key={milestone.milestoneId} open>
              <summary>{milestone.title ?? milestone.milestoneId}</summary>
              {milestone.description !== undefined && <p>{milestone.description}</p>}
              <ul>
                {review.version.content.features
                  .filter(({ milestoneId }) => milestoneId === milestone.milestoneId)
                  .map((feature) => (
                    <li key={feature.featureId}>
                      <strong>{feature.title ?? feature.featureId}</strong>
                      {feature.assignedAgentName !== undefined && <> &middot; owner {feature.assignedAgentName}</>}
                      {(feature.dependsOnFeatureIds?.length ?? 0) > 0 && <> &middot; depends on {feature.dependsOnFeatureIds?.join(", ")}</>}
                      {feature.description !== undefined && <p>{feature.description}</p>}
                    </li>
                  ))}
              </ul>
            </details>
          ))}
          <details>
            <summary>Acceptance mappings and evidence</summary>
            <ul>
              {review.version.content.tasks.map((task) => (
                <li key={task.taskId}>
                  <strong>{task.title ?? task.taskKey}</strong>{" "}
                  <code>{task.requirementKeys.join(", ")}</code> &rarr;{" "}
                  <code>{task.acceptanceCriterionKeys.join(", ")}</code>
                  <p>{task.evidenceRequirements?.join("; ")}</p>
                  {task.stopCondition !== undefined && <p><strong>Stop:</strong> {task.stopCondition}</p>}
                  {(task.expectedArtifacts?.length ?? 0) > 0 && <p><strong>Artifacts:</strong> {task.expectedArtifacts?.join("; ")}</p>}
                </li>
              ))}
            </ul>
          </details>
          {(review.version.content.assumptions.length > 0 ||
            review.version.content.openQuestions.length > 0 ||
            (review.version.content.risks?.length ?? 0) > 0) && (
            <details>
              <summary>Assumptions, questions, and risks</summary>
              <p><strong>Assumptions:</strong> {review.version.content.assumptions.join("; ") || "None"}</p>
              <p><strong>Questions:</strong> {review.version.content.openQuestions.join("; ") || "None"}</p>
              <p><strong>Risks:</strong> {review.version.content.risks?.join("; ") || "None"}</p>
            </details>
          )}
          {requesting && (
            <label className="requirement-review__reason">
              What should change?
              <textarea value={reason} maxLength={4096} autoFocus onChange={(event) => setReason(event.currentTarget.value)} />
            </label>
          )}
          <footer>
            <button
              type="button"
              disabled={busy || onRequestChanges === undefined}
              onClick={() => {
                if (!requesting) { setRequesting(true); return; }
                if (reason.trim().length > 0 && onRequestChanges !== undefined) {
                  void act(() => onRequestChanges(review, reason.trim()));
                }
              }}
            >
              {requesting ? "Send change request" : "Request changes"}
            </button>
            <button
              type="button"
              className="requirement-review__accept"
              disabled={busy || onAccept === undefined}
              onClick={() => onAccept !== undefined && void act(() => onAccept(review))}
            >
              Accept plan
            </button>
          </footer>
        </div>
      )}
    </section>
  );
}
