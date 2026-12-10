/** Surface bounded team-review status from the vision canvas and link to the full review view. */

import type { CanvasFact, CanvasProjection } from "../core/canvas.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";

export interface ConsultationProgressBannerProps {
  readonly canvases: readonly CanvasProjection[];
  readonly onOpenVision: () => void;
}

/** UI-152/UI-162: surfaces exact service-projected review lifecycle in every chat. */
export function ConsultationProgressBanner({
  canvases,
  onOpenVision,
}: ConsultationProgressBannerProps) {
  const reviews = visibleConsultationFacts(canvases);
  if (reviews.length === 0) return null;
  const needsDecision = reviews.some(({ state }) => state === "unknown");
  const inProgress = reviews.some(({ state }) => state === "provisional");
  return (
    <section className="consultation-progress" aria-label="Team review status">
      <FactoryIcon name="activity" size={19} />
      <div className="consultation-progress__body" role="status" aria-live="polite">
        <span className="consultation-progress__eyebrow">
          {needsDecision
            ? "Team review needs attention"
            : !inProgress
              ? "Team review complete"
              : reviews.length === 1
              ? "Team review in progress"
              : `${reviews.length} team reviews in progress`}
        </span>
        <ul>
          {reviews.map((review) => (
            <li key={review.factId}>
              <strong>{review.label}</strong>
              <span>{review.stateLabel}</span>
              {review.detail !== undefined && <small>{review.detail}</small>}
            </li>
          ))}
        </ul>
      </div>
      <button type="button" onClick={onOpenVision}>
        Open review details
      </button>
    </section>
  );
}

/** Prefer unresolved consultation facts in projected order; otherwise retain only the last completed fact. */
export function visibleConsultationFacts(
  canvases: readonly CanvasProjection[],
): readonly CanvasFact[] {
  const vision = canvases.find(({ envelope }) => envelope.viewKind === "vision");
  const consultations = vision?.envelope.viewModel.groups.find(
    ({ groupId }) => groupId === "consultations",
  );
  const facts = consultations?.facts.filter(
    ({ factId, state }) =>
      factId !== "consultations-none" &&
      (state === "provisional" || state === "unknown" || state === "observed"),
  ) ?? [];
  const live = facts.filter(({ state }) => state !== "observed");
  return live.length > 0 ? live : facts.slice(-1);
}
