/** Checks that Plan Version and shared-plan decisions carry the displayed version, exact coordinates and stable command identity, and that diagrams are read and removed exactly. */

import { it, expect, vi } from "vitest";
import type { PlanReviewProjection } from "../../core/plan-review.js";
import { PlanReviewClient } from "../plan-review.js";
import { ProjectPlanClient } from "../project-plan.js";
import { ServiceRequestError } from "../service-request-error.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { stubBrowserFetch } from "../../tests/browser-fetch.js";
import { ProjectDiagramClient } from "../project-diagrams.js";
import { signInFlowView } from "../../../../testkit/ui/fake-project-diagrams.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:4317/",
  sessionAuthorization: "session-authorization-value",
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};

const diagramJson = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const diagramSignal = () => new AbortController().signal;

const review = {
  planId: "plan:1",
  aggregateVersion: 3,
  version: { id: "version:2" },
  contentHash: "a".repeat(64),
  actionHash: "b".repeat(64),
} as PlanReviewProjection;

it("UI-157/NFR-MNT-001: plan-review scenario", async () => {
  {
    await assertUICase("sends exact authenticated accept and change-request commands", async () => {
        /** Records Plan decision requests and acknowledges them without executing a service command. */
        const fetchPort = vi.fn<typeof fetch>(async () => new Response(
          JSON.stringify({ accepted: true }),
          { status: 202, headers: { "content-type": "application/json" } },
        ));
        const client = new PlanReviewClient(bootstrap, fetchPort);

        await client.decide("accept", "project:one", review, "", "decision:accept");
        await client.decide("requestChanges", "project:one", review, "Split delivery.", "decision:changes");

        expect(String(fetchPort.mock.calls[0]?.[0])).toContain(
          "/projects/project%3Aone/plans/plan%3A1/versions/version%3A2/accept",
        );
        expect(fetchPort.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({
          expectedVersion: 3,
          contentHash: review.contentHash,
          actionHash: review.actionHash,
          idempotencyKey: "decision:accept",
        }));
        expect(String(fetchPort.mock.calls[1]?.[0])).toContain("/request-changes");
      }, { before: [], after: [] });
  }
  // ADR-311/312: the shared plan's phase and proposal decisions.
  {
    await assertUICase("sends exact authenticated phase and proposal decisions and the human's edits", async () => {
    const fetchPort = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ accepted: true, version: 8 }),
      { status: 202, headers: { "content-type": "application/json" } }));
    const client = new ProjectPlanClient(bootstrap, fetchPort);
    expect(await client.decide("project:one", { kind: "stage", expectedVersion: 7, stageId: "phase-0", approvalId: "approval:plan:abc",
      decision: "approve" }, "decision:approve")).toBe(8);
    await client.decide("project:one", { kind: "stage", expectedVersion: 7, stageId: "phase-0", approvalId: "approval:plan:abc",
      decision: "anotherRound", feedback: "Make the slime cuter." }, "decision:round");
    await client.decide("project:one", { kind: "proposal", expectedVersion: 9, proposalId: "proposal-1", decision: "decline", reason: "Not yet" },
      "decision:proposal");
    expect(String(fetchPort.mock.calls[0]?.[0])).toBe("http://127.0.0.1:4317/projects/project%3Aone/plan/stages/phase-0/decision");
    expect(fetchPort.mock.calls[0]?.[1]).toMatchObject({ method: "POST", credentials: "omit", redirect: "error",
      headers: expect.objectContaining({ "X-Orchestra-Session": "session-authorization-value" }) });
    expect(fetchPort.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ expectedVersion: 7, approvalId: "approval:plan:abc", decision: "approve",
      idempotencyKey: "decision:approve" }));
    expect(fetchPort.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ expectedVersion: 7, approvalId: "approval:plan:abc", decision: "anotherRound",
      idempotencyKey: "decision:round", feedback: "Make the slime cuter." }));
    expect(String(fetchPort.mock.calls[2]?.[0])).toBe("http://127.0.0.1:4317/projects/project%3Aone/plan/proposals/proposal-1/decision");
    expect(fetchPort.mock.calls[2]?.[1]?.body).toBe(JSON.stringify({ expectedVersion: 9, decision: "decline", idempotencyKey: "decision:proposal",
      reason: "Not yet" }));
    // ADR-311 step 3: the human's own edits are one typed batch.
    const ops = [{ op: "completeTask", taskId: "art-style", choice: "Retro 8-bit" }, { op: "moveTask", taskId: "pick", stageId: "mechanics", before: "prototypes" }] as const;
    expect(await client.decide("project:one", { kind: "edit", expectedVersion: 10, ops }, "edit:1")).toBe(8);
    expect(String(fetchPort.mock.calls[3]?.[0])).toBe("http://127.0.0.1:4317/projects/project%3Aone/plan/edits");
    expect(fetchPort.mock.calls[3]?.[1]?.body).toBe(JSON.stringify({ expectedVersion: 10, ops, idempotencyKey: "edit:1" }));
    // ADR-312: the Outline is sent as the text the human typed.
    await client.decide("project:one", { kind: "outline", expectedVersion: 11, text: "Goal: X\nPhase 0: Planning\n" }, "outline:1");
    expect(String(fetchPort.mock.calls[4]?.[0])).toBe("http://127.0.0.1:4317/projects/project%3Aone/plan/outline");
    expect(fetchPort.mock.calls[4]?.[1]?.body).toBe(JSON.stringify({ expectedVersion: 11, text: "Goal: X\nPhase 0: Planning\n", idempotencyKey: "outline:1" }));
  }, { before: [], after: [] });

    await assertUICase("reports refused and malformed replies without advancing the plan", async () => {
    const reply = (status: number, body: string) => new ProjectPlanClient(bootstrap, vi.fn<typeof fetch>(async () => new Response(body,
      { status, headers: { "content-type": "application/problem+json", "x-request-id": "req-7", "x-correlation-id": "correlation-7" } })));
    const accept = { kind: "proposal", expectedVersion: 9, proposalId: "proposal-1", decision: "accept" } as const;
    // The plan's own typed refusal names the failure, with the request coordinates that join the service's records.
    const refused = await reply(409, JSON.stringify({ code: "PLAN_VERSION_CONFLICT", title: "The plan changed" })).decide("project:one", accept, "key")
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ServiceRequestError);
    expect(refused).toMatchObject({ message: "PLAN_VERSION_CONFLICT", status: 409, requestId: "req-7", correlationId: "correlation-7" });
    // Any other code, or a body that is not a small JSON envelope, keeps the generic refusal.
    for (const [status, body] of [[500, JSON.stringify({ code: "INTERNAL_ERROR" })], [409, JSON.stringify({ code: "PLAN_not a code" })],
      [404, "not json"], [409, JSON.stringify({ code: `PLAN_${"X".repeat(60)}` })], [409, JSON.stringify({ code: "PLAN_VERSION_CONFLICT", pad: "x".repeat(5000) })]] as const) {
      await expect(reply(status, body).decide("project:one", accept, "key")).rejects.toThrow("COCKPIT_PROJECT_PLAN_REFUSED");
    }
    const malformed = new ProjectPlanClient(bootstrap, vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ accepted: true }),
      { status: 202, headers: { "content-type": "application/json" } })));
    await expect(malformed.decide("project:one", { kind: "proposal", expectedVersion: 9, proposalId: "proposal-1", decision: "accept" }, "key"))
      .rejects.toThrow("COCKPIT_PROJECT_PLAN_INVALID_RESPONSE");
  }, { before: [], after: [] });

    await assertUICase("the default transport is the WebView's fetch, called as a plain function", async () => {
    // The app builds both clients without a transport; an unbound fetch fails before any request.
    const { urls } = stubBrowserFetch(() => Response.json({ accepted: true, version: 1 }, { status: 202 }));
    expect(await new ProjectPlanClient(bootstrap).decide("project:one", { kind: "edit", expectedVersion: 0,
      ops: [{ op: "applyPlaybook", playbookId: "game" }] }, "start:1")).toBe(1);
    await new PlanReviewClient(bootstrap).decide("accept", "project:one", review, "", "decision:accept");
    expect(urls.map(url => new URL(url).pathname)).toEqual(["/projects/project%3Aone/plan/edits",
      expect.stringContaining("/projects/project%3Aone/plans/")]);
  }, { before: [], after: [() => vi.unstubAllGlobals()] });
  }
  // ADR-315/UI-172: Plan mode's diagrams.
  await assertUICase("reads one diagram with the session, uncached, and draws only the view the wire contract admits", async () => {
    const view = signInFlowView();
    const fetchPort = vi.fn<typeof fetch>(async () => diagramJson({ diagram: view }));
    const client = new ProjectDiagramClient(bootstrap, fetchPort);
    expect(await client.read("project:one", "sign-in", diagramSignal())).toEqual(view);
    expect(String(fetchPort.mock.calls[0]?.[0])).toBe("http://127.0.0.1:4317/projects/project%3Aone/diagrams/sign-in");
    const init = fetchPort.mock.calls[0]?.[1];
    expect([init?.method, init?.cache, init?.credentials, init?.redirect]).toEqual(["GET", "no-store", "omit", "error"]);
    expect((init?.headers as Record<string, string>)["X-Orchestra-Session"]).toBe("session-authorization-value");
    // Another diagram's view, an unknown field or shape, or no view at all is refused before anything is drawn.
    for (const body of [{ diagram: { ...view, name: "other" } }, { diagram: { ...view, layout: "left" } },
      { diagram: { ...view, nodes: [{ id: "a", label: "A", shape: "hexagon" }] } }, {}, null]) {
      fetchPort.mockResolvedValueOnce(diagramJson(body));
      await expect(client.read("project:one", "sign-in", diagramSignal())).rejects.toThrow("PROJECT_DIAGRAM_INVALID");
    }
    await expect(client.read("project:one", "Sign In", diagramSignal())).rejects.toThrow("PROJECT_DIAGRAM_TARGET_INVALID");
    await expect(client.read("", "sign-in", diagramSignal())).rejects.toThrow("PROJECT_DIAGRAM_TARGET_INVALID");
    // An earlier revision is asked for by number, and only that revision's view is drawn.
    const earlier = signInFlowView({ revision: 2, history: [{ revision: 3, title: "Sign-in flow", savedAt: view.savedAt, savedBy: "agent" },
      { revision: 2, title: "Sign-in flow", savedAt: view.savedAt, savedBy: "agent" }] });
    fetchPort.mockResolvedValueOnce(diagramJson({ diagram: earlier }));
    expect(await client.read("project:one", "sign-in", diagramSignal(), 2)).toEqual(earlier);
    expect(String(fetchPort.mock.calls.at(-1)?.[0])).toBe("http://127.0.0.1:4317/projects/project%3Aone/diagrams/sign-in?revision=2");
    fetchPort.mockResolvedValueOnce(diagramJson({ diagram: earlier }));
    await expect(client.read("project:one", "sign-in", diagramSignal(), 1)).rejects.toThrow("PROJECT_DIAGRAM_INVALID");
    const calls = fetchPort.mock.calls.length;
    for (const revision of [0, 1.5, -1]) {
      await expect(client.read("project:one", "sign-in", diagramSignal(), revision)).rejects.toThrow("PROJECT_DIAGRAM_TARGET_INVALID");
    }
    expect(fetchPort.mock.calls).toHaveLength(calls);
  }, { before: [], after: [] });

  await assertUICase("removes at the revision shown and keeps only a diagram's own refusal code", async () => {
    const fetchPort = vi.fn<typeof fetch>(async () => diagramJson({ accepted: true, revision: 4 }, 202));
    const client = new ProjectDiagramClient(bootstrap, fetchPort);
    expect(await client.remove("project:one", "sign-in", 3, "remove:1")).toBe(4);
    expect(String(fetchPort.mock.calls[0]?.[0])).toBe("http://127.0.0.1:4317/projects/project%3Aone/diagrams/sign-in/remove");
    expect(fetchPort.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchPort.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ expectedRevision: 3, idempotencyKey: "remove:1" }));
    fetchPort.mockResolvedValueOnce(diagramJson({ accepted: false }, 202));
    await expect(client.remove("project:one", "sign-in", 3, "remove:1")).rejects.toThrow("PROJECT_DIAGRAM_INVALID_RESPONSE");
    for (const [status, body, code] of [
      [409, { code: "DIAGRAM_REVISION_CONFLICT", title: "secret detail" }, "DIAGRAM_REVISION_CONFLICT"],
      [404, { code: "RESOURCE_NOT_FOUND" }, "DIAGRAM_NOT_FOUND"],
      [400, { code: "SOMETHING_ELSE" }, "PROJECT_DIAGRAM_REFUSED"],
      [400, "not json", "PROJECT_DIAGRAM_REFUSED"],
    ] as const) {
      fetchPort.mockResolvedValueOnce(typeof body === "string" ? new Response(body, { status }) : diagramJson(body, status));
      const failure = await client.remove("project:one", "sign-in", 3, "remove:1").catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ServiceRequestError);
      expect([(failure as ServiceRequestError).message, (failure as ServiceRequestError).status]).toEqual([code, status]);
    }
  }, { before: [], after: [] });

  await assertUICase("uses the WebView's fetch without calling it as a method", async () => {
    const { urls } = stubBrowserFetch(() => diagramJson({ diagram: signInFlowView() }));
    try {
      await new ProjectDiagramClient(bootstrap).read("project:one", "sign-in", diagramSignal());
      expect(urls).toEqual(["http://127.0.0.1:4317/projects/project%3Aone/diagrams/sign-in"]);
    } finally {
      vi.unstubAllGlobals();
    }
  }, { before: [], after: [] });
}, 120_000);
