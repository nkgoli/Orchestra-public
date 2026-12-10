/** Checks version-bound Requirement Set decisions and refusal of unacknowledged commands. */

import { it, expect, vi } from "vitest";
import type { RequirementReviewProjection } from "../../core/requirement-review.js";
import { RequirementReviewClient } from "../requirement-review.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { stubBrowserFetch } from "../../tests/browser-fetch.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:4317/",
  sessionAuthorization: "session-authorization-value",
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};

const review = {
  requirementSetId: "requirements:1",
  aggregateVersion: 3,
  version: { id: "version:2" },
  semanticDiffHash: "a".repeat(64),
  impactHash: "b".repeat(64),
  actionHash: "c".repeat(64),
} as RequirementReviewProjection;

it("UI-157/NFR-MNT-001: requirement-review scenario", async () => {
  {
    await assertUICase("sends exact authenticated accept and change-request commands", async () => {
        /** Records decision arguments and returns a successful command acknowledgement. */
        const fetchPort = vi.fn<typeof fetch>(async (
          _input: string | URL | Request,
          _init?: RequestInit,
        ) => new Response(
            JSON.stringify({ accepted: true }),
            { status: 202, headers: { "content-type": "application/json" } },
          ));
        const client = new RequirementReviewClient(bootstrap, fetchPort);

        await client.accept("project:one", review, "decision:accept");
        await client.requestChanges(
          "project:one",
          review,
          "Clarify offline behavior.",
          "decision:changes",
        );

        expect(String(fetchPort.mock.calls[0]?.[0])).toContain(
          "/projects/project%3Aone/requirement-sets/requirements%3A1/versions/version%3A2/accept",
        );
        expect(fetchPort.mock.calls[0]?.[1]).toMatchObject({
          method: "POST",
          headers: expect.objectContaining({
            "X-Orchestra-Session": "session-authorization-value",
          }),
          body: JSON.stringify({
            expectedVersion: 3,
            semanticDiffHash: review.semanticDiffHash,
            impactHash: review.impactHash,
            actionHash: review.actionHash,
            idempotencyKey: "decision:accept",
          }),
        });
        expect(String(fetchPort.mock.calls[1]?.[0])).toContain("/request-changes");
        expect(fetchPort.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({
          expectedVersion: 3,
          reason: "Clarify offline behavior.",
          idempotencyKey: "decision:changes",
        }));
      }, { before: [], after: [] });

    await assertUICase("fails closed when the service does not acknowledge the command", async () => {
        const client = new RequirementReviewClient(
          bootstrap,

          async () => new Response(JSON.stringify({ accepted: false }), { status: 202 }),
        );
        await expect(client.accept("project:one", review, "decision:accept"))
          .rejects.toThrow("COCKPIT_REQUIREMENT_REVIEW_INVALID_RESPONSE");
      }, { before: [], after: [] });

    await assertUICase("the default transport is the WebView's fetch, called as a plain function", async () => {
        const { urls } = stubBrowserFetch(() => Response.json({ accepted: true }, { status: 202 }));
        await new RequirementReviewClient(bootstrap).accept("project:one", review, "decision:accept");
        expect(urls).toHaveLength(1);
      }, { before: [], after: [() => vi.unstubAllGlobals()] });
  }
}, 120_000);
