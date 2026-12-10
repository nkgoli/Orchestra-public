import { fetchLegacyHumanCommand } from "./legacy-human-command-fixture.mjs";
// PM-134/NFR-REL-001: process-only fixture for durable executable result replies.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { createTechnicalSampleProject } from "./technical-collaboration-sample.mjs";

const [dataRoot, mode, point] = process.argv.slice(2);
const projectId = "technical-collaboration-sample";
const requestFile = join(dataRoot, "result-reply-request.json");
const recordsFile = join(dataRoot, "executions.jsonl"), decisionsFile = join(dataRoot, "decisions.jsonl");
const rows = (file) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
let armed = false, managerTurns = 0;
let seeded;
const seedDone = new Promise((resolve) => { seeded = resolve; });
let reachedBoundary, settled;
const boundaryReached = new Promise(resolve => { reachedBoundary = resolve; });
const settlementDone = new Promise(resolve => { settled = resolve; });
const kill = (boundary) => {
  if (mode !== "kill" || !armed || point !== boundary) return;
  writeFileSync(join(dataRoot, "killed-at.txt"), boundary);
  reachedBoundary();
  process.kill(process.pid, "SIGKILL");
  throw new Error("Hard termination did not occur");
};
for (const method of ["append", "appendWithPreconditions"]) {
  const original = SqliteEventStore.prototype[method];
  SqliteEventStore.prototype[method] = async function (request, ...rest) {
    const result = await original.call(this, request, ...rest);
    if (result.status !== "appended") return result;
    const payload = request.event.payload, snapshot = payload.snapshot;
    if (payload.state?.lifecycle === "CLOSED" && payload.state.executionContract?.humanDirection) {
      if (payload.state.submissions.length === 1) seeded();
      if (payload.state.submissions.length === 2) settled();
    }
    const message = payload.message ?? payload.checkpoint?.messages?.at(-1);
    if (message?.humanCommand?.kind === "followup") kill("message-after");
    if (snapshot?.command?.commandKind === "humanTaskReply") {
      if (snapshot.status === "accepted") kill("journal-after");
      if (snapshot.status === "completed") kill("journal-completed-after");
    }
    if (payload.action === "responseRecorded" && payload.state.responses.at(-1)?.taskFollowup) kill("decision-after");
    if (request.idempotencyKey.endsWith(":reply-reopen")) kill("reopen-after");
    if (request.idempotencyKey.endsWith(":reply-handover")) kill("handover-after");
    if (payload.receipt?.clientRef === "reply-handover") kill("handover-receipt-after");
    return result;
  };
}
const factory = async ({ agentBridge, agentBridgeEndpoint }) => ({
  managerTurns: {
    // Records any forbidden Manager activation during a result reply.
    async decide() { managerTurns++; return { kind: "conversation", reply: "Unexpected Manager turn." }; },
  },
  consultationExecutor: {
    // Interprets the addressed human follow-up without transferring authority.
    async consult(input) {
    assert.ok(input.humanTaskFollowup);
    appendFileSync(decisionsFile, JSON.stringify({ source: input.humanTaskFollowup.envelope.sourceMessageId }) + "\n");
    return { recommendation: "I will perform the requested follow-up on this result.", findings: [], risks: [], openQuestions: [], taskFollowup: { action: "continue", githubPublish: false } };
    },
  },
  // Detects whether this assignment generation already crossed execution start.
  async taskActivationState({ workItemId, assignmentGeneration }) {
    return rows(recordsFile).some((row) => row.workItemId === workItemId && row.generation === assignmentGeneration) ? "started" : "notStarted";
  },
  // Issues a new attempt identity for the same reopened Task.
  async assign(input) {
    const ordinal = rows(recordsFile).length + 1;
    return { agentId: input.targetAgentId, lineageId: `lineage:${input.workItemId}`, attemptId: `attempt:${input.workItemId}:${ordinal}`, executorId: "executor:reply-fixture", fence: ordinal };
  },
  // Records and submits the original or follow-up result through the bridge.
  async execute({ assignment, taskContext }) {
    appendFileSync(recordsFile, JSON.stringify({ workItemId: taskContext.workItemId, generation: taskContext.assignmentGeneration, attemptId: assignment.attemptId }) + "\n");
    const session = await agentBridge.provision({ task: taskContext,
      resolved: { objective: taskContext.outcomeRef, requirements: taskContext.requirementRefs, acceptanceCriteria: taskContext.acceptanceCriteriaRefs, decisionsAndSources: taskContext.decisionAndSourceRefs },
      agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId });
    try {
      const response = await fetch(new URL("/agent/v1/updates", agentBridgeEndpoint()), { method: "POST",
        headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ kind: "submission", summary: "Checked the requested result.", artifactRefs: [], checkRefs: ["check:fixture"], evidenceRefs: ["evidence:fixture"],
          idempotencyKey: `${assignment.attemptId}:complete`, selfCheckReport: {
            criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:fixture", evidenceRefs: ["evidence:fixture"] }], evidence: [{ requirementIndex: 0, refs: ["evidence:fixture"] }] } }),
        signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 202, await response.text());
    } finally { await agentBridge.revoke(assignment.attemptId); }
    return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Checked fixture." };
  },
});
let runtime;
try {
  runtime = await startSidecar({ dataRoot, workExecutorFactory: factory });
  if (mode === "kill") await createTechnicalSampleProject(runtime);
  const base = `http://127.0.0.1:${runtime.port}`, headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
  const read = async () => (await (await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers })).json()).projection;
  const post = async (humanCommand, idempotencyKey) => {
    const projection = await read();
    const result = await fetchLegacyHumanCommand(dataRoot, `${base}/phase3/channels/${projection.selectedChannelId}/messages`, { method: "POST", headers,
      body: JSON.stringify({ projectId, expectedVersion: projection.selectedChannelVersion, content: humanCommand.description, humanCommand, idempotencyKey }) });
    assert.equal(result.status, 202, await result.text());
  };
  const activated = await fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers, body: "{}" });
  assert.equal(activated.status, 200, await activated.text());
  if (mode === "kill") {
    await post({ kind: "task", agentIds: ["api"], description: "Produce the original result.", task: { kind: "investigation", artifactPolicy: "evidenceOnly",
      acceptanceCriteria: ["Check the fixture."], evidenceRequirements: ["Return the fixture evidence."], stopCondition: "Submit the checked result and stop." } }, "reply-seed");
    await seedDone;
    const projection = await read(), task = projection.workHierarchy.items.find(({ level }) => level === "task");
    assert.equal(task.state, "CLOSED");
    writeFileSync(requestFile, JSON.stringify({ kind: "followup", agentIds: ["api"], description: "Recheck this same result with the new constraint.",
      taskReference: { workItemId: task.id, expectedVersion: task.version } }));
  }
  armed = true;
  await post(JSON.parse(readFileSync(requestFile, "utf8")), "exact-result-reply");
  if (mode === "kill") await boundaryReached;
  else {
    // A replay may find the follow-up already settled before this process started. Otherwise observe its committed
    // closure; the bridge's 202 receipt acknowledges delivery, while settlement still owns the Task transition.
    const checkpoint = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
    try {
      const latest = new Map();
      for (const row of checkpoint.prepare("SELECT payload FROM domain_events WHERE aggregate_type = 'workItem' ORDER BY global_seq").all()) {
        const { state } = JSON.parse(row.payload); latest.set(state.id, state);
      }
      if ([...latest.values()].some(state => state.lifecycle === "CLOSED" && state.submissions.length === 2)) settled();
    } finally { checkpoint.close(); }
    await settlementDone;
  }
  await runtime.close(); runtime = undefined;
  if (mode === "kill") throw new Error(`Kill boundary not reached: ${point}`);
  const db = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
  try {
    const latest = new Map();
    for (const row of db.prepare("SELECT payload FROM domain_events WHERE aggregate_type = 'workItem' ORDER BY global_seq").all()) {
      const { state } = JSON.parse(row.payload); latest.set(state.id, state);
    }
    const tasks = [...latest.values()].filter(({ kind }) => !["epic", "feature"].includes(kind));
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].lifecycle, "CLOSED");
    assert.equal(tasks[0].submissions.length, 2, "original and follow-up evidence survive once each");
    assert.equal(rows(recordsFile).length, 2, "one initial execution and one continued execution");
    assert.equal(new Set(rows(recordsFile).map(({ workItemId }) => workItemId)).size, 1);
    assert.equal(rows(decisionsFile).length, 1, "the persisted recipient decision is never reinterpreted");
    assert.equal(managerTurns, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM domain_events WHERE aggregate_type = 'manager_attention'").get().count, 0);
    process.stdout.write(JSON.stringify({ point, executions: 2, tasks: 1 }));
  } finally { db.close(); }
} finally { await runtime?.close(); }
