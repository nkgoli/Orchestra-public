/** Deterministic public-discussion data; no fake lifecycle or business decisions. */
export function chatroomScenario() {
  const now = "2026-09-06T12:00:00.000Z";
  const contract = {
    sessionId: "design-round-1", topic: "Retry safety", participantAgentIds: ["a", "b"],
    maxContributionsPerParticipant: 3, maxContributionBytes: 1024,
    chatroom: { requirePeerReply: true, roomId: "design-room", round: 1, deadline: "2026-09-06T12:10:00.000Z" },
  };
  const executionContract = {
    action: "work", artifactPolicy: "evidenceOnly", acceptanceCriteria: ["Opening and cited peer response."],
    evidenceRequirements: ["Exact contribution IDs."], stopCondition: "Submit after exchange or report missing peers.", deliberation: contract,
  };
  const team = { manager: { id: "lead", name: "Lead" }, consultants: [{ id: "a", name: "Alice" }, { id: "b", name: "Bob" }] };
  const jira = { asOfPosition: "1", truncated: false, items: ["a", "b"].map((id) => ({
    id: "task-" + id, key: "TASK-" + id, level: "task", state: "IN_PROGRESS",
    assignedTo: { kind: "agent", id }, executionContract: structuredClone(executionContract), latestResolution: null,
  })) };

  const memory = (agentId, sequence, inReplyTo) => ({
    recordId: "post-" + agentId + "-" + sequence, projectId: "p", version: 1,
    governance: "accepted", epistemic: "unverified", trust: "untrusted_data", writtenBy: agentId,
    provenance: { sourceKind: "derived", sourceRef: "receipt-" + agentId, derivedFrom: ["task-" + agentId] },
    contentHash: "sha256:" + "a".repeat(64), content: agentId + " public argument " + sequence,
    deliberation: { sessionId: contract.sessionId, kind: sequence === 1 ? "fact" : "counterclaim", sequence,
      ...(inReplyTo ? { inReplyTo } : {}) },
  });
  const records = [memory("a", 1), memory("b", 1),
    memory("a", 2, { recordId: "post-b-1", version: 1 }),
    memory("b", 2, { recordId: "post-a-1", version: 1 })];
  const events = records.map((snapshot, index) => ({
    schema: "orchestra.memory.snapshot.v1", projectFeed: { projectId: "p", position: String(index + 1) },
    payload: { snapshot },
  }));
  return { now, contract, executionContract, team, jira, records, events };
}

/** PM-133: authored mode fixture, with no fake decision or lifecycle behavior. */
export function deliberationModeScenario(mode = "research", participantAgentIds = ["a", "b"]) {
  const fixture = chatroomScenario();
  fixture.contract.participantAgentIds = [...participantAgentIds];
  fixture.contract.maxContributionBytes = 4096;
  Object.assign(fixture.contract.chatroom, {
    mode, summarizerAgentId: participantAgentIds[0],
    participantBriefs: participantAgentIds.map((agentId) => ({ agentId, brief: "Examine the " + agentId + " perspective." })),
  });
  fixture.jira.items = fixture.jira.items.filter((item) => participantAgentIds.includes(item.assignedTo.id));
  fixture.jira.items.forEach((item) => { item.executionContract = structuredClone(fixture.executionContract); });
  fixture.records = fixture.records.filter((record) => participantAgentIds.includes(record.writtenBy));
  fixture.events = fixture.events.filter((event) => participantAgentIds.includes(event.payload.snapshot.writtenBy));
  return fixture;
}
