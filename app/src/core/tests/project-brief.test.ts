/** UI-157/ADR-029: exercise the brief delivered through the actual cockpit boundary. */
import { expect, it } from "vitest";
import { parseCockpitProjection as validateCockpitProjection } from "@orchestra/schemas/wire";
import { cockpitProjectionFixture } from "../../tests/cockpit-projection-fixture.js";
import { assertUICase } from "../../tests/scenario-case.js";
import type { ComposedBrief } from "@orchestra/schemas/wire";

const brief: ComposedBrief = {
  projectId: "project-1",
  asOf: "2026-07-24T12:00:00.000Z",
  segments: [{
    text: "Payments split is blocked on schema review",
    claim: {
      id: "claim-1", kind: "blocker",
      value: "Payments split is blocked on schema review",
      evidenceRefs: ["evidence:item-1"],
    },
  }],
  dropped: [],
  stale: false,
};

/** Returns the project brief consumed by this focused UI case. */ function readBrief(value: unknown): ComposedBrief {
  return validateCockpitProjection({ ...cockpitProjectionFixture(), brief: value }).brief;
}

it("UI-157/NFR-MNT-001: project-brief scenario", async () => {
  await assertUICase("ADR-029: preserves the service's claims, evidence, as-of boundary and stale state", () => {
    expect(readBrief(brief)).toEqual(brief);
    expect(readBrief({ ...brief, stale: true })).toEqual({ ...brief, stale: true });
    const withheld = { ...brief, segments: [], dropped: [{ reason: "unresolvableEvidence", detail: "claim-1" }] };
    expect(readBrief(withheld)).toEqual(withheld);
  }, { before: [], after: [] });

  await assertUICase("ADR-029: refuses malformed claims and evidence at the client boundary", () => {
    for (const change of [{ evidenceRefs: [] }, { evidenceRefs: [42] }, { kind: "invented" }, { value: null }, { id: "" }]) {
      const segments = [{ ...brief.segments[0], claim: { ...brief.segments[0]!.claim, ...change } }];
      expect(() => readBrief({ ...brief, segments })).toThrow("COCKPIT_PROJECTION_INVALID");
    }
    for (const change of [{ stale: "yes" }, { segments: null }, { asOf: null }, { dropped: [{ reason: "invented", detail: "claim-1" }] }]) {
      expect(() => readBrief({ ...brief, ...change })).toThrow("COCKPIT_PROJECTION_INVALID");
    }
  }, { before: [], after: [] });

  await assertUICase("ADR-029: bounds incoming brief text and collection sizes", () => {
    expect(() => readBrief({ ...brief, segments: [{ text: "x".repeat(16_385) }] })).toThrow();
    expect(() => readBrief({ ...brief, segments: Array.from({ length: 1_001 }, () => brief.segments[0]) })).toThrow();
    expect(() => readBrief({ ...brief, dropped: Array.from({ length: 1_001 }, () => ({ reason: "noEvidence", detail: "claim-1" })) })).toThrow();
  }, { before: [], after: [] });
}, 120_000);
