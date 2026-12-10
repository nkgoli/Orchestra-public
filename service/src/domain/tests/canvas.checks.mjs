/** Checks deterministic source-backed canvas envelopes and their closed action surface. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  CanvasInvariantError,
  buildCanvasEnvelope,
  canvasAction,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies evidence-gated celebration, waiver semantics, and rejection of unsupported presentation or action values. */
export async function verifyContract() {

  /** Hashes the canonical canvas payload using a deterministic digest implementation. */
  const hash = (value) =>
    `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;

  /** Builds a source-backed progress projection with explicit action versions and cloned overrides. */
  function draft(overrides = {}) {
    return {
      tenantId: "tenant-1",
      projectId: "project-1",
      authorizedViewerClass: "projectMember",
      projectionName: "ProjectProgressCanvas",
      projectionVersion: "progress-v1",
      projectionGeneration: 4,
      snapshotGeneration: "snapshot-9",
      authorizationGeneration: "auth-3",
      asOf: "2026-07-26T02:00:00.000Z",
      subjectIds: ["phase-4"],
      sourceCoordinates: ["phase:4", "work-item:P4-29"],
      evidenceCoordinates: ["evidence:service-tests"],
      viewModel: {
        kind: "progress",
        phaseLabel: "Phase 4",
        groups: [
          {
            groupId: "active",
            order: 0,
            label: "Active work",
            facts: [
              {
                factId: "P4-29",
                order: 0,
                label: "Contextual canvas",
                stateLabel: "In progress",
                state: "observed",
                detail: "Rendering the server projection.",
                sourceCoordinates: ["work-item:P4-29"],
                evidenceCoordinates: ["evidence:service-tests"],
                actionId: "openWorkItem",
              },
            ],
          },
        ],
      },
      actions: [
        {
          actionId: "openWorkItem",
          targetId: "P4-29",
          expectedVersion: 4,
          sourceCoordinate: "work-item:P4-29",
        },
      ],
      invalidationSubjects: ["phase:4", "work-item:P4-29"],
      presentationHints: ["accent"],
      auditCorrelationId: "correlation-1",
      ...structuredClone(overrides),
    };
  }

  await assertContractCase("UI-150/152: known typed projection builds deterministically with source-backed facts", () => {
    const first = buildCanvasEnvelope(draft(), hash);
    const reordered = buildCanvasEnvelope(
      draft({
        sourceCoordinates: ["work-item:P4-29", "phase:4"],
        invalidationSubjects: ["work-item:P4-29", "phase:4"],
      }),
      hash,
    );

    assert.equal(first.viewKind, "progress");
    assert.equal(first.payloadHash, reordered.payloadHash);
    assert.equal(first.viewModel.groups[0].facts[0].state, "observed");
  });

  await assertContractCase("UI-152/153: a fact without a source or an absent action fails closed", () => {
    const missingSource = structuredClone(draft());
    missingSource.viewModel.groups[0].facts[0].sourceCoordinates = [];
    assert.throws(
      () => buildCanvasEnvelope(missingSource, hash),
      CanvasInvariantError,
    );

    const absentAction = structuredClone(draft());
    absentAction.actions = [];
    assert.throws(
      () => buildCanvasEnvelope(absentAction, hash),
      /absent action/,
    );
  });

  await assertContractCase("UI-150/156: arbitrary component, CSS, and action values select no envelope", () => {
    for (const mutation of [
      (value) => {
        value.viewModel.kind = "remoteHtml";
      },
      (value) => {
        value.actions[0].actionId = "runNativeCommand";
      },
      (value) => {
        value.presentationHints = ["url(javascript:evil)"];
      },
    ]) {
      const hostile = structuredClone(draft());
      mutation(hostile);
      assert.throws(() => buildCanvasEnvelope(hostile, hash));
    }
  });

  await assertContractCase("UI-151/152: celebration requires current checks and evidence and preserves waiver semantics", () => {
    const celebration = draft({
      projectionName: "OutcomeCelebration",
      projectionVersion: "celebration-v1",
      subjectIds: ["milestone-1"],
      viewModel: {
        kind: "celebration",
        outcomeLabel: "Phase 4 foundation complete",
        celebration: {
          celebrationKey: "milestone-1:7",
          subjectId: "milestone-1",
          resolutionGeneration: 7,
          checkVersions: [
            { checkId: "check-1", version: 2, outcome: "waived" },
          ],
          evidenceVersions: [{ evidenceId: "evidence-1", version: 3 }],
          currentEvidenceGateSatisfied: true,
        },
        groups: [
          {
            groupId: "outcome",
            order: 0,
            label: "Outcome",
            facts: [
              {
                factId: "milestone-1",
                order: 0,
                label: "Phase 4 foundation",
                stateLabel: "Complete with waiver",
                state: "waived",
                sourceCoordinates: ["milestone:1"],
                evidenceCoordinates: ["evidence-1"],
              },
            ],
          },
        ],
      },
      actions: [],
    });
    assert.equal(
      buildCanvasEnvelope(celebration, hash).viewModel.celebration
        .checkVersions[0].outcome,
      "waived",
    );

    const unsupported = structuredClone(celebration);
    unsupported.viewModel.celebration.evidenceVersions = [];
    assert.throws(
      () => buildCanvasEnvelope(unsupported, hash),
      /current evidence gate/,
    );
  });

  await assertContractCase("UI-153: only an action in the current envelope can be invoked", () => {
    const envelope = buildCanvasEnvelope(draft(), hash);
    assert.equal(
      canvasAction(envelope, "openWorkItem").expectedVersion,
      4,
    );
    assert.throws(
      () => canvasAction(envelope, "pauseRun"),
      /not in the envelope/,
    );
  });
}
