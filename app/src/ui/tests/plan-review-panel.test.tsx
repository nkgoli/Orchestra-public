/** Checks displayed Plan bindings and ownership, then forwards explicit accept/change actions with the reviewed projection. */

import { verifyDecisionContinuity } from "./decision-continuity.cases.js";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { PlanReviewProjection } from "../../core/plan-review.js";
import { PlanReviewPanel } from "../PlanReviewPanel.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

/** Creates the Plan review mount for one case. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the review panel and removes the DOM fixture. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

const review = {
  planId: "plan-1",
  aggregateVersion: 2,
  contentHash: "a".repeat(64),
  actionHash: "b".repeat(64),
  version: {
    id: "plan-version-2",
    ordinal: 2,
    parentVersionId: "plan-version-1",
    proposedAt: "2026-08-13T00:00:00.000Z",
    requirementSetBinding: {
      requirementSetId: "requirements-1",
      requirementSetVersionId: "requirements-version-1",
      requirementSetOrdinal: 1,
      requirementSetContentHash: `sha256:${"c".repeat(64)}`,
    },
    content: {
      templateKind: "managerAuthored",
      templateVersion: "managerAuthored-v1",
      milestones: [{ milestoneId: "iteration-1", title: "Delivery", featureIds: ["feature-1"] }],
      features: [{
        featureId: "feature-1",
        milestoneId: "iteration-1",
        title: "Owned outcome",
        assignedAgentId: "agent-eli",
        assignedAgentName: "Eli",
        taskIds: ["task-1"],
      }],
      tasks: [{
        taskId: "task-1",
        taskKey: "PLAN-1",
        featureId: "feature-1",
        title: "Owned outcome",
        requirementKeys: ["FR-1"],
        acceptanceCriterionKeys: ["AC-1"],
        evidenceRequirements: ["Focused evidence"],
      }],
      assumptions: [],
      openQuestions: [],
      risks: ["Delivery risk"],
    },
  },
} as PlanReviewProjection;

it("UI-157/NFR-MNT-001: plan-review-panel scenario", async () => {
  await verifyDecisionContinuity();
  {
    await assertUICase("shows binding, ownership, mappings, and commits only explicit human actions", async () => {
        const accept = vi.fn(async () => true);
        const requestChanges = vi.fn(async () => true);
        await act(async () => root.render(
          <PlanReviewPanel review={review} onAccept={accept} onRequestChanges={requestChanges} />,
        ));
        expect(container.textContent).toContain("Plan Version 2");
        expect(container.textContent).toContain("requirements-version-1");
        expect(container.textContent).toContain("owner Eli");
        expect(container.textContent).toContain("FR-1");
        expect(container.textContent).toContain("AC-1");

        const acceptButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find(({ textContent }) => textContent === "Accept plan");
        await act(async () => acceptButton?.click());
        expect(accept).toHaveBeenCalledWith(review);

        const requestButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find(({ textContent }) => textContent === "Request changes");

        act(() => requestButton?.click());
        const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
          setter?.call(textarea, "Split the ownership boundary.");
          textarea?.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const sendButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find(({ textContent }) => textContent === "Send change request");
        await act(async () => sendButton?.click());
        expect(requestChanges).toHaveBeenCalledWith(review, "Split the ownership boundary.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
