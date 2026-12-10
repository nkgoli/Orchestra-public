import { fetchLegacyHumanCommand } from "./legacy-human-command-fixture.mjs";
// PM-134/NFR-REL-001: process fixture; only this worker's SQLite appends are hooked.
// Each kill occurs synchronously at an exact production boundary, never by timing.
import { subagentProfileId } from "../../../../dist/domain/index.js";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { createTechnicalSampleProject } from "./technical-collaboration-sample.mjs";

const [dataRoot, mode, point] = process.argv.slice(2);
const projectId = "technical-collaboration-sample";
const executionsFile = join(dataRoot, "executions.jsonl");
const acknowledgementsFile = join(dataRoot, "acknowledgements.jsonl");
const marker = join(dataRoot, "killed-at.txt");
let armed = false;
let managerTurns = 0;
let reachedBoundary;
const boundaryReached = new Promise(resolve => { reachedBoundary = resolve; });

const kill = (boundary) => {
  if (mode !== "kill" || !armed || point !== boundary) return;
  writeFileSync(marker, boundary);
  reachedBoundary();
  process.kill(process.pid, "SIGKILL");
  throw new Error("Hard process termination did not occur");
};
for (const method of ["append", "appendWithPreconditions"]) {
  const original = SqliteEventStore.prototype[method];
  SqliteEventStore.prototype[method] = async function (request, ...rest) {
    const { event } = request;
    const payload = event.payload;
    const message = payload.message ?? payload.checkpoint?.messages?.at(-1);
    const directMessage = payload.transition === "messagePosted" && message?.humanCommand;
    const task = payload.state?.executionContract?.humanDirection && !["epic", "feature"].includes(payload.state.kind) ? payload.state : undefined;
    if (directMessage) kill("message-before");
    const result = await original.call(this, request, ...rest);
    if (result.status !== "appended") return result;
    if (directMessage) kill("message-after");
    if (payload.snapshot?.command?.humanDirection && payload.snapshot.status === "accepted") kill("journal-after");
    if (payload.snapshot?.command?.commandKind === "humanProjectDecision" && payload.snapshot.status === "accepted") kill("decision-journal-after");
    if (message?.humanDecisionRef) kill("decision-intent-after");
    if (task && request.expectedVersion === 0) kill("task-created-after");
    if (task?.lifecycle === "IN_PROGRESS") { kill("task-started-after"); kill("decision-task-started-after"); }
    if (payload.receipt?.decisionAuthority === "human") { kill("receipt-after"); kill("decision-receipt-after"); }
    if (task?.lifecycle === "VERIFYING" && task.submissions.length) kill("submission-after");
    if (task?.lifecycle === "CLOSED") kill("closure-after");
    return result;
  };
}

const factory = async ({ agentBridge, agentBridgeEndpoint }) => ({
  managerTurns: {
    // Records any forbidden Manager activation during a human-owned command.
    async decide() { managerTurns++; return { kind: "conversation", reply: "Unexpected Manager turn." }; },
  },

  // Issues a stable assignment for replay and duplicate-effect assertions.
  async assign(input) { return { agentId: input.targetAgentId, lineageId: `lineage:${input.workItemId}`,
    attemptId: `attempt:${input.workItemId}`, executorId: "executor:human-kill-fixture", fence: 1 }; },
  // Records execution, submits through the bridge, and exposes kill boundaries.
  async execute({ assignment, taskContext }) {
    appendFileSync(executionsFile, JSON.stringify({ workItemId: taskContext.workItemId, attemptId: assignment.attemptId }) + "\n");
    kill("execution-midstream");
    const session = await agentBridge.provision({ task: taskContext,
      resolved: { objective: taskContext.outcomeRef, requirements: taskContext.requirementRefs,
        acceptanceCriteria: taskContext.acceptanceCriteriaRefs, decisionsAndSources: taskContext.decisionAndSourceRefs },
      agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId });
    try {
      const response = await fetch(new URL("/agent/v1/updates", agentBridgeEndpoint()), {
        method: "POST", headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ kind: "submission", summary: "Checked the deterministic fixture.", artifactRefs: [],
          checkRefs: ["check:fixture"], evidenceRefs: ["evidence:fixture"], idempotencyKey: `${assignment.attemptId}:complete`,
          selfCheckReport: { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:fixture", evidenceRefs: ["evidence:fixture"] }],
            evidence: [{ requirementIndex: 0, refs: ["evidence:fixture"] }] } }), signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, 202, await response.text());
      appendFileSync(acknowledgementsFile, JSON.stringify({ workItemId: taskContext.workItemId }) + "\n");
      kill("ack-after");
    } finally { agentBridge.revoke(assignment.attemptId); }
    return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Checked fixture." };
  },
});
let runtime;
try {
  runtime = await startSidecar({ dataRoot, workExecutorFactory: factory });
  if (mode === "kill") await createTechnicalSampleProject(runtime);
  const base = `http://127.0.0.1:${runtime.port}`;
  const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };

  const read = async () => (await (await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers })).json()).projection;
  if (mode === "recover") {
    const paused = await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers });
    assert.equal((await paused.json()).active, false, "restart cannot bypass explicit Resume");
  }
  const activated = await fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers, body: "{}" });
  assert.equal(activated.status, 200, await activated.text());
  armed = true;
  const projection = await read();
  const nativeDecision = point.startsWith("decision-");
  const commandContext = nativeDecision ? await (await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers })).json() : undefined;
  const sent = nativeDecision ? await fetchLegacyHumanCommand(dataRoot, `${base}/phase10/projects/${projectId}/commands`, { method: "POST", headers,
    body: JSON.stringify({ projectRevision: commandContext.projectRevision, idempotencyKey: "human-native-kill-request", decision: {
      kind: "projectWork", intent: "Assign my bounded fixture.", reply: "Fixture assigned.", requirements: { desiredOutcome: "Check the fixture.",
        requirements: [{ clientRef: "request", text: "Check the fixture.", priority: "P1", priorityRationale: "Human requested it." }], assumptions: [], openQuestions: [] },
      iteration: { title: "Human fixture", description: "Bounded test." }, features: [{ clientRef: "fixture", kind: "investigation", agentId: "api", action: "work",
        artifactPolicy: "evidenceOnly", title: "Checked fixture", description: "Check the fixture.", requirementRefs: ["request"], acceptanceCriteria: ["Check the fixture."],
        evidenceRequirements: ["Return the fixture evidence."], stopCondition: "Submit the checked evidence and stop." }] } }) })
    : await fetchLegacyHumanCommand(dataRoot, `${base}/phase3/channels/${projection.selectedChannelId}/messages`, { method: "POST", headers,
    body: JSON.stringify({ projectId, expectedVersion: projection.selectedChannelVersion, content: "Check the kill fixture.", idempotencyKey: "human-kill-request",
      humanCommand: { kind: "task", agentIds: ["api"], description: "Check the kill fixture.", task: { kind: "investigation", artifactPolicy: "evidenceOnly",
        acceptanceCriteria: ["Check the fixture."], evidenceRequirements: ["Return the fixture evidence."], stopCondition: "Submit the checked evidence and stop." } } }) });
  assert.equal(sent.status, 202, await sent.text());
  // HTTP acceptance does not mean the asynchronous activation has crossed its execution boundary. Keep the fixture
  // alive for its configured synchronous kill rather than cancelling that work through graceful shutdown first.
  if (mode === "kill") await boundaryReached;
  await runtime.close(); runtime = undefined;
  if (mode === "kill") throw new Error(`Kill boundary not reached: ${point}`);

  const rows = (path) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  const db = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
  try {
    const work = new Map();
    for (const row of db.prepare("SELECT payload FROM domain_events WHERE aggregate_type = 'workItem' ORDER BY global_seq").all()) {
      const { state } = JSON.parse(row.payload); work.set(state.id, state);
    }
    const tasks = [...work.values()].filter((state) => state.executionContract?.humanDirection && !["epic", "feature"].includes(state.kind));
    assert.equal(tasks.length, 1, "one exact command retains one Task after replay");
    assert.equal(subagentProfileId(tasks[0].assignments.at(-1)?.owner.id ?? ""), "api");
    const executions = rows(executionsFile);
    assert.ok(executions.length <= 1, "recovery cannot duplicate an already dispatched external execution");
    for (const acknowledged of rows(acknowledgementsFile)) assert.equal(work.get(acknowledged.workItemId)?.lifecycle, "CLOSED", "acknowledged completion survives hard termination");
    if (tasks[0].lifecycle === "CLOSED") assert.equal(tasks[0].submissions.length, 1, "closure needs one validated submission");
    assert.equal(managerTurns, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM domain_events WHERE aggregate_type = 'manager_attention'").get().count, 0);
    process.stdout.write(JSON.stringify({ point, tasks: tasks.length, executions: executions.length, lifecycle: tasks[0].lifecycle }));
  } finally { db.close(); }
} finally { await runtime?.close(); }
