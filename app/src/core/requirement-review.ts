/** Expose shared Requirement Set review types and the display eligibility check for explicit acceptance; the service still validates the decision. */
import type { RequirementReviewProjection } from '@orchestra/schemas/wire';
export type { RequirementReviewProjection,RequirementReviewStatement } from '@orchestra/schemas/wire';

/** Require cleared policy/source/criterion/impact blockers, satisfied approvals and no open blocking question. */
export function requirementReviewCanAccept(review: RequirementReviewProjection): boolean {
  return !review.blockers.policyHold &&
    review.blockers.requiredApprovalsSatisfied &&
    review.blockers.missingRequiredSourceKeys.length === 0 &&
    review.blockers.invalidCriterionKeys.length === 0 &&
    !review.blockers.unknownImpactBlocks &&
    !review.version.content.openQuestions.some(
      ({ blocking, status }) => blocking && status === "open",
    );
}
