/** Checks exact Requirement Set disclosure, source drill-down, explicit decisions, and blocking-question presentation. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { RequirementReviewProjection } from "../../core/requirement-review.js";
import { RequirementReviewPanel } from "../RequirementReviewPanel.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

/** Creates the Requirement Set review mount. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the review panel and removes its container. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

/** Builds the reviewed version and its impact, optionally adding a blocking unresolved question. */
function proposal(blocked = false): RequirementReviewProjection {
  const statement = { key: "FR-1", text: "Work offline", sourceKeys: ["source-1"] };
  return {
    requirementSetId: "requirements-1",
    aggregateVersion: 3,
    headGeneration: 0,
    version: {
      id: "version-1",
      ordinal: 1,
      contentHash: "hash-1",
      createdAt: "2026-08-13T00:00:00.000Z",
      content: {
        desiredOutcome: "A dependable offline workspace",
        functionalRequirements: [statement],
        nonfunctionalRequirements: [],
        constraints: [],
        exclusions: [],
        assumptions: [],
        openQuestions: blocked ? [{
          ...statement,
          key: "Q-1",
          blocking: true,
          status: "open",
          affectsDecision: "offline storage",
        }] : [],
        acceptanceCriteria: [{
          ...statement,
          key: "AC-1",
          requirementKeys: ["FR-1"],
          verifierKind: "human",
          evidenceSchemaId: "evidence-v1",
        }],
        risks: [],
        dependencies: [],
        sources: [{ key: "source-1", kind: "projectChat", ref: "message:1", required: true }],
      },
    },
    semanticDiff: {
      toVersionId: "version-1",
      desiredOutcomeChanged: true,
      changes: [{ section: "functionalRequirements", key: "FR-1", kind: "added" }],
      materiality: "material",
      materialReasons: ["first accepted baseline"],
    },
    semanticDiffHash: "a".repeat(64),
    impact: {
      asOf: "42",
      materiality: "material",
      affectedPlanVersionIds: [],
      affectedPlanTaskIds: [],
      affectedWorkItemIds: [],
      affectedAttemptIds: [],
      affectedCheckIds: [],
      affectedEvidenceIds: [],
      scheduleEffects: [],
      budgetEffects: [],
      reworkRefs: [],
      riskRefs: [],
      approvalRefs: [],
      safeBoundaryHolds: [],
      unknownCategories: [],
    },
    impactHash: "b".repeat(64),
    actionHash: "c".repeat(64),
    blockers: {
      missingRequiredSourceKeys: [],
      invalidCriterionKeys: [],
      policyHold: false,
      requiredApprovalsSatisfied: true,
      unknownImpactBlocks: false,
    },
  };
}

it("UI-157/NFR-MNT-001: requirement-review-panel scenario", async () => {
  {
    await assertUICase("keeps the Manager's Markdown primary and exposes exact review details on demand in chat", () => {

        act(() => root.render(
          <RequirementReviewPanel
            review={proposal()}
            presentation="chat"
            onAccept={async () => true}
            onRequestChanges={async () => true}
          />,
        ));

        expect(container.textContent).toContain("Decision requested by the Agent");
        expect(container.textContent).toContain("The proposal above is bound to this exact version");
        expect(container.textContent).not.toContain("A dependable offline workspace");
        expect(container.textContent).toContain("Accept requirements");
        expect(container.textContent).toContain("Request changes");

        const exactReview = [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find(({ textContent }) => textContent === "Review exact requirements");

        act(() => exactReview?.click());

        expect(container.textContent).toContain("A dependable offline workspace");
        expect(container.textContent).toContain("Hide exact requirements");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders inspectable evidence and commits only explicit human actions", async () => {
        const accept = vi.fn(async () => true);
        const requestChanges = vi.fn(async () => true);
        const openSource = vi.fn();
        const review = proposal();
        await act(async () => root.render(
          <RequirementReviewPanel
            review={review}
            onAccept={accept}
            onRequestChanges={requestChanges}
            onOpenSource={openSource}
          />,
        ));
        expect(container.textContent).toContain("A dependable offline workspace");
        const source = container.querySelector<HTMLButtonElement>(".requirement-review__source");

        act(() => source?.click());
        expect(openSource).toHaveBeenCalledWith("message:1");

        const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
        const acceptButton = buttons.find(({ textContent }) => textContent === "Accept requirements");
        await act(async () => acceptButton?.click());
        expect(accept).toHaveBeenCalledWith(review);

        const requestButton = buttons.find(({ textContent }) => textContent === "Request changes");

        act(() => requestButton?.click());
        const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
        await act(async () => {
          if (textarea !== null) {
            const setter = Object.getOwnPropertyDescriptor(
              HTMLTextAreaElement.prototype,
              "value",
            )?.set;
            setter?.call(textarea, "Make the storage choice explicit.");
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
          }
        });
        const sendButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find(({ textContent }) => textContent === "Send change request");
        await act(async () => sendButton?.click());
        expect(requestChanges).toHaveBeenCalledWith(review, "Make the storage choice explicit.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("blocks acceptance while a blocking question remains open", () => {

        act(() => root.render(
          <RequirementReviewPanel review={proposal(true)} onAccept={async () => true} />,
        ));
        const acceptButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find(({ textContent }) => textContent === "Accept requirements");
        expect(acceptButton?.disabled).toBe(true);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("shows the concrete canonical and Project Lead-authored change impact", () => {
        const base = proposal();
        const review = {
          ...base,
          impact: {
            ...base.impact,
            affectedPlanVersionIds: ["plan-version:accepted"],
            affectedPlanTaskIds: ["plan-task:build"],
            affectedWorkItemIds: ["feature:build"],
            affectedAttemptIds: ["attempt:build"],
            affectedCheckIds: ["check:build"],
            affectedEvidenceIds: ["evidence:build"],
            scheduleEffects: ["Replace one delivery cycle."],
            budgetEffects: ["Re-estimate the changed scope."],
            reworkRefs: ["feature:build"],
            riskRefs: ["risk:replacement"],
            approvalRefs: ["approval:owner"],
            safeBoundaryHolds: ["feature:build"],
          },
        };

        act(() => root.render(<RequirementReviewPanel review={review} />));
        expect(container.textContent).toContain("Plans: 1; Tasks: 1; Work items: 1; Attempts: 1; Checks: 1; Evidence: 1.");
        expect(container.textContent).toContain("Replace one delivery cycle.");
        expect(container.textContent).toContain("Safe-boundary holds");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
