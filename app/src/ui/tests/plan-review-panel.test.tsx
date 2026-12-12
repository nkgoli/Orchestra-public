/** Checks displayed Plan bindings and ownership, then forwards explicit accept/change actions with the reviewed projection. */

import { verifyDecisionContinuity } from "./decision-continuity.cases.js";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { PlanReviewProjection } from "../../core/plan-review.js";
import { ProjectIntelligence } from "../ProjectIntelligence.js";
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
  await assertUICase("shows current observations and scheduling reasons, refusing another project on refresh", async () => {
    const connection = { instanceId: "local", serviceBaseUrl: "http://127.0.0.1:4000", serviceVersion: "1",
      contractVersion: "1", sessionAuthorization: "test-only" };
    const view = { projectId: "sample", observedAt: "2026-11-04T12:00:00Z", omittedFacts: 0,
      facts: [{ topic: "architecture", standing: "recorded", source: "Overview · v3", detail: "Parser" }],
      plan: { active: false, limit: 2, running: 0, queued: 0, omitted: 0, incomplete: false,
        items: [{ id: "task:1", key: "T-1", title: "Export", group: "after", reason: "Requires T-2" }] } };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(view))
      .mockResolvedValueOnce(Response.json({ ...view, projectId: "other" }));
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      const open = vi.fn();
      await act(async () => root.render(<ProjectIntelligence connection={connection} projectId="sample" onTask={open} />));
      expect(fetch.mock.calls[0]![0].pathname).toBe("/projects/sample/intelligence");
      expect(container.textContent).toContain("Overview · v3");
      expect(container.textContent).toContain("Parser");
      const click = (name: string) => [...container.querySelectorAll("button")].find(button => button.textContent === name)!.click();
      await act(async () => click("Execution plan"));
      expect(container.textContent).toContain("Requires T-2");
      expect(container.textContent).toContain("Project paused");
      await act(async () => container.querySelector<HTMLButtonElement>(".project-intelligence__task")!.click());
      expect(open).toHaveBeenCalledWith({ id: "task:1", key: "T-1", title: "Export" });
      expect(fetch).toHaveBeenCalledTimes(1);
      await act(async () => click("Refresh"));
      expect(container.textContent).toContain("Showing the last saved view");
      expect(container.textContent).toContain("Requires T-2");
    } finally { vi.unstubAllGlobals(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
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
