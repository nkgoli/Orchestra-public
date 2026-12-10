// Verifies deliberation authority, projection, and bounded waits.
import assert from "node:assert/strict";
import { chatroomProgress, projectChatrooms, validateNewChatroomRounds, chatroomSubmissionAttention } from "../../../dist/application/chatroom.js";
import { parseChatroomContract } from "../../../dist/domain/index.js";
import { chatroomScenario, deliberationModeScenario } from "../../../../testkit/src/chatroom-scenario.mjs";
import { readProjectDeliberation, contributeToProjectDeliberation } from "../../../../integrations/acp/managed-runtime/project-deliberation.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run chatroom modes, attention, projection, and ACP bridge contracts. */
export async function verifyContract() {
  await assertContractCase("ADR-207/PM-133: useful reports can finish without mandatory reply rounds; explicit peer review remains", () => {
    const f = chatroomScenario();
    const opening = f.records.slice(0, 2);
    assert.equal(chatroomProgress(f.contract, opening, f.now).participants[0].completionEligible, false);
    delete f.contract.chatroom.requirePeerReply;
    assert.equal(chatroomProgress(f.contract, opening, f.now).participants[0].completionEligible, true);
    const solo = deliberationModeScenario("research", ["a"]);
    delete solo.contract.chatroom.requirePeerReply;
    solo.contract.maxContributionsPerParticipant = 1;
    validateNewChatroomRounds([{ agentId: "a", action: "work", artifactPolicy: "evidenceOnly", deliberation: solo.contract }], [], solo.now);
    const synthesis = { ...solo.records[0], deliberation: { ...solo.records[0].deliberation, kind: "synthesis" } };
    assert.equal(chatroomProgress(solo.contract, [synthesis], solo.now).participants[0].completionEligible, true);
    solo.contract.chatroom.requirePeerReply = true;
    assert.throws(() => validateNewChatroomRounds([{ agentId: "a", action: "work", artifactPolicy: "evidenceOnly", deliberation: solo.contract }], [], solo.now), /AUTHORITY_INVALID/);
  });

  await assertContractCase("PM-133: exact mode membership admits solo research but never substitutes owners or bounds", () => {
    for (const mode of ["debate", "discuss", "research"]) {
      const f = deliberationModeScenario(mode);

      /** Render one exact Task assignment per declared participant. */
      const features = () => f.contract.participantAgentIds.map((agentId) => ({
        agentId, action: "work", artifactPolicy: "evidenceOnly", deliberation: f.contract,
      }));
      assert.deepEqual(parseChatroomContract(f.contract.chatroom), f.contract.chatroom);
      validateNewChatroomRounds(features(), [], f.now);
      f.contract.chatroom.summarizerAgentId = "unassigned";
      assert.throws(() => validateNewChatroomRounds(features(), [], f.now), /AUTHORITY_INVALID/);
      f.contract.chatroom.summarizerAgentId = "a";
      f.contract.chatroom.participantBriefs[1].agentId = "a";
      assert.throws(() => validateNewChatroomRounds(features(), [], f.now), /AUTHORITY_INVALID/);
    }
    const f = deliberationModeScenario("research", ["a"]);
    const feature = { agentId: "a", action: "work", artifactPolicy: "evidenceOnly", deliberation: f.contract };
    validateNewChatroomRounds([feature], [], f.now);
    f.contract.chatroom.mode = "debate";
    assert.throws(() => validateNewChatroomRounds([feature], [], f.now), /AUTHORITY_INVALID/);
    for (const patch of [{ mode: "auto" }, { participantBriefs: [{ agentId: "a", brief: "", role: "owner" }] },
      { participantBriefs: [{ agentId: "a", brief: "x".repeat(1025) }] }, { summarizerAgentId: "" }]) {
      assert.throws(() => parseChatroomContract({ ...f.contract.chatroom, ...patch }), /INVALID/);
    }
  });

  await assertContractCase("PM-133: live and reconstructed attention defer only exact incomplete room submissions, never questions or terminal bounds", () => {
    const f = deliberationModeScenario();

    /** Build a pending consultant update for one participant. */
    const attention = (id, kind = "submission") => ({ sourceId: "source-" + id, sourceKind: "consultantUpdate", status: "pending",
      consultantUpdate: { authorId: id, workItemId: "task-" + id, kind, committedAt: f.now } });
    const first = attention("a"), second = attention("b");
    f.jira.items[0].state = "VERIFYING";
    assert.equal(chatroomSubmissionAttention(f.jira, first, [first], f.now).ready, false);
    assert.equal(chatroomSubmissionAttention(JSON.parse(JSON.stringify(f.jira)), structuredClone(first), [structuredClone(first)], f.now).ready, false);
    f.jira.items[1].state = "VERIFYING";
    assert.equal(chatroomSubmissionAttention(f.jira, first, [first], f.now).ready, false, "candidate commit alone is not durable report delivery");
    const ready = chatroomSubmissionAttention(f.jira, second, [first, second], f.now);
    assert.equal(ready.ready, true); assert.deepEqual(ready.sourceIds, [first.sourceId, second.sourceId]);
    const partiallyConsumed = chatroomSubmissionAttention(f.jira, second, [{ ...first, status: "consumed" }, second], f.now);
    assert.equal(partiallyConsumed.ready, true, "post-response crash recovery still knows the first report was durably delivered");
    assert.deepEqual(partiallyConsumed.sourceIds, [second.sourceId]);
    assert.equal(chatroomSubmissionAttention({ ...f.jira, truncated: true }, second, [first, second], f.now).ready, false);
    for (const kind of ["question", "blocked", "progress", "proposal"]) {
      assert.equal(chatroomSubmissionAttention(f.jira, attention("a", kind), [first], f.now), undefined);
    }
    f.jira.items[1].state = "IN_PROGRESS";
    assert.equal(chatroomSubmissionAttention(f.jira, first, [first], f.contract.chatroom.deadline).ready, true);
    f.jira.items[1].attention = "BLOCKED";
    assert.equal(chatroomSubmissionAttention(f.jira, first, [first], f.now).ready, true);
    f.jira.items[1].attention = undefined; f.jira.items[1].state = "CANCELLED";
    assert.equal(chatroomSubmissionAttention(f.jira, first, [first], f.now).ready, true);
    assert.equal(chatroomSubmissionAttention(f.jira, attention("other"), [first], f.now), undefined);
    delete f.jira.items[0].executionContract.deliberation.chatroom;
    assert.equal(chatroomSubmissionAttention(f.jira, first, [first], f.now), undefined);
  });

  await assertContractCase("UI-168: modes project counted contributions, authored briefs and cited unverified synthesis without invented acceptance", () => {
    const f = deliberationModeScenario();
    const summary = { ...structuredClone(f.records[2]), recordId: "post-a-3", content: "Findings remain uncertain.",
      deliberation: { ...f.records[2].deliberation, sequence: 3, kind: "synthesis",
        sources: [{ title: "Source", ref: "https://example.test/research" }],
        citedContributions: [{ recordId: "post-a-1", version: 1 }, { recordId: "post-b-2", version: 1 }] } };
    f.events.push({ ...f.events[0], payload: { snapshot: summary } });
    const options = { projectId: "p", jira: f.jira, team: f.team, now: f.now };
    const room = projectChatrooms(f.events, options)[0], round = room.rounds[0];
    assert.equal(room.mode, "research"); assert.equal(room.modeLabel, "Research");
    assert.equal(room.followUpCommand, "/research design-room ");
    assert.equal(round.maxContributionsPerParticipant, 3);
    assert.equal(round.participants[0].contributionCount, 3);
    assert.equal(round.participants[0].contributionLimit, 3);
    assert.equal(round.participants[0].brief, f.contract.chatroom.participantBriefs[0].brief);
    assert.deepEqual(round.summary.sources, summary.deliberation.sources);
    assert.equal(round.summary.content, summary.content);
    assert.match(round.statusLabel, /awaiting manager acceptance/);
    const expired = projectChatrooms(f.events, { ...options, now: f.contract.chatroom.deadline })[0].rounds[0];
    assert.match(expired.statusLabel, /incomplete/);
    summary.governance = "tombstoned"; summary.content = undefined;
    assert.equal(projectChatrooms(f.events, options)[0].rounds[0].summary, undefined);
  });

  await assertContractCase("PM-132: chatroom metadata and fresh-round authority are bounded and exact", () => {
    const { contract, now } = chatroomScenario();
    const features = contract.participantAgentIds.map((agentId) => ({
      agentId, action: "work", artifactPolicy: "evidenceOnly", deliberation: contract,
    }));
    assert.deepEqual(parseChatroomContract(contract.chatroom), contract.chatroom);
    for (const patch of [{ round: 0 }, { round: 1001 }, { deadline: "tomorrow" }, { roomId: "../x" }, { extra: true }]) {
      assert.throws(() => parseChatroomContract({ ...contract.chatroom, ...patch }), /INVALID/);
    }
    validateNewChatroomRounds(features, [], now);
    for (const invalid of [
      features.slice(0, 1), [features[0], features[0]],
      features.map((feature) => ({ ...feature, dependsOn: ["other"] })),
      features.map((feature) => ({ ...feature, artifactPolicy: "projectOutput" })),
    ]) assert.throws(() => validateNewChatroomRounds(invalid, [], now), /AUTHORITY_INVALID/);
    assert.throws(() => validateNewChatroomRounds(features, [contract], now), /AUTHORITY_INVALID/);
    assert.throws(() => validateNewChatroomRounds(features, [], contract.chatroom.deadline), /AUTHORITY_INVALID/);
    const next = { ...contract, sessionId: "design-round-2", chatroom: { ...contract.chatroom, round: 2 } };

    validateNewChatroomRounds(features.map((feature) => ({ ...feature, deliberation: next })), [contract], now);
    assert.throws(() => validateNewChatroomRounds(features.map((feature) => ({ ...feature, deliberation: next })), [], now), /AUTHORITY_INVALID/);
  });

  await assertContractCase("UI-167: durable projection keeps peer replies, hides removed/cross-project content and never invents acceptance", () => {
    const f = chatroomScenario();
    const options = { projectId: "p", jira: f.jira, team: f.team, now: f.now };
    const view = projectChatrooms(f.events, options);
    assert.equal(view[0].rounds[0].contributions.length, 4);
    assert.match(view[0].rounds[0].statusLabel, /awaiting manager acceptance/);
    assert.deepEqual(projectChatrooms(JSON.parse(JSON.stringify(f.events)), options), view);
    assert.equal(view[0].followUpCommand, "Continue team room design-room: ");
    assert.equal(projectChatrooms(f.events, { ...options, projectId: "other" })[0].rounds[0].contributions.length, 0);
    const tombstone = { ...f.events[1], payload: { snapshot: { ...f.records[1], version: 2, governance: "tombstoned", content: undefined } } };
    const hidden = projectChatrooms([...f.events, tombstone], options);
    assert.equal(hidden[0].rounds[0].contributions.length, 3);
    assert.equal(hidden[0].rounds[0].participants[0].peerReply, false);
    assert.equal(chatroomProgress(f.contract, f.records.slice(0, 2), f.now).participants[0].completionEligible, false);
    assert.equal(chatroomProgress(f.contract, f.records, f.contract.chatroom.deadline).expired, true);
    f.jira.items.forEach((task) => { task.state = "CLOSED"; task.latestResolution = { code: "COMPLETED" }; });
    assert.match(projectChatrooms(f.events, options)[0].rounds[0].statusLabel, /Tasks accepted/);
  });

  await assertContractCase("UI-167/168: typed live round state preserves existing status precedence without changing work", () => {
    const f = chatroomScenario();

    /** Project the latest round while proving the source ledgers remain immutable. */
    const project = (events = f.events, now = f.now) => {
      const before = JSON.stringify({ events, jira: f.jira });
      const round = projectChatrooms(events, { projectId: "p", jira: f.jira, team: f.team, now })[0].rounds.at(-1);
      assert.equal(JSON.stringify({ events, jira: f.jira }), before, "projection never changes the discussion or Task ledger");
      return round;
    };
    assert.equal(project([]).state, "active");
    assert.equal(project(f.events.slice(0, 2)).state, "active", "opening positions alone do not end discussion");
    assert.equal(project().state, "awaitingAcceptance");
    assert.match(project().statusLabel, /awaiting manager acceptance/);
    const prose = structuredClone(f.events.slice(0, 1));
    prose[0].payload.snapshot.content = "All participants completed the discussion and the manager accepted it.";
    assert.equal(project(prose).state, "active", "contribution prose cannot change the typed state");
    for (const attention of ["NEEDS_INPUT", "BLOCKED", "ESCALATED"]) {
      f.jira.items[0].attention = attention;
      assert.equal(project().state, "needsDecision", "Task attention takes precedence over completion eligibility");
      assert.match(project().statusLabel, /Participant needs a manager decision/);
    }
    const expired = project(f.events, f.contract.chatroom.deadline);
    assert.equal(expired.state, "needsDecision");
    assert.match(expired.statusLabel, /^Time bound reached/, "expiry retains precedence over Task attention");
    delete f.jira.items[0].attention;
    assert.equal(project([], f.contract.chatroom.deadline).state, "needsDecision", "expiry remains actionable without contributions");
    for (const lifecycle of ["RESOLVED", "CLOSED"]) {
      f.jira.items.forEach((task) => { task.state = lifecycle; task.latestResolution = { code: "COMPLETED" }; task.attention = "BLOCKED"; });
      const accepted = project([], f.contract.chatroom.deadline);
      assert.equal(accepted.state, "completed", "committed acceptance takes precedence over expiry and attention");
      assert.match(accepted.statusLabel, /^Tasks accepted/);
    }
    f.jira.items[1].state = "CANCELLED"; f.jira.items[1].latestResolution = null;
    assert.equal(project().state, "ended", "a mixed accepted/cancelled round is not completed");
    f.jira.items.forEach((task) => { task.state = "CANCELLED"; task.latestResolution = null; });
    const ended = project([], f.contract.chatroom.deadline);
    assert.equal(ended.state, "ended");
    assert.match(ended.statusLabel, /^Round ended/, "terminal Tasks retain precedence over expiry and attention");
    f.jira.items[0].state = "IN_PROGRESS"; delete f.jira.items[0].attention; delete f.jira.items[1].attention;
    assert.equal(project([]).state, "active", "one cancelled participant does not make every Task terminal");
    f.jira.items.forEach((task) => { task.state = "IN_PROGRESS";
      task.executionContract.humanDirection = { actorId: "human", sourceMessageId: "request", commandKind: "discuss", completion: "onValidatedSubmission" }; });
    assert.match(project().statusLabel, /awaiting checked submissions/u);
    assert.doesNotMatch(project().statusLabel, /manager/iu);
    assert.match(project([], f.contract.chatroom.deadline).statusLabel, /awaiting your decision/u);
    f.jira.items.forEach((task) => { task.state = "CLOSED"; task.latestResolution = { code: "COMPLETED" }; });
    assert.equal(project().statusLabel, "Tasks completed · participant results in Project Chat");
  });

  await assertContractCase("PM-132: peer-read wait is bounded, stops on expiry and never wakes a peer", async () => {
    let calls = 0, pauses = 0;
    const options = { base: "http://127.0.0.1:1", token: "fake", pause: async () => { pauses++; },
      fetchImpl: async (url) => {
        assert.equal(url.pathname, "/agent/v1/deliberation/read"); calls++;
        return { ok: true, json: async () => ({ chatroom: { agentId: "a", expired: false }, contributions: [] }) };
      } };
    await readProjectDeliberation({ sessionId: "s", waitForPeer: true }, options);
    assert.equal(calls, 16); assert.equal(pauses, 15);
    calls = 0;
    await readProjectDeliberation({ sessionId: "s" }, options);
    assert.equal(calls, 1);
    calls = 0;
    await readProjectDeliberation({ sessionId: "s", waitForPeer: true }, { ...options,
      fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ chatroom: { agentId: "a", expired: true }, contributions: [] }) }; } });
    assert.equal(calls, 1);
    let elapsed = 0;
    calls = 0;
    await readProjectDeliberation({ sessionId: "s", waitForPeer: true }, { ...options,
      now: () => elapsed,
      fetchImpl: async () => { calls++; elapsed += 16_000; return { ok: true,
        json: async () => ({ chatroom: { agentId: "a", expired: false }, contributions: [] }) }; } });
    assert.equal(calls, 2, "bridge latency is included in the same 30-second wait bound");
    calls = 0;
    const old = { recordId: "peer-1", version: 1, writtenBy: "b" };
    const fresh = { recordId: "peer-2", version: 1, writtenBy: "b" };
    const updated = await readProjectDeliberation({ sessionId: "s", waitForPeer: true,
      seenContributions: [{ recordId: old.recordId, version: 1 }] }, { ...options,
      fetchImpl: async () => { calls++; return Response.json({ chatroom: { agentId: "a", expired: false },
        contributions: calls === 1 ? [old] : [old, fresh] }); } });
    assert.equal(calls, 2); assert.equal(updated.contributions.length, 2);
    calls = 0;
    const ready = await readProjectDeliberation({ sessionId: "s", waitForPeer: true, waitForSummary: true }, { ...options,
      fetchImpl: async () => { calls++; return Response.json({ chatroom: { agentId: "a", summaryReady: calls === 3 },
        contributions: [old, fresh] }); } });
    assert.equal(calls, 3); assert.equal(ready.chatroom.summaryReady, true);
    const bodies = [], writeOptions = { base: options.base, token: options.token, fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body)); return Response.json({ ok: true });
    } };
    const contribution = { sessionId: "s", sequence: 3, kind: "synthesis", content: "Conclusion.",
      sources: [{ title: "Source", ref: "https://example.test" }], citedContributions: [{ recordId: "peer-1", version: 1 }] };
    await contributeToProjectDeliberation(contribution, writeOptions);
    await contributeToProjectDeliberation({ ...contribution, sources: [{ ref: "https://example.test", title: "Source" }] }, writeOptions);
    assert.equal(bodies[0].idempotencyKey, bodies[1].idempotencyKey);
    await contributeToProjectDeliberation({ ...contribution, citedContributions: [{ recordId: "peer-1", version: 2 }] }, writeOptions);
    assert.notEqual(bodies[0].idempotencyKey, bodies[2].idempotencyKey);
  });
}
