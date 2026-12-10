/** Task technical-collaboration service contracts over fake event journals. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { TaskCollaborationService } from "../../../dist/application/task-collaboration-service.js";
import { projectTechnicalCollaboration } from "../../../dist/application/technical-collaboration-projection.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { FakeTaskCollaborationJournal } from "../../../../testkit/src/fake-task-collaboration.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify durable addressed Q&A, participant fences, escalation, concurrent exchange and exact replay after storage failure. */
export async function verifyContract() {
  const contract = { sessionId: "api-contract", topic: "Pagination contract", participantAgentIds: ["api", "web"],
    maxContributionsPerParticipant: 2, maxContributionBytes: 1024, technicalCollaboration: true };

  /** Build an exact Task-attempt endpoint for one participant. */
  const endpoint = (agentId) => ({ agentId, workItemId: `task:${agentId}`, attemptId: `attempt:${agentId}`, assignmentGeneration: 1 });

  /** Bind a participant endpoint to the shared collaboration contract with controlled overrides. */
  const scope = (agentId, override = {}) => ({ tenantId: "tenant:1", projectId: "project:1", contract, endpoint: endpoint(agentId), ...override });
  const question = { to: endpoint("api"), sequence: 1, question: "Which property contains the next page cursor?", idempotencyKey: "ask:1" };

  /** Create collaboration service dependencies with a controlled clock and optional journal. */
  function fixture(events = new FakeEventStore()) {
    let id = 0, instant = Date.parse("2026-09-04T00:00:00Z");
    const dependencies = { events, now: () => new Date(instant).toISOString(), nextId: () => `event:${++id}`,
      digest: (value) => createHash("sha256").update(value).digest("hex") };
    return { service: new TaskCollaborationService(dependencies), events, dependencies, advance: (ms) => { instant += ms; } };
  }

  await assertContractCase("PM-131: durable addressed Q&A, replay and acknowledgement reduce relay without changing answer", async () => {
    const f = fixture();
    const asked = await f.service.ask(scope("web"), question);
    assert.deepEqual(await f.service.ask(scope("web"), question), asked);
    const restored = new TaskCollaborationService(f.dependencies);
    assert.equal((await restored.inbox(scope("api"))).pendingCount, 1);
    f.advance(125);
    const answered = await restored.answer(scope("api"), { id: asked.id, answer: "nextCursor is a string or null; null means the last page.", idempotencyKey: "answer:1" });
    assert.equal((await restored.inbox(scope("web"))).items[0].answer, answered.answer);
    assert.equal((await restored.inbox(scope("api"))).pendingCount, 0);
    await restored.acknowledge(scope("web"), { id: asked.id, idempotencyKey: "ack:1" });
    assert.equal((await restored.inbox(scope("web"))).pendingCount, 0);
    const feed = await f.events.readProjectFeed({ tenantId: "tenant:1", projectId: "project:1", limit: 100 });
    const view = projectTechnicalCollaboration(feed.events, f.dependencies.now());
    assert.equal(view.acknowledged, 1); assert.equal(view.medianReplyMs, 125);
    assert.equal(view.escalated, 0);
    // Controlled oracle, not a live-model quality claim. Relay forwards the same answer.
    const relayAnswer = "nextCursor is a string or null; null means the last page.";
    assert.equal(answered.answer, relayAnswer);
  });

  await assertContractCase("PM-131: denies missing grants, cross-project, stale attempts, excess bytes and slot reuse", async () => {
    const { service } = fixture();
    await assert.rejects(service.ask(scope("web", { contract: { ...contract, technicalCollaboration: false } }), question), /NOT_AUTHORIZED/);
    await assert.rejects(service.ask(scope("web"), { ...question, sequence: 3 }), /LIMIT_EXCEEDED/);
    await assert.rejects(service.ask(scope("web"), { ...question, to: endpoint("stranger") }), /RECIPIENT_FORBIDDEN/);
    await assert.rejects(service.ask(scope("web"), { ...question, question: "😀".repeat(300) }), /CONTENT_LIMIT/);
    const asked = await service.ask(scope("web"), question);
    await assert.rejects(service.ask(scope("web"), { ...question, question: "different" }), /CONFLICT/);
    await assert.rejects(service.ask(scope("web"), { ...question, idempotencyKey: "new-key" }), /CONFLICT/);
    for (const invalid of [scope("api", { projectId: "other" }), scope("api", { endpoint: { ...endpoint("api"), attemptId: "replacement" } }),
      scope("api", { endpoint: { ...endpoint("api"), assignmentGeneration: 2 } }), scope("api", { contract: { ...contract, topic: "other" } })]) {
      await assert.rejects(service.answer(invalid, { id: asked.id, answer: "text", idempotencyKey: "invalid" }), /RECORD_FORBIDDEN/);
    }
    await assert.rejects(service.answer(scope("web"), { id: asked.id, answer: "self answer", idempotencyKey: "invalid" }), /RECIPIENT_FORBIDDEN/);
  });

  await assertContractCase("PM-131: unanswered and changed requirements require durable escalation, never auto-close", async () => {
    const f = fixture();
    const asked = await f.service.ask(scope("web"), question);
    f.advance(300_001);
    const inbox = await f.service.inbox(scope("web"));
    assert.equal(inbox.items[0].overdue, true); assert.equal(inbox.pendingCount, 1);
    await assert.rejects(f.service.answer(scope("api"), { id: asked.id, answer: "late", idempotencyKey: "late" }), /EXPIRED/);
    await assert.rejects(f.service.escalate(scope("web"), { id: asked.id, reason: "unanswered", managerReceipt: "", idempotencyKey: "escalate" }), /ESCALATION_INVALID/);
    const escalated = await f.service.escalate(scope("web"), { id: asked.id, reason: "unanswered", managerReceipt: "attention:1", idempotencyKey: "escalate" });
    assert.equal(escalated.status, "escalated");
    assert.equal((await f.service.inbox(scope("api"))).pendingCount, 1);
    assert.equal((await f.service.inbox(scope("web"))).pendingCount, 1);
  });

  await assertContractCase("PM-131: simultaneous questions do not deadlock and are bounded by the shared grant", async () => {
    const { service } = fixture();
    const [a, b] = await Promise.all([service.ask(scope("web"), question), service.ask(scope("api"), {
      ...question, to: endpoint("web"), idempotencyKey: "ask:api", question: "Should the cursor remain opaque?",
    })]);
    await Promise.all([service.answer(scope("api"), { id: a.id, answer: "nextCursor", idempotencyKey: "answer:a" }),
      service.answer(scope("web"), { id: b.id, answer: "Yes, no parsing.", idempotencyKey: "answer:b" })]);
    await Promise.all([service.acknowledge(scope("web"), { id: a.id, idempotencyKey: "ack:a" }),
      service.acknowledge(scope("api"), { id: b.id, idempotencyKey: "ack:b" })]);
    assert.equal((await service.inbox(scope("web"))).pendingCount, 0);
  });

  await assertContractCase("PM-131: failed persistence acknowledges nothing and replay recovers without scanning the feed", async () => {
    const events = new FakeTaskCollaborationJournal(); const f = fixture(events);
    events.nextAppendFailure = "INJECTED_STORAGE_FAILURE";
    await assert.rejects(f.service.ask(scope("web"), question), /INJECTED_STORAGE_FAILURE/);
    assert.equal((await f.service.inbox(scope("api"))).pendingCount, 0);
    const asked = await f.service.ask(scope("web"), question);
    await f.service.answer(scope("api"), { id: asked.id, answer: "nextCursor", idempotencyKey: "reply" });
    const ack = { id: asked.id, idempotencyKey: "ack" };
    await f.service.acknowledge(scope("web"), ack);
    await f.service.acknowledge(scope("web"), ack);
    const second = await f.service.ask(scope("web"), { ...question, sequence: 2, idempotencyKey: "q2" });
    await assert.rejects(f.service.answer(scope("api"), { id: second.id, answer: "nextCursor", idempotencyKey: "reply" }), /CONFLICT/);
    assert.equal(events.feedReads, 0);
  });

  await assertContractCase("PM-131: Lead sees exact escalation evidence even before the second durable append", async () => {
    const f = fixture();
    const asked = await f.service.ask(scope("web"), question);
    const feed = await f.events.readProjectFeed({ tenantId: "tenant:1", projectId: "project:1", limit: 100 });
    assert.equal(projectTechnicalCollaboration(feed.events, f.dependencies.now(), true).items.length, 0);
    const view = projectTechnicalCollaboration(feed.events, f.dependencies.now(), true, [asked.id]);
    assert.equal(view.items[0].question, question.question);
    assert.equal(view.items[0].escalationRequested, true);
    assert.equal(view.items[0].status, "pending"); // Never fabricate a committed escalation.
  });
}
