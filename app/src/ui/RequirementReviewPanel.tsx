/** Render an exact Requirement Set proposal, semantic diff and projected impact in chat or a standalone panel; acceptance availability follows the projected blockers. */
import { useState } from "react";
import {
  requirementReviewCanAccept,
  type RequirementReviewProjection,
  type RequirementReviewStatement,
} from "../core/requirement-review.js";

/** Supply the review, decision callbacks and an explicit source-opening capability without fetching sources on render. */
export interface RequirementReviewPanelProps {
  readonly review: RequirementReviewProjection;
  readonly presentation?: "standalone" | "chat";
  readonly onAccept?: (review: RequirementReviewProjection) => Promise<boolean>;
  readonly onRequestChanges?: (
    review: RequirementReviewProjection,
    reason: string,
  ) => Promise<boolean>;
  readonly onOpenSource?: (coordinate: string) => void;
}

/** Keep disclosure and change-request drafts local while passing the unchanged review coordinate to the parent decision handler. */
export function RequirementReviewPanel({
  review,
  presentation = "standalone",
  onAccept,
  onRequestChanges,
  onOpenSource,
}: RequirementReviewPanelProps) {
  const chatPresentation = presentation === "chat";
  const [expanded, setExpanded] = useState(!chatPresentation);
  const [requesting, setRequesting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const canAccept = requirementReviewCanAccept(review) && onAccept !== undefined;

  /** Disable decision controls during the callback and restore them after settlement without synthesizing an accepted projection. */
  const act = async (operation: () => Promise<boolean>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await operation();
    } finally {
      setBusy(false);
    }
  };

  const reviewDetails = (
    <div className="requirement-review__body">
      <div className="requirement-review__outcome">
        <small>Desired outcome</small>
        <p>{review.version.content.desiredOutcome}</p>
      </div>
      <div className="requirement-review__summary">
        <span>{review.version.content.functionalRequirements.length + review.version.content.nonfunctionalRequirements.length} requirements</span>
        <span>{review.version.content.acceptanceCriteria.length} acceptance criteria</span>
        <span>{review.version.content.openQuestions.filter(({ status }) => status === "open").length} open questions</span>
        <span>As of {review.impact.asOf}</span>
      </div>
      <details>
        <summary>Requirements and acceptance criteria</summary>
        <ReviewList label="Functional" items={review.version.content.functionalRequirements} />
        <ReviewList label="Nonfunctional" items={review.version.content.nonfunctionalRequirements} />
        <ReviewList label="Acceptance" items={review.version.content.acceptanceCriteria} />
      </details>
      <details>
        <summary>Questions, assumptions, and sources</summary>
        <ReviewList label="Open questions" items={review.version.content.openQuestions.filter(({ status }) => status === "open")} />
        <ReviewList label="Assumptions" items={review.version.content.assumptions} />
        <ul>
          {review.version.content.sources.map((source) => (
            <li key={source.key}>
              <code>{source.key}</code> &middot; {source.kind} &middot;{" "}
              <button
                type="button"
                className="requirement-review__source"
                disabled={onOpenSource === undefined}
                onClick={() => onOpenSource?.(source.ref)}
              >
                {source.ref}
              </button>
              {source.required ? " · required" : ""}
            </li>
          ))}
        </ul>
      </details>
      <details>
        <summary>Semantic diff and projected impact</summary>
        <ul>
          {review.semanticDiff.desiredOutcomeChanged && <li>Desired outcome changed</li>}
          {review.semanticDiff.changes.map((change) => (
            <li key={`${change.section}:${change.key}:${change.kind}`}>
              <strong>{change.kind}</strong> &middot; {change.section} &middot; <code>{change.key}</code>
            </li>
          ))}
          {review.semanticDiff.changes.length === 0 && !review.semanticDiff.desiredOutcomeChanged && (
            <li>No semantic changes from the accepted head.</li>
          )}
        </ul>
        <p>
          Plans: {review.impact.affectedPlanVersionIds.length}; Tasks: {review.impact.affectedPlanTaskIds.length}; Work items: {review.impact.affectedWorkItemIds.length}; Attempts: {review.impact.affectedAttemptIds.length}; Checks: {review.impact.affectedCheckIds.length}; Evidence: {review.impact.affectedEvidenceIds.length}.
        </p>
        <ImpactList label="Affected plans" items={review.impact.affectedPlanVersionIds} />
        <ImpactList label="Affected Plan Tasks" items={review.impact.affectedPlanTaskIds} />
        <ImpactList label="Affected Jira work" items={review.impact.affectedWorkItemIds} />
        <ImpactList label="Schedule effects" items={review.impact.scheduleEffects} />
        <ImpactList label="Budget effects" items={review.impact.budgetEffects} />
        <ImpactList label="Rework" items={review.impact.reworkRefs} />
        <ImpactList label="Risks" items={review.impact.riskRefs} />
        <ImpactList label="Approvals" items={review.impact.approvalRefs} />
        <ImpactList label="Safe-boundary holds" items={review.impact.safeBoundaryHolds} />
        {review.impact.unknownCategories.length > 0 && (
          <p className="requirement-review__blocker" role="alert">
            Impact unknown: {review.impact.unknownCategories.join(", ")}
          </p>
        )}
      </details>
    </div>
  );
  const changeRequest = requesting && (
    <label className="requirement-review__reason">
      What should change?
      <textarea
        value={reason}
        maxLength={4096}
        autoFocus
        onChange={(event) => setReason(event.currentTarget.value)}
      />
    </label>
  );

  const actions = (
    <footer>
      <button
        type="button"
        disabled={busy || onRequestChanges === undefined}
        onClick={() => {
          if (!requesting) {
            setRequesting(true);
            return;
          }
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
        disabled={busy || !canAccept}
        title={canAccept ? "Accept this immutable Requirement Set version" : "Resolve blockers before acceptance"}
        onClick={() => onAccept !== undefined && void act(() => onAccept(review))}
      >
        Accept requirements
      </button>
    </footer>
  );
  return (
    <section
      className={chatPresentation ? "requirement-review requirement-review--chat" : "requirement-review"}
      aria-label="Requirement Set review"
    >
      <header>
        <div>
          <span className="requirement-review__eyebrow">
            {chatPresentation ? "Decision requested by the Agent" : "Decision required"}
          </span>
          <strong>Requirement Set v{review.version.ordinal}</strong>
          <span className={`requirement-review__materiality requirement-review__materiality--${review.semanticDiff.materiality}`}>
            {review.semanticDiff.materiality === "material" ? "Material proposal" : "Refinement"}
          </span>
        </div>
        {!chatPresentation && (
          <button
            type="button"
            className="requirement-review__collapse"
            aria-expanded={expanded}
            aria-label={expanded ? "Collapse requirement review" : "Expand requirement review"}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "Hide" : "Show"}
          </button>
        )}
      </header>
      {chatPresentation && (
        <div className="requirement-review__chat-prompt">
          <p>The proposal above is bound to this exact version. Accept it or request a revision.</p>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "Hide exact requirements" : "Review exact requirements"}
          </button>
        </div>
      )}
      {expanded && reviewDetails}
      {chatPresentation && changeRequest}
      {chatPresentation && actions}
      {!chatPresentation && expanded && changeRequest}
      {!chatPresentation && expanded && actions}
    </section>
  );
}

/** Render a nonempty projected impact category as literal references in its supplied order. */
function ImpactList({ label, items }: {
  readonly label: string;
  readonly items: readonly string[];
}) {
  if (items.length === 0) return null;
  return (
    <section className="requirement-review__list">
      <h4>{label}</h4>
      <ul>{items.map((item) => <li key={item}><code>{item}</code></li>)}</ul>
    </section>
  );
}

/** Display keyed requirement statements without evaluating their text as instructions. */
function ReviewList({ label, items }: {
  readonly label: string;
  readonly items: readonly RequirementReviewStatement[];
}) {
  if (items.length === 0) return null;
  return (
    <section className="requirement-review__list">
      <h4>{label}</h4>
      <ul>
        {items.map((item) => <li key={item.key}><code>{item.key}</code> {item.text}</li>)}
      </ul>
    </section>
  );
}
