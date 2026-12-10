/** Checks typed route round-trips, project ownership, and rejection of hostile or credential-bearing links. */

import { it, expect } from "vitest";
import {
  SAFE_FALLBACK_ROUTE,
  formatRoute,
  parseRoute,
  routeProjectId,
  type Route,
} from "@orchestra/schemas/wire/routes";
import { assertUICase } from "../../tests/scenario-case.js";

const samples: readonly Route[] = [
  { kind: "dashboard" },
  { kind: "project", projectId: "proj-1" },
  { kind: "section", projectId: "proj-1", section: "settings" },
  { kind: "channel", projectId: "proj-1", channelId: "chan-1" },
  { kind: "workItem", projectId: "proj-1", workItemId: "item-1" },
  { kind: "attempt", projectId: "proj-1", workItemId: "item-1", attemptId: "att-2" },
  {
    kind: "evidence",
    projectId: "proj-1",
    workItemId: "item-1",
    attemptId: "att-2",
    evidenceRef: "sha256:abc",
  },
];

it("UI-157/NFR-MNT-001: routes scenario", async () => {
  {
    await assertUICase("round-trips every route kind", () => {
        for (const route of samples) {
          const parsed = parseRoute(formatRoute(route));
          expect(parsed.ok, formatRoute(route)).toBe(true);
          if (parsed.ok) expect(parsed.route).toEqual(route);
        }
      }, { before: [], after: [] });

    await assertUICase("reaches a terminal evidence coordinate, which ADR-029 drill-down requires", () => {
        const parsed = parseRoute(
          "/project/proj-1/item/item-1/attempt/att-2/evidence/sha256:abc",
        );
        expect(parsed).toEqual({
          ok: true,
          route: {
            kind: "evidence",
            projectId: "proj-1",
            workItemId: "item-1",
            attemptId: "att-2",
            evidenceRef: "sha256:abc",
          },
        });
      }, { before: [], after: [] });

    await assertUICase("is total on hostile input rather than throwing", () => {
        const hostile = [
          "",
          "//",
          "/project//item",
          "/project/../../etc/passwd",
          "/project/%2e%2e/secrets",
          "/project/proj-1/item/item-1/attempt",
          "/project/proj-1/unknown/x",
          "/nope",
          "/project/proj 1",
          "/project/proj-1/section/notASection",
          "https://evil.example.com/project/proj-1",
          "/project/proj-1?token=secret",
          "/project/proj-1#fragment",
          "/project/" + "x".repeat(5000),
          "/project/proj-1/item/item-1/attempt/att-2/evidence/ref/extra",
        ];
        for (const input of hostile) {
          const result = parseRoute(input);
          expect(result.ok, `${input} must not parse`).toBe(false);
        }
      }, { before: [], after: [] });

    await assertUICase("refuses traversal and separators that only appear after decoding", () => {
        // %2f is '/', %5c is '\'; neither may survive into a segment.
        expect(parseRoute("/project/a%2fb").ok).toBe(false);
        expect(parseRoute("/project/a%5cb").ok).toBe(false);
        // A lone '%' is not valid percent-encoding.
        expect(parseRoute("/project/%").ok).toBe(false);
      }, { before: [], after: [] });

    await assertUICase("never carries credentials in a route", () => {
        // Query strings are rejected outright, so a token cannot ride in a deep link
        // (ADR-022 §8).
        expect(parseRoute("/project/p?authorization=abc").ok).toBe(false);
      }, { before: [], after: [] });

    await assertUICase("treats the dashboard as the only cross-project surface", () => {
        expect(routeProjectId({ kind: "dashboard" })).toBeUndefined();
        expect(routeProjectId({ kind: "project", projectId: "p" })).toBe("p");
        expect(SAFE_FALLBACK_ROUTE).toEqual({ kind: "dashboard" });
      }, { before: [], after: [] });

    await assertUICase("treats the root path and the explicit dashboard path alike", () => {
        for (const input of ["/", "/dashboard", "dashboard", "/dashboard/"]) {
          expect(parseRoute(input), input).toEqual({
            ok: true,
            route: { kind: "dashboard" },
          });
        }
      }, { before: [], after: [] });
  }
}, 120_000);
