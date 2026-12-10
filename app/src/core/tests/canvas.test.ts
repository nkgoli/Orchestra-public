/** Checks first-party canvas schemas, consistent snapshot boundaries, safe additive fields, and focus-aware auto-opening. */

import { it, expect } from "vitest";
import { canvasAutoOpenDecision } from "../canvas-auto-open.js";
import {
  CANVAS_VIEW_KINDS,
  validateCanvasProjection,
  validateCanvasProjections,
  type CanvasProjection,
  type CanvasViewKind,
  type CanvasViewModel,
} from "@orchestra/schemas/wire";
import { assertUICase } from "../../tests/scenario-case.js";

/** Builds each admitted canvas model with shared facts and the extra fields required by its view kind. */
function viewModel(kind: CanvasViewKind): CanvasViewModel {
  const groups = [
    {
      groupId: "group-1",
      order: 0,
      label: "Delivery",
      facts: [
        {
          factId: "fact-1",
          order: 0,
          label: "Implementation",
          stateLabel: "Verified",
          state: "passed" as const,
          detail: "Backed by the current service projection.",
          sourceCoordinates: ["work-item:1@3"],
          evidenceCoordinates: ["evidence:1@2"],
          actionId: "openWorkItem" as const,
        },
      ],
    },
  ];
  switch (kind) {
    case "vision":
      return { kind, desiredOutcome: "A working agent factory", groups };
    case "blueprint":
      return { kind, planVersionLabel: "Plan v3", groups };
    case "progress":
      return { kind, phaseLabel: "Phase 4", groups };
    case "factory":
      return {
        kind,
        activityBoundary: "event:42",
        connected: true,
        groups,
      };
    case "review":
      return { kind, reviewSubject: "PR 104", groups };
    case "research":
      return { kind, researchQuestion: "Which workflow is safest?", groups };
    case "briefing":
      return { kind, headline: "Phase 4 is on track", groups };
    case "celebration":
      return {
        kind,
        outcomeLabel: "Milestone complete",
        celebration: {
          celebrationKey: "milestone-1:7",
          subjectId: "milestone-1",
          resolutionGeneration: 7,
          checkVersions: [
            { checkId: "check-1", version: 2, outcome: "passed" },
          ],
          evidenceVersions: [{ evidenceId: "evidence-1", version: 3 }],
          currentEvidenceGateSatisfied: true,
        },
        groups,
      };
  }
}

/** Wraps a selected view model in consistent source, action, authorization, and proposal coordinates. */
function projection(kind: CanvasViewKind = "progress"): CanvasProjection {
  return {
    envelope: {
      schemaVersion: "canvas-envelope-v1",
      viewKind: kind,
      tenantId: "tenant-1",
      projectId: "project-1",
      authorizedViewerClass: "project-member",
      projectionName: "ProjectCanvas",
      projectionVersion: "1",
      projectionGeneration: 7,
      snapshotGeneration: "snapshot-7",
      authorizationGeneration: "auth-3",
      asOf: "2026-07-26T08:00:00.000Z",
      subjectIds: ["milestone-1", "work-item-1"],
      sourceCoordinates: ["work-item:1@3"],
      evidenceCoordinates: ["evidence:1@2"],
      viewModel: viewModel(kind),
      actions: [
        {
          actionId: "openWorkItem",
          targetId: "work-item-1",
          expectedVersion: 3,
          sourceCoordinate: "work-item:1@3",
        },
      ],
      invalidationSubjects: ["work-item-1"],
      presentationHints: ["accent"],
      payloadHash: `sha256:${"a".repeat(64)}`,
      auditCorrelationId: "correlation-1",
    },
    proposal: {
      proposalId: "proposal-1",
      purpose: kind === "celebration" ? "celebrate" : "report",
      viewKind: kind,
      subjectId: "work-item-1",
      sourceCoordinate: "work-item:1@3",
      preferredOccupancy: "expanded",
      projectionGeneration: 7,
      introduction: "Here is the current project picture.",
      current: true,
    },
  };
}

it("UI-157/NFR-MNT-001: canvas scenario", async () => {
  {
    await assertUICase("UI-150: accepts exactly the eight first-party view kinds", () => {
        expect(
          CANVAS_VIEW_KINDS.map(
            (kind) => validateCanvasProjection(projection(kind)).envelope.viewKind,
          ),
        ).toEqual(CANVAS_VIEW_KINDS);
      }, { before: [], after: [] });

    await assertUICase("UI-151/UI-152/UI-153: accepts exact project-feed boundaries and rejects mixed named-view snapshots", () => {
        const vision = {
          ...projection("vision"),
          envelope: {
            ...projection("vision").envelope,
            asOf: "2026-08-13T12:00:00.000Z",
            snapshotGeneration: "project-feed:event-42",
          },
        };
        const blueprint = {
          ...projection("blueprint"),
          envelope: {
            ...projection("blueprint").envelope,
            asOf: "2026-08-13T12:00:00.000Z",
            snapshotGeneration: "project-feed:event-42",
          },
        };
        expect(validateCanvasProjections([vision, blueprint]).map(({ envelope }) => envelope.viewKind)).toEqual([
          "vision",
          "blueprint",
        ]);

        const mixed = {
          ...blueprint,
          envelope: { ...blueprint.envelope, snapshotGeneration: "snapshot-8" },
        };

        expect(() => validateCanvasProjections([vision, mixed])).toThrow(
          "CANVAS_PROJECTION_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("UI-150/156: rejects remote component, style, action, and dangling-action input", () => {
        const mutations: ((value: Record<string, unknown>) => void)[] = [
          (value) => {
            const envelope = value["envelope"] as Record<string, unknown>;
            envelope["viewKind"] = "remoteHtml";
          },
          (value) => {
            const envelope = value["envelope"] as Record<string, unknown>;
            envelope["style"] = "background:url(javascript:evil)";
          },
          (value) => {
            const envelope = value["envelope"] as Record<string, unknown>;
            envelope["actions"] = [
              {
                actionId: "runNativeCommand",
                targetId: "machine",
                expectedVersion: 1,
                sourceCoordinate: "host:1",
              },
            ];
          },
          (value) => {
            const envelope = value["envelope"] as Record<string, unknown>;
            envelope["actions"] = [];
          },
        ];
        for (const mutation of mutations) {
          const hostile = structuredClone(projection()) as unknown as Record<
            string,
            unknown
          >;
          mutation(hostile);

          expect(() => validateCanvasProjection(hostile)).toThrow(
            "CANVAS_PROJECTION_INVALID",
          );
        }
      }, { before: [], after: [] });

    await assertUICase("NFR-COMP-001: accepts benign additive fields at every projection layer", () => {
        const additive = structuredClone(projection("celebration")) as unknown as Record<
          string,
          unknown
        >;
        additive["futureProjectionField"] = "ignored by this client";
        const envelope = additive["envelope"] as Record<string, unknown>;
        envelope["futureEnvelopeField"] = { revision: 2 };
        const model = envelope["viewModel"] as Record<string, unknown>;
        model["futureViewField"] = true;

        const group = (model["groups"] as Record<string, unknown>[])[0];
        group["futureGroupField"] = "future";

        const fact = (group["facts"] as Record<string, unknown>[])[0];
        fact["futureFactField"] = 42;

        const action = (envelope["actions"] as Record<string, unknown>[])[0];
        action["futureActionField"] = "future";
        const celebration = model["celebration"] as Record<string, unknown>;
        celebration["futureCelebrationField"] = "future";

        const check = (celebration["checkVersions"] as Record<string, unknown>[])[0];
        check["futureCheckField"] = "future";

        const evidence = (
          celebration["evidenceVersions"] as Record<string, unknown>[]
        )[0];
        evidence["futureEvidenceField"] = "future";
        const proposal = additive["proposal"] as Record<string, unknown>;
        proposal["futureProposalField"] = "future";

        expect(validateCanvasProjection(additive).envelope.viewKind).toBe(
          "celebration",
        );
      }, { before: [], after: [] });

    await assertUICase("NFR-COMP-001: still rejects missing required fields and unsafe additive keys", () => {
        const missing = structuredClone(projection()) as unknown as Record<
          string,
          unknown
        >;
        delete (missing["envelope"] as Record<string, unknown>)["payloadHash"];

        expect(() => validateCanvasProjection(missing)).toThrow(
          "CANVAS_PROJECTION_INVALID",
        );

        const unsafe = structuredClone(projection()) as unknown as Record<
          string,
          unknown
        >;

        const fact = (
          ((unsafe["envelope"] as Record<string, unknown>)["viewModel"] as Record<
            string,
            unknown
          >)["groups"] as Record<string, unknown>[]
        )[0]["facts"] as Record<string, unknown>[];
        fact[0]["onClick"] = "runNativeCommand";

        expect(() => validateCanvasProjection(unsafe)).toThrow(
          "CANVAS_PROJECTION_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("NFR-COMP-001: unsafe additive keys are refused in every spelling", () => {
        // HTML attribute names are case-insensitive, so a guard anchored on camelCase alone
        // lets the DOM spelling of the same handler through.
        for (const key of [
          "onclick",
          "onerror",
          "onload",
          "onmouseover",
          "onanimationend",
          "ONCLICK",
          "onClick",
          "SRC",
          "Href",
          "STYLE",
          "InnerHTML",
          "DangerouslySetInnerHTML",
        ]) {
          const unsafe = structuredClone(projection()) as unknown as Record<
            string,
            unknown
          >;

          const fact = (
            ((unsafe["envelope"] as Record<string, unknown>)["viewModel"] as Record<
              string,
              unknown
            >)["groups"] as Record<string, unknown>[]
          )[0]["facts"] as Record<string, unknown>[];
          fact[0][key] = "runNativeCommand";
          expect(
            () => validateCanvasProjection(unsafe),
            `${key} must be refused`,
          ).toThrow("CANVAS_PROJECTION_INVALID");
        }
      }, { before: [], after: [] });

    await assertUICase("UI-154: current canvas proposals respect focus, pinning, dialogs and prior presentation", () => {
      const proposed = projection();
      const input = { projection: proposed, pinned: false, modalOpen: false };
      const decision = canvasAutoOpenDecision(input);
      expect(decision).toEqual({ key: "progress:work-item-1:7", occupancy: proposed.proposal!.preferredOccupancy });
      expect(canvasAutoOpenDecision({ ...input, pinned: true })).toBeUndefined();
      expect(canvasAutoOpenDecision({ ...input, modalOpen: true })).toBeUndefined();
      expect(canvasAutoOpenDecision({ ...input, lastKey: decision!.key })).toBeUndefined();
      const editor = document.createElement("input");
      document.body.appendChild(editor);
      try {
        editor.focus();
        expect(canvasAutoOpenDecision(input)).toBeUndefined();
      } finally { editor.remove(); }
      for (const override of [{ current: false }, { projectionGeneration: 99 }, { subjectId: "other" }, { sourceCoordinate: "other" }, { viewKind: "research" as const }]) {
        expect(canvasAutoOpenDecision({ ...input, projection: { ...proposed, proposal: { ...proposed.proposal!, ...override } } })).toBeUndefined();
      }
    }, { before: [], after: [] });
  }
}, 120_000);
