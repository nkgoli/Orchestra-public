/** ADR-354: journal reads and controls are authenticated, uncached and keyed; replies pass the shared wire contract, and a refusal names only its typed reason. */
import { expect, vi } from "vitest";
import { ResearchRunClient } from "../research-run.js";
import { ServiceRequestError } from "../service-request-error.js";
import { assertUICase } from "../../tests/scenario-case.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:4317/",
  sessionAuthorization: "session-authorization-value",
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};
const page = {
  workItemId: "task:1", runVersion: 3, total: 3,
  brief: { version: 1, question: "Which cache fits the API?", successCriteria: ["Compare three caches"] },
  questions: [{ id: "q-1", text: "Is LRU enough?", status: "open" }],
  entries: [
    { step: 2, at: "2026-10-05T09:01:00.000Z", by: "agent", kind: "brief", version: 1, question: "Which cache fits the API?", successCriteria: ["Compare three caches"] },
    { step: 3, at: "2026-10-05T09:02:00.000Z", by: "agent", kind: "question", id: "q-1", text: "Is LRU enough?", status: "open" },
  ],
};

/** Exercise the research client inside the existing live-cockpit client scenario. */
export async function verifyResearchRunContract(): Promise<void> {
  await assertUICase("ADR-354: the journal and the controls are authenticated and uncached; a control carries its key and only Resume carries limits", async () => {
    const replies = [
      Response.json(page),
      Response.json({ workItemId: "task:1", action: "pause", runVersion: 4, status: "paused", finishRequested: false }),
      Response.json({ workItemId: "task:1", action: "resume", runVersion: 5, status: "running", finishRequested: false, resume: "resumed" }),
    ];
    const fetchPort = vi.fn<typeof fetch>(async () => replies.shift()!);
    const client = new ResearchRunClient(bootstrap, fetchPort);
    expect((await client.journal("project-1", "task:1", 1)).entries.map(({ step }) => step)).toEqual([2, 3]);
    expect((await client.control("project-1", "task:1", "pause", "pause:1", { maxMinutes: 90 })).status).toBe("paused");
    expect((await client.control("project-1", "task:1", "resume", "resume:1", { maxMinutes: 90 })).resume).toBe("resumed");
    expect(fetchPort.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual([
      ["http://127.0.0.1:4317/projects/project-1/tasks/task%3A1/research?after=1", "GET", undefined],
      ["http://127.0.0.1:4317/projects/project-1/tasks/task%3A1/research/pause", "POST", JSON.stringify({ idempotencyKey: "pause:1" })],
      ["http://127.0.0.1:4317/projects/project-1/tasks/task%3A1/research/resume", "POST", JSON.stringify({ idempotencyKey: "resume:1", maxMinutes: 90 })],
    ]);
    for (const [, init] of fetchPort.mock.calls) {
      expect(init).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store",
        headers: expect.objectContaining({ "X-Orchestra-Session": "session-authorization-value" }) });
    }
    expect(fetchPort.mock.calls[1]?.[1]?.headers).toMatchObject({ "Idempotency-Key": "pause:1" });
  }, { before: [], after: [] });

  await assertUICase("ADR-354: a reply for another Task or control, or out of step order, is refused before it reaches the card", async () => {
    const reply = (body: unknown) => new ResearchRunClient(bootstrap, vi.fn<typeof fetch>(async () => Response.json(body)));
    await expect(reply({ ...page, workItemId: "task:2" }).journal("project-1", "task:1")).rejects.toThrow("RESEARCH_JOURNAL_PAGE_INVALID");
    await expect(reply({ ...page, entries: [...page.entries].reverse() }).journal("project-1", "task:1")).rejects.toThrow("RESEARCH_JOURNAL_PAGE_INVALID");
    await expect(reply({ workItemId: "task:1", action: "stop", runVersion: 4, status: "stopped", finishRequested: false })
      .control("project-1", "task:1", "pause", "pause:2")).rejects.toThrow("RESEARCH_RUN_CONTROL_RECEIPT_INVALID");
  }, { before: [], after: [] });

  await assertUICase("ADR-354: refusals keep their research reason and request coordinates; anything else stays generic", async () => {
    const reply = (status: number, body: string) => new ResearchRunClient(bootstrap, vi.fn<typeof fetch>(async () => new Response(body,
      { status, headers: { "content-type": "application/problem+json", "x-request-id": "req-9", "x-correlation-id": "correlation-9" } })));
    const ended = await reply(409, JSON.stringify({ code: "RESEARCH_RUN_NOT_ACTIVE" })).control("project-1", "task:1", "pause", "pause:3")
      .catch((error: unknown) => error);
    expect(ended).toBeInstanceOf(ServiceRequestError);
    expect(ended).toMatchObject({ message: "RESEARCH_RUN_NOT_ACTIVE", status: 409, requestId: "req-9", correlationId: "correlation-9" });
    await expect(reply(409, JSON.stringify({ code: "RESEARCH_LIMIT_STILL_REACHED" })).control("project-1", "task:1", "resume", "resume:2"))
      .rejects.toThrow("RESEARCH_LIMIT_STILL_REACHED");
    await expect(reply(409, JSON.stringify({ code: "MANAGED_LIFECYCLE_PROJECT_INACTIVE" })).control("project-1", "task:1", "finish", "finish:1"))
      .rejects.toThrow("MANAGED_LIFECYCLE_PROJECT_INACTIVE");
    await expect(reply(404, JSON.stringify({ code: "RESOURCE_NOT_FOUND" })).journal("project-1", "task:1")).rejects.toThrow("RESEARCH_RUN_REFUSED");
    await expect(reply(500, "<html>secret</html>").journal("project-1", "task:1")).rejects.toThrow("RESEARCH_RUN_REFUSED");
    await expect(new ResearchRunClient(bootstrap, vi.fn<typeof fetch>(async () => new Response("not json"))).journal("project-1", "task:1"))
      .rejects.toThrow("RESEARCH_RUN_RESPONSE_INVALID");
  }, { before: [], after: [] });
}
