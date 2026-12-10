/** Agent chatroom route contracts over real collaboration services and synthetic Task authority. */

import assert from "node:assert/strict";
import { buildHttpServer, registerAgentBridgeRoutes } from "../../../dist/transport/index.js";
import { chatroomScenario, deliberationModeScenario } from "../../../../testkit/src/chatroom-scenario.mjs";
import { CollaborationService } from "../../../dist/application/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { createHash } from "node:crypto";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify peer-reply, research-source, synthesis, replay, deadline and stale-attempt fences without provider runtimes. */
export async function verifyContract() {
  await assertContractCase("PM-132: attempt-fenced chatrooms reject monologues, self replies, late writes and unavailable evidence", async () => {
    const f = chatroomScenario(), records = new Map();
    let now = f.now, stale = false, submissions = 0;

    /** Build the current attempt packet for one chatroom participant. */
    const packet = (agentId) => ({ agentId, attemptId: "attempt-" + agentId, runtimeKind: "codex-cli",
      task: { scope: { tenantId: "t", projectId: "p", journeyId: "j" }, workItemId: "task-" + agentId,
        workItemVersion: 1, executionContract: f.executionContract } });

    /** Attach a stable context receipt to the participant packet. */
    const session = (id) => ({ packet: packet(id), contextReceipt: { receiptId: "receipt-" + id } });
    const server = await buildHttpServer({
      authenticator: { authenticate: async (request) => ({ status: "authenticated", subject: {
        tenantId: "t", subjectId: request.authorizationHeader?.replace("Bearer ", "") ?? "human",
        method: request.authorizationHeader ? "agentAttempt" : "localSession",
      } }) },
      requestIds: { nextId: () => "req" }, correlationIds: { nextId: () => "corr" },

      /** Bind attempt-fenced chatroom routes to an in-memory record map and synthetic Task service. */
      registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {
          task: packet, executionTask: packet, contextSession: session, workingSetSession: session,
          update: async () => ({ eventRef: "event-update" }),
        }, undefined, {
          validate: async (p) => ({ id: p.task.workItemId, version: 1, tenantId: "t", projectId: "p",
            lifecycle: stale ? "CLOSED" : "IN_PROGRESS", classification: ["internal"], executionContract: f.executionContract }),
          submit: async () => { submissions++; },
        }, undefined, undefined, undefined, undefined, {
          readMemory: async (id) => records.get(id),
          writeAgentMemory: async (command, authority) => {
            const record = { ...command, projectId: "p", version: 1, writtenBy: authority.actorId,
              governance: "accepted", epistemic: "unverified", trust: "untrusted_data", contentHash: "hash" };
            records.set(command.recordId, record); return record;
          },
        }, { now: () => now });
      },
    });

    /** Inject an agent bridge request as the selected participant, or anonymously when ID is absent. */
    const send = (id, path, payload) => server.inject({ method: "POST", url: "/agent/v1/" + path,
      headers: id ? { authorization: "Bearer " + id } : {}, payload });

    /** Submit a fact or counterclaim with the caller-selected reply citation. */
    const contribute = (id, sequence, inReplyTo) => send(id, "deliberation/contributions", {
      sessionId: f.contract.sessionId, sequence, kind: sequence === 1 ? "fact" : "counterclaim",
      content: "A public argument about retry safety.", idempotencyKey: id + "-" + sequence,
      ...(inReplyTo ? { inReplyTo } : {}),
    });

    /** Attempt the participant's typed completion through the same chatroom gate. */
    const complete = (id) => send(id, "updates", { kind: "submission", summary: "Discussion evidence.",
      idempotencyKey: "done-" + id, artifactRefs: [], checkRefs: [], evidenceRefs: [] });
    try {
      // Attempt-only deliberation reads remain hidden from human sessions.
      assert.equal((await send(null, "deliberation/read", { sessionId: f.contract.sessionId })).statusCode, 404);
      assert.equal((await send("other", "deliberation/read", { sessionId: f.contract.sessionId })).statusCode, 403);
      assert.equal((await complete("a")).json().code, "CHATROOM_PEER_REPLY_REQUIRED");
      assert.equal(submissions, 0);
      assert.equal((await contribute("a", 2)).json().code, "CHATROOM_PEER_REPLY_REQUIRED");
      const a = await contribute("a", 1); assert.equal(a.statusCode, 201, a.body);
      const ar = { recordId: a.json().recordId, version: 1 };
      assert.equal((await contribute("a", 2, ar)).json().code, "CHATROOM_PEER_REPLY_REQUIRED");
      const b = await contribute("b", 1); assert.equal(b.statusCode, 201, b.body);
      const br = { recordId: b.json().recordId, version: 1 };
      assert.equal((await complete("a")).json().code, "CHATROOM_PEER_REPLY_REQUIRED");
      assert.equal((await contribute("a", 2, { ...br, version: 2 })).statusCode, 409);
      assert.equal((await contribute("a", 2, br)).statusCode, 201);
      assert.equal((await complete("a")).statusCode, 202);
      assert.equal((await contribute("b", 2, ar)).statusCode, 201);
      assert.equal((await complete("b")).statusCode, 202);
      assert.equal(submissions, 2);
      records.get(br.recordId).trust = "quarantined";
      assert.equal((await complete("a")).json().code, "CHATROOM_PEER_REPLY_REQUIRED");
      now = f.contract.chatroom.deadline;
      assert.equal((await contribute("b", 3, ar)).json().code, "CHATROOM_DEADLINE_REACHED");
      const read = await send("a", "deliberation/read", { sessionId: f.contract.sessionId });
      assert.equal(read.json().chatroom.expired, true);
      assert.equal(read.json().contributions.length, 3);
      stale = true;
      assert.equal((await contribute("b", 3, ar)).json().code, "PROJECT_MEMORY_AUTHORITY_CHANGED");
    } finally { await server.close(); }
  });

  await assertContractCase("PM-133: research sources, exact synthesis citations, no extra slots, replay and attempt fences", async () => {
    const f = deliberationModeScenario(), events = new FakeEventStore();
    let now = f.now, stale = false, ordinal = 0;
    const submitted = new Set();
    const memory = new CollaborationService({ events, clock: { now: () => now },
      eventIds: { nextId: () => "e-" + ++ordinal }, digest: (value) => createHash("sha256").update(value).digest("hex"),
      sourceRefsResolve: async ({ sourceRefs }) => new Set(sourceRefs) });

    const packet = (agentId) => ({ agentId, attemptId: "attempt-" + agentId, runtimeKind: "codex-cli",
      task: { scope: { tenantId: "t", projectId: "p", journeyId: "j" }, workItemId: "task-" + agentId,
        workItemVersion: 1, executionContract: f.executionContract } });

    const session = (id) => ({ packet: packet(id), contextReceipt: { receiptId: "receipt-" + id } });
    const server = await buildHttpServer({
      authenticator: { authenticate: async (request) => ({ status: "authenticated", subject: {
        tenantId: "t", subjectId: request.authorizationHeader?.replace("Bearer ", "") ?? "human",
        method: request.authorizationHeader ? "agentAttempt" : "localSession",
      } }) }, requestIds: { nextId: () => "req" }, correlationIds: { nextId: () => "corr" },

      /** Bind research-deliberation routes to a real collaboration service over a fake event store. */
      registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, { task: packet, executionTask: packet, contextSession: session, workingSetSession: session,
          update: async () => ({ eventRef: "updated" }) }, undefined, {
          validate: async (p) => ({ id: p.task.workItemId, version: stale ? 2 : 1, tenantId: "t", projectId: "p",
            lifecycle: stale ? "CLOSED" : submitted.has(p.agentId) ? "VERIFYING" : "IN_PROGRESS", classification: ["internal"], executionContract: f.executionContract }),
          project: async () => ({ ...f.jira, items: f.jira.items.map((item) => ({ ...item,
            state: submitted.has(item.assignedTo.id) ? "VERIFYING" : "IN_PROGRESS" })) }),
          submit: async (p) => { submitted.add(p.agentId); },
        }, undefined, undefined, undefined, undefined, memory, { now: () => now });
      },
    });

    const send = (id, path, payload) => server.inject({ method: "POST", url: "/agent/v1/" + path,
      headers: { authorization: "Bearer " + id }, payload });
    const sources = [{ title: "Reference", ref: "https://example.test/research" }];

    /** Submit a research contribution with controlled source and citation overrides. */
    const contribute = (id, sequence, patch = {}) => send(id, "deliberation/contributions", {
      sessionId: f.contract.sessionId, sequence, kind: sequence === 1 ? "evidence" : "counterclaim",
      content: "@" + (id === "a" ? "b" : "a") + " The cited finding has a finite bound.",
      idempotencyKey: "post-" + id + "-" + sequence, ...(sequence === 1 ? { sources } : {}), ...patch,
    });

    /** Attempt research completion after contribution and synthesis requirements. */
    const complete = (id) => send(id, "updates", { kind: "submission", summary: "Findings and uncertainty recorded.",
      idempotencyKey: "done-" + id, artifactRefs: [], checkRefs: [], evidenceRefs: [] });

    /** Convert a contribution response into the immutable record/version citation shape. */
    const cite = (response) => ({ recordId: response.json().recordId, version: response.json().version });
    try {
      assert.equal((await contribute("a", 1, { sources: [] })).json().code, "CHATROOM_RESEARCH_SOURCES_REQUIRED");
      for (const ref of ["javascript:alert(1)", "data:text/plain,x", "file:///secret", "https://user:secret@example.test", "https://example.test/\n"]) {
        assert.equal((await contribute("a", 1, { sources: [{ title: "Reference", ref }] })).json().code, "CHATROOM_SOURCE_INVALID");
      }
      assert.equal((await contribute("a", 1, { sources: Array.from({ length: 9 }, () => sources[0]) })).json().code, "CHATROOM_SOURCE_INVALID");
      assert.equal((await contribute("a", 1, { sources: [{ title: "Reference", ref: "x".repeat(1025) }] })).json().code, "CHATROOM_SOURCE_INVALID");
      assert.equal(events.events.length, 0);
      const a = await contribute("a", 1), b = await contribute("b", 1);
      assert.equal(a.statusCode, 201, a.body); assert.equal(b.statusCode, 201, b.body);
      const ar = cite(a), br = cite(b);
      assert.deepEqual(a.json().sources, sources); assert.equal(a.json().epistemic, "unverified");
      assert.equal((await contribute("a", 1)).statusCode, 201);
      assert.equal(events.events.length, 2, "exact replay appends no event");
      assert.equal((await contribute("a", 1, { sources: [{ title: "Changed", ref: sources[0].ref }] })).statusCode, 409);
      assert.equal((await contribute("a", 3, { kind: "synthesis", inReplyTo: br, citedContributions: [ar, br] })).json().code, "CHATROOM_OPENING_REQUIRED");
      assert.equal((await contribute("a", 2, { inReplyTo: br, citedContributions: [{ ...br, version: 2 }] })).json().code, "CHATROOM_CITATION_INVALID");
      assert.equal((await contribute("a", 2, { inReplyTo: br, citedContributions: [br, br] })).json().code, "CHATROOM_CITATION_INVALID");
      const a2 = await contribute("a", 2, { inReplyTo: br }); assert.equal(a2.statusCode, 201, a2.body);
      assert.equal((await complete("a")).statusCode, 409, "assigned synthesizer cannot submit before its final synthesis");
      const final = { kind: "synthesis", inReplyTo: br, citedContributions: [ar, br], sources };
      assert.equal((await contribute("a", 3, final)).json().code, "CHATROOM_SYNTHESIS_PEERS_PENDING");
      const b2 = await contribute("b", 2, { inReplyTo: ar }); assert.equal(b2.statusCode, 201, b2.body);
      assert.equal((await contribute("a", 3, final)).json().code, "CHATROOM_SYNTHESIS_PEERS_PENDING");
      assert.equal((await complete("b")).statusCode, 202);
      assert.equal((await contribute("b", 3, { inReplyTo: ar })).json().code, "PROJECT_MEMORY_AUTHORITY_CHANGED");
      const read = await send("a", "deliberation/read", { sessionId: f.contract.sessionId });
      assert.equal(read.json().chatroom.summaryReady, true);
      assert.equal((await contribute("a", 3, { ...final, citedContributions: [ar] })).json().code, "CHATROOM_SYNTHESIS_CITATIONS_REQUIRED");
      const synthesis = await contribute("a", 3, final); assert.equal(synthesis.statusCode, 201, synthesis.body);
      assert.deepEqual(synthesis.json().citedContributions, [ar, br]);
      assert.equal((await contribute("a", 4, final)).json().code, "AGENT_DELIBERATION_CONTRIBUTION_LIMIT_EXCEEDED");
      now = f.contract.chatroom.deadline;
      assert.equal((await contribute("a", 3, final)).statusCode, 201, "late exact replay is not a new contribution");
      stale = true;
      assert.equal((await contribute("a", 3, final)).json().code, "PROJECT_MEMORY_AUTHORITY_CHANGED");
      stale = false;
      assert.equal((await complete("a")).statusCode, 202);
      assert.equal(submitted.size, 2);
      // Reconfigure the fixture to prove the route also admits an explicitly solo research contract.
      now = f.now; submitted.clear();
      f.contract.sessionId = "solo-research";
      delete f.contract.chatroom.requirePeerReply;
      f.contract.participantAgentIds = ["a"];
      f.contract.chatroom.participantBriefs = f.contract.chatroom.participantBriefs.slice(0, 1);
      const soloOpening = await contribute("a", 1, { idempotencyKey: "solo-1", content: "The source reports a finite bound." });
      assert.equal(soloOpening.statusCode, 201, soloOpening.body);
      assert.equal((await complete("a")).statusCode, 409);
      const soloCheck = await contribute("a", 2, { idempotencyKey: "solo-2", content: "The limitation is documented separately." });
      assert.equal(soloCheck.statusCode, 201, soloCheck.body);
      const soloSummary = await contribute("a", 3, { idempotencyKey: "solo-3", kind: "synthesis",
        content: "The bounded finding remains uncertain.", sources, citedContributions: [cite(soloOpening)] });
      assert.equal(soloSummary.statusCode, 201, soloSummary.body);
      assert.equal((await complete("a")).statusCode, 202);
      assert.equal(submitted.size, 1);
    } finally { await server.close(); }
  });
}
