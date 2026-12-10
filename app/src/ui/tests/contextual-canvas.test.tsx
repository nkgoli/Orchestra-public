/** Checks canvas presentation controls and drill-down callbacks preserve the projected source and action coordinates. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { CanvasProjection } from "../../core/canvas.js";
import { ContextualCanvas } from "../ContextualCanvas.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

/** Creates a React root for the canvas interaction case. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the canvas and removes its container. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

const projection: CanvasProjection = {
  envelope: {
    schemaVersion: "canvas-envelope-v1",
    viewKind: "vision",
    tenantId: "tenant-1",
    projectId: "project-1",
    authorizedViewerClass: "project-member",
    projectionName: "ProjectVisionCanvas",
    projectionVersion: "project-canvas-v1",
    projectionGeneration: 4,
    snapshotGeneration: "project-feed:event-42",
    authorizationGeneration: "local-auth-1",
    asOf: "project-feed:event-42",
    subjectIds: ["requirements-1"],
    sourceCoordinates: ["requirement-set:requirements-1/version:v2@4"],
    evidenceCoordinates: ["evidence:decision-1"],
    viewModel: {
      kind: "vision",
      desiredOutcome: "A reviewable project",
      groups: [{
        groupId: "outcome",
        order: 0,
        label: "Outcome",
        facts: [{
          factId: "desired-outcome",
          order: 0,
          label: "Desired outcome",
          stateLabel: "accepted",
          state: "observed",
          detail: "A reviewable project",
          sourceCoordinates: ["requirement-set:requirements-1/version:v2@4"],
          evidenceCoordinates: ["evidence:decision-1"],
          actionId: "openRequirement",
        }],
      }],
    },
    actions: [{
      actionId: "openRequirement",
      targetId: "requirements-1",
      expectedVersion: 4,
      sourceCoordinate: "requirement-set:requirements-1/version:v2@4",
    }],
    invalidationSubjects: ["requirement-set:requirements-1"],
    presentationHints: ["quiet"],
    payloadHash: `sha256:${"a".repeat(64)}`,
    auditCorrelationId: "canvas:vision:project-1:event-42",
  },
  proposal: {
    proposalId: "vision:v2:4",
    purpose: "explain",
    viewKind: "vision",
    subjectId: "requirements-1",
    sourceCoordinate: "requirement-set:requirements-1/version:v2@4",
    preferredOccupancy: "compact",
    projectionGeneration: 4,
    introduction: "The current Requirement Set is available.",
    current: true,
  },
};

it("UI-157/NFR-MNT-001: contextual-canvas scenario", async () => {
  {
    await assertUICase("renders exact boundaries and exposes keyboard-focusable presentation and drill-down controls", () => {
        const pin = vi.fn();
        const occupancy = vi.fn();
        const action = vi.fn();
        const coordinate = vi.fn();

        act(() => root.render(
          <ContextualCanvas
            projection={projection}
            occupancy="compact"
            pinned={false}
            onPinnedChange={pin}
            onOccupancyChange={occupancy}
            onAction={action}
            onOpenCoordinate={coordinate}
          />,
        ));

        expect(container.querySelector("section")?.getAttribute("aria-label")).toBe("Project vision");
        expect(container.textContent).toContain("project-feed:event-42");
        expect(container.textContent).toContain("A reviewable project");

        const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
        const pinButton = buttons.find(({ textContent }) => textContent === "Pin")!;
        pinButton.focus();
        expect(document.activeElement).toBe(pinButton);

        act(() => pinButton.click());
        expect(pin).toHaveBeenCalledWith(true);

        act(() => buttons.find(({ textContent }) => textContent === "Expanded")!.click());
        expect(occupancy).toHaveBeenCalledWith("expanded");

        act(() => buttons.find(({ textContent }) => textContent === "Hide")!.click());
        expect(occupancy).toHaveBeenCalledWith("hidden");

        act(() => buttons.find(({ textContent }) => textContent === "Open record")!.click());
        expect(action).toHaveBeenCalledWith(projection.envelope.actions[0]);

        act(() => buttons.find(({ textContent }) => textContent === projection.envelope.sourceCoordinates[0])!.click());
        expect(coordinate).toHaveBeenCalledWith(projection.envelope.sourceCoordinates[0]);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
