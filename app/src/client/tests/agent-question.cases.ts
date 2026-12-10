/** ADR-323: the human's answer to one of the Agent's questions is one authenticated request with the caller's idempotency key. */
import { expect, vi } from "vitest";
import { AgentQuestionClient } from "../agent-question.js";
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
const questionId = `question:${"a".repeat(32)}`;

/** Exercise answers to the Agent's questions inside the existing live-cockpit client scenario. */
export async function verifyAgentQuestionContract(): Promise<void> {
  await assertUICase("sends each kind of answer, exactly, with its idempotency key", async () => {
    const fetchPort = vi.fn<typeof fetch>(async () => Response.json({ accepted: true, messageId: "message-9" }));
    const client = new AgentQuestionClient(bootstrap, fetchPort);
    expect(await client.answer("project:one", { questionId, answer: { kind: "choice", choice: "Approve", note: "The migration first." } }, "answer:1"))
      .toBe("message-9");
    expect(String(fetchPort.mock.calls[0]?.[0])).toBe(`http://127.0.0.1:4317/projects/project%3Aone/questions/question%3A${"a".repeat(32)}/answer`);
    expect(fetchPort.mock.calls[0]?.[1]).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
      headers: expect.objectContaining({ "X-Orchestra-Session": "session-authorization-value", "Idempotency-Key": "answer:1" }) });
    expect(fetchPort.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({
      answer: { kind: "choice", choice: "Approve", note: "The migration first." }, idempotencyKey: "answer:1" }));
    await client.answer("project:one", { questionId, answer: { kind: "text", text: "Ledger" } }, "answer:2");
    expect(fetchPort.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ answer: { kind: "text", text: "Ledger" }, idempotencyKey: "answer:2" }));
    await client.answer("project:one", { questionId, answer: { kind: "skip" } }, "answer:3");
    expect(fetchPort.mock.calls[2]?.[1]?.body).toBe(JSON.stringify({ answer: { kind: "skip" }, idempotencyKey: "answer:3" }));
  }, { before: [], after: [] });

  await assertUICase("reports refused and malformed replies without answering locally", async () => {
    const reply = (status: number, body: string) => new AgentQuestionClient(bootstrap, vi.fn<typeof fetch>(async () => new Response(body,
      { status, headers: { "content-type": "application/problem+json", "x-request-id": "req-7", "x-correlation-id": "correlation-7" } })));
    const skip = { questionId, answer: { kind: "skip" } } as const;
    // The answer's own typed refusal names the failure, with the request coordinates that join the service's records.
    const refused = await reply(409, JSON.stringify({ code: "AGENT_QUESTION_ALREADY_ANSWERED" })).answer("project:one", skip, "key")
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ServiceRequestError);
    expect(refused).toMatchObject({ message: "AGENT_QUESTION_ALREADY_ANSWERED", status: 409, requestId: "req-7", correlationId: "correlation-7" });
    // Any other code, or a body that is not a small JSON envelope, keeps the generic refusal.
    for (const [status, body] of [[500, JSON.stringify({ code: "INTERNAL_ERROR" })], [409, JSON.stringify({ code: "TASK_TAKEOVER_NOT_PENDING" })],
      [404, "not json"], [409, JSON.stringify({ code: "AGENT_QUESTION_ALREADY_ANSWERED", pad: "x".repeat(5000) })]] as const) {
      await expect(reply(status, body).answer("project:one", skip, "key")).rejects.toThrow("COCKPIT_AGENT_QUESTION_REFUSED");
    }
    const malformed = new AgentQuestionClient(bootstrap, vi.fn<typeof fetch>(async () => Response.json({ accepted: true })));
    await expect(malformed.answer("project:one", skip, "key")).rejects.toThrow("COCKPIT_AGENT_QUESTION_INVALID_RESPONSE");
  }, { before: [], after: [] });

  await assertUICase("the default transport is the WebView's fetch, called as a plain function", async () => {
    const { urls } = stubBrowserFetch(() => Response.json({ accepted: true, messageId: "message-1" }));
    expect(await new AgentQuestionClient(bootstrap).answer("project:one", { questionId, answer: { kind: "skip" } }, "k")).toBe("message-1");
    expect(urls.map(url => new URL(url).pathname)).toEqual([`/projects/project%3Aone/questions/question%3A${"a".repeat(32)}/answer`]);
  }, { before: [], after: [() => vi.unstubAllGlobals()] });
}
