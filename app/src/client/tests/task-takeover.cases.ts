/** ADR-319: the human's takeover answer is one authenticated request for the Task version the card showed. */
import { expect, vi } from "vitest";
import { TaskTakeoverClient } from "../task-takeover.js";
import { ProjectResetClient } from "../project-reset.js";
import { ServiceRequestError } from "../service-request-error.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { stubBrowserFetch } from "../../tests/browser-fetch.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:4317/",
  sessionAuthorization: "session-authorization-value",
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};

/** Exercise takeover decisions inside the existing live-cockpit client scenario. */
export async function verifyTaskTakeoverContract(): Promise<void> {
  await assertUICase("sends the exact authenticated answer with its idempotency key", async () => {
    const fetchPort = vi.fn<typeof fetch>(async () => Response.json({ accepted: true, version: 8 }));
    const client = new TaskTakeoverClient(bootstrap, fetchPort);
    expect(await client.decide("project:one", { taskId: "task:1", expectedVersion: 7, decision: "allow" }, "takeover:1")).toBe(8);
    expect(String(fetchPort.mock.calls[0]?.[0])).toBe("http://127.0.0.1:4317/projects/project%3Aone/tasks/task%3A1/takeover/decision");
    expect(fetchPort.mock.calls[0]?.[1]).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
      headers: expect.objectContaining({ "X-Orchestra-Session": "session-authorization-value", "Idempotency-Key": "takeover:1" }) });
    expect(fetchPort.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ expectedVersion: 7, decision: "allow", idempotencyKey: "takeover:1" }));
    await client.decide("project:one", { taskId: "task:1", expectedVersion: 7, decision: "decline" }, "takeover:2");
    expect(fetchPort.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ expectedVersion: 7, decision: "decline", idempotencyKey: "takeover:2" }));
  }, { before: [], after: [] });

  await assertUICase("reports refused and malformed replies without changing the Task", async () => {
    const reply = (status: number, body: string) => new TaskTakeoverClient(bootstrap, vi.fn<typeof fetch>(async () => new Response(body,
      { status, headers: { "content-type": "application/problem+json", "x-request-id": "req-7", "x-correlation-id": "correlation-7" } })));
    const allow = { taskId: "task:1", expectedVersion: 7, decision: "allow" } as const;
    // The takeover's own typed refusal names the failure, with the request coordinates that join the service's records.
    const refused = await reply(409, JSON.stringify({ code: "TASK_TAKEOVER_NOT_PENDING", title: "The requested state has changed" }))
      .decide("project:one", allow, "key").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ServiceRequestError);
    expect(refused).toMatchObject({ message: "TASK_TAKEOVER_NOT_PENDING", status: 409, requestId: "req-7", correlationId: "correlation-7" });
    const running = await reply(409, JSON.stringify({ code: "TASK_RETRY_ATTEMPT_STILL_RUNNING" })).decide("project:one", allow, "key")
      .catch((error: unknown) => error);
    expect(running).toMatchObject({ message: "TASK_RETRY_ATTEMPT_STILL_RUNNING" });
    // Any other code, or a body that is not a small JSON envelope, keeps the generic refusal.
    for (const [status, body] of [[500, JSON.stringify({ code: "INTERNAL_ERROR" })], [409, JSON.stringify({ code: "PLAN_VERSION_CONFLICT" })],
      [404, "not json"], [409, JSON.stringify({ code: "TASK_TAKEOVER_NOT_PENDING", pad: "x".repeat(5000) })]] as const) {
      await expect(reply(status, body).decide("project:one", allow, "key")).rejects.toThrow("COCKPIT_TASK_TAKEOVER_REFUSED");
    }
    const malformed = new TaskTakeoverClient(bootstrap, vi.fn<typeof fetch>(async () => Response.json({ accepted: true })));
    await expect(malformed.decide("project:one", allow, "key")).rejects.toThrow("COCKPIT_TASK_TAKEOVER_INVALID_RESPONSE");
  }, { before: [], after: [] });

  // ADR-373: the human's Reset and retry is one authenticated request; the service decides what restarts.
  await assertUICase("Reset and retry posts the project's reset, or only the named Tasks, and reports the counts", async () => {
    const fetchPort = vi.fn<typeof fetch>(async () => Response.json({ status: "reset", restarted: [{ workItemId: "a", replacementId: "b" }],
      failed: [], interruptedAgentTurns: 0, messageId: "m" }));
    const client = new ProjectResetClient(bootstrap, fetchPort);
    expect(await client.reset("project:one", {}, "reset:1")).toEqual({ restarted: 1, failed: 0 });
    expect(String(fetchPort.mock.calls[0]?.[0])).toBe("http://127.0.0.1:4317/projects/project%3Aone/reset");
    expect(fetchPort.mock.calls[0]?.[1]).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
      headers: expect.objectContaining({ "X-Orchestra-Session": "session-authorization-value" }) });
    expect(fetchPort.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ idempotencyKey: "reset:1" }));
    await client.reset("project:one", { taskIds: ["task:1"] }, "reset:2");
    expect(fetchPort.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ idempotencyKey: "reset:2", workItemIds: ["task:1"] }));
    const providerRetry = { expectedVersion: 9, expectedAgentId: "eng.sub-0123456789ab" };
    await client.reset("project:one", { taskIds: ["task:1"], providerRetry }, "reset:3");
    expect(fetchPort.mock.calls[2]?.[1]?.body).toBe(JSON.stringify({ idempotencyKey: "reset:3", workItemIds: ["task:1"], providerRetry }));
    await expect(new ProjectResetClient(bootstrap, vi.fn<typeof fetch>(async () => new Response("{}", { status: 409 })))
      .reset("project:one", {}, "k")).rejects.toThrow("COCKPIT_PROJECT_RESET_REFUSED");
    await expect(new ProjectResetClient(bootstrap, vi.fn<typeof fetch>(async () => Response.json({ status: "reset" })))
      .reset("project:one", {}, "k")).rejects.toThrow("COCKPIT_PROJECT_RESET_INVALID_RESPONSE");
  }, { before: [], after: [] });

  await assertUICase("the default transport is the WebView's fetch, called as a plain function", async () => {
    const { urls } = stubBrowserFetch(() => Response.json({ accepted: true, version: 3 }));
    expect(await new TaskTakeoverClient(bootstrap).decide("project:one", { taskId: "task-1", expectedVersion: 2, decision: "decline" }, "k")).toBe(3);
    expect(urls.map(url => new URL(url).pathname)).toEqual(["/projects/project%3Aone/tasks/task-1/takeover/decision"]);
  }, { before: [], after: [() => vi.unstubAllGlobals()] });
}
