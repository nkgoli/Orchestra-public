/** Checks consultation banners show active or recent completed review facts and open their Vision details. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { CanvasFact, CanvasProjection } from "../../core/canvas.js";
import {
  ConsultationProgressBanner,
  visibleConsultationFacts,
} from "../ConsultationProgressBanner.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: ReturnType<typeof createRoot>;

/** Creates a fresh React mount for the consultation banner. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the banner and removes its container. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
};

/** Builds a consultation fact with a stable source coordinate and case-selected display state. */
function consultationFact(input: Pick<CanvasFact, "factId" | "label" | "stateLabel" | "state"> & Pick<Partial<CanvasFact>, "detail">): CanvasFact {
  return {
    order: 0,
    sourceCoordinates: [`consultation:${input.factId}@1`],
    evidenceCoordinates: [],
    ...input,
  };
}

/** Places the supplied facts in a Vision consultation group with fixed projection coordinates. */
function visionCanvas(facts: readonly CanvasFact[]): CanvasProjection {
  return {
    envelope: {
      schemaVersion: "canvas-envelope-v1",
      viewKind: "vision",
      tenantId: "tenant-1",
      projectId: "project-1",
      authorizedViewerClass: "project-member",
      projectionName: "ProjectVisionCanvas",
      projectionVersion: "project-canvas-v1",
      projectionGeneration: 2,
      snapshotGeneration: "project-feed:2",
      authorizationGeneration: "local-auth-1",
      asOf: "2026-08-21T23:42:27.240Z",
      subjectIds: ["requirement-set-1"],
      sourceCoordinates: [],
      evidenceCoordinates: [],
      viewModel: {
        kind: "vision",
        desiredOutcome: "Choose personalization options",
        groups: [{
          groupId: "consultations",
          order: 2,
          label: "Consultations",
          facts,
        }],
      },
      actions: [],
      invalidationSubjects: ["requirement-set:requirement-set-1"],
      presentationHints: ["quiet"],
      payloadHash: `sha256:${"a".repeat(64)}`,
      auditCorrelationId: "canvas:vision:project-1:2",
    },
  };
}

it("UI-157/NFR-MNT-001: consultation-progress-banner scenario", async () => {
  {
    await assertUICase("keeps an active review visible and opens its authoritative Vision details", () => {
        const openVision = vi.fn();

        act(() => root.render(
          <ConsultationProgressBanner
            canvases={[visionCanvas([
              consultationFact({
                factId: "consultation:review-1",
                label: "Review personalization options",
                stateLabel: "Review in progress",
                state: "provisional",
                detail: "1 of 2 specialists finished · 1 response · 0 failures",
              }),
            ])]}
            onOpenVision={openVision}
          />,
        ));

        expect(container.querySelector('[aria-label="Team review status"]')).not.toBeNull();
        expect(container.textContent).toContain("Team review in progress");
        expect(container.textContent).toContain("Review personalization options");
        expect(container.textContent).toContain("1 of 2 specialists finished");

        act(() => container.querySelector<HTMLButtonElement>("button")?.click());
        expect(openVision).toHaveBeenCalledOnce();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("surfaces a failed review as needing attention and excludes completed history", () => {
        const active = consultationFact({
          factId: "consultation:review-active",
          label: "Accessibility review",
          stateLabel: "Manager decision needed",
          state: "unknown",
          detail: "2 of 2 specialists finished · 1 response · 1 failure",
        });
        const completed = consultationFact({
          factId: "consultation:review-complete",
          label: "Completed review",
          stateLabel: "Review complete",
          state: "observed",
          detail: "2 of 2 specialists finished · 2 responses · 0 failures",
        });
        const canvases = [visionCanvas([active, completed])];

        expect(visibleConsultationFacts(canvases)).toEqual([active]);

        act(() => root.render(
          <ConsultationProgressBanner canvases={canvases} onOpenVision={vi.fn()} />,
        ));
        expect(container.textContent).toContain("Team review needs attention");
        expect(container.textContent).not.toContain("Completed review");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("bridges the final response to the next Manager decision with one completed review", () => {
        const older = consultationFact({
          factId: "consultation:older",
          label: "Earlier review",
          stateLabel: "Review complete",
          state: "observed",
        });
        const latest = consultationFact({
          factId: "consultation:latest",
          label: "Personalization review",
          stateLabel: "Review complete",
          state: "observed",
          detail: "2 of 2 specialists finished · 2 responses · 0 failures",
        });
        const canvases = [visionCanvas([older, latest])];

        expect(visibleConsultationFacts(canvases)).toEqual([latest]);

        act(() => root.render(
          <ConsultationProgressBanner canvases={canvases} onOpenVision={vi.fn()} />,
        ));
        expect(container.textContent).toContain("Team review complete");
        expect(container.textContent).toContain("Personalization review");
        expect(container.textContent).not.toContain("Earlier review");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders nothing when the service reports no consultation", () => {

        act(() => root.render(
          <ConsultationProgressBanner
            canvases={[visionCanvas([consultationFact({
              factId: "consultations-none",
              label: "Consultations",
              stateLabel: "None recorded",
              state: "observed",
            })])]}
            onOpenVision={vi.fn()}
          />,
        ));
        expect(container.innerHTML).toBe("");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
