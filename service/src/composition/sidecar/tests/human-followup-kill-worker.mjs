import { fetchLegacyHumanCommand } from "./legacy-human-command-fixture.mjs";
// PM-134/NFR-REL-001: terminate only this fixture at exact follow-up boundaries.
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
const requestFile = join(dataRoot, "followup-request.json");
const effectsFile = join(dataRoot, "followup-effects.jsonl");
let armed = false, managerTurns = 0;
let seeded;
const seedDone = new Promise((resolve) => { seeded = resolve; });

const effects = () => existsSync(effectsFile) ? readFileSync(effectsFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];

const kill = (boundary) => {
  if (mode !== "kill" || !armed || point !== boundary) return;
  writeFileSync(join(dataRoot, "killed-at.txt"), boundary);
  process.kill(process.pid, "SIGKILL");
  throw new Error("Hard termination did not occur");
};
for (const method of ["append", "appendWithPreconditions"]) {
  const original = SqliteEventStore.prototype[method];
  SqliteEventStore.prototype[method] = async function (request, ...rest) {
    const result = await original.call(this, request, ...rest);
    if (result.status !== "appended") return result;
    const payload = request.event.payload;
    const message = payload.message ?? payload.checkpoint?.messages?.at(-1);
    if (payload.snapshot?.command?.commandKind === "humanProjectDecision" && payload.snapshot.status === "accepted") kill("journal-after");
    if (message?.humanDecisionRef) kill("intent-after");
    if (message?.managerConsultantResponses?.length) kill("response-after");
    if (payload.receipt?.action === "consultantResponse" && payload.receipt.decisionAuthority === "human") kill("receipt-after");
    if (payload.settlement?.status === "delivered") kill("delivery-after");
    return result;
  };
}

const factory = async ({ agentBridge, agentBridgeEndpoint }) => ({
  managerTurns: {
    // Records any forbidden Manager activation during the human follow-up.
    async decide() { managerTurns++; return { kind: "conversation", reply: "Unexpected Manager turn." }; },
  },

  // Issues the original Task assignment used by the follow-up fixture.
  async assign(input) { return { agentId: input.targetAgentId, lineageId: `lineage:${input.workItemId}`,
    attemptId: `attempt:${input.workItemId}`, executorId: "executor:followup-fixture", fence: 1 }; },
  // Seeds a blocked update so the human has one exact follow-up target.
  async execute({ assignment, taskContext }) {
    const session = await agentBridge.provision({ task: taskContext,
      resolved: { objective: taskContext.outcomeRef, requirements: taskContext.requirementRefs,
        acceptanceCriteria: taskContext.acceptanceCriteriaRefs, decisionsAndSources: taskContext.decisionAndSourceRefs },
      agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId });
    try {
      const response = await fetch(new URL("/agent/v1/updates", agentBridgeEndpoint()), { method: "POST",
        headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ kind: "blocked", summary: "@manager The human must supply the constraint.", artifactRefs: [], checkRefs: [],
          evidenceRefs: [], idempotencyKey: `${assignment.attemptId}:blocked` }), signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 202, await response.text());
    } finally { agentBridge.revoke(assignment.attemptId); seeded(); }
    return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Awaiting the human." };
  },

  // Applies the human response once using its persisted source identity.
  async continue(input) {
    kill("effect-before");
    const key = `${input.sourceMessageId}:${input.clientRef}`;
    // The continuation port's persisted source identity makes repeated delivery safe.
    if (!effects().some((entry) => entry.key === key)) appendFileSync(effectsFile, JSON.stringify({ key, workItemId: input.workItemId,
      agentId: input.targetAgentId, expectedVersion: input.expectedVersion, content: input.content }) + "\n");
    kill("effect-after");
  },
});
let runtime;
try {
  runtime = await startSidecar({ dataRoot, workExecutorFactory: factory });
  if (mode === "kill") await createTechnicalSampleProject(runtime);
  const base = `http://127.0.0.1:${runtime.port}`;
  const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };

  const context = async () => (await fetch(`${base}/phase10/projects/${projectId}/commands`, { headers })).json();
  if (mode === "recover") assert.equal((await context()).active, false, "replay retains the explicit Resume boundary");
  const activated = await fetch(`${base}/projects/${projectId}/activate`, { method: "POST", headers, body: "{}" });
  assert.equal(activated.status, 200, await activated.text());
  if (mode === "kill") {
    const { projection } = await (await fetch(`${base}/client/cockpit?projectId=${projectId}`, { headers })).json();
    const posted = await fetchLegacyHumanCommand(dataRoot, `${base}/phase3/channels/${projection.selectedChannelId}/messages`, { method: "POST", headers,
      body: JSON.stringify({ projectId, expectedVersion: projection.selectedChannelVersion, content: "Wait for my constraint.", idempotencyKey: "followup-seed",
        humanCommand: { kind: "task", agentIds: ["api"], description: "Wait for my constraint.", task: { kind: "investigation", artifactPolicy: "evidenceOnly",
          acceptanceCriteria: ["Use the supplied constraint."], evidenceRequirements: ["Return checked evidence."], stopCondition: "Ask the human for the constraint, then stop." } } }) });
    assert.equal(posted.status, 202, await posted.text());
    await seedDone;
    const current = await context();
    const task = current.followupTargets.find(({ agentId }) => agentId === "api").tasks[0];
    writeFileSync(requestFile, JSON.stringify({ projectRevision: current.projectRevision, idempotencyKey: "exact-human-followup",
      decision: { kind: "conversation", reply: "Use the narrow constraint and continue this Task.", consultantResponses: [{ clientRef: "followup", agentId: "api",
        workItemId: task.workItemId, expectedVersion: task.expectedVersion }] } }));
  }
  armed = true;
  const request = JSON.parse(readFileSync(requestFile, "utf8"));
  const sent = await fetch(`${base}/phase10/projects/${projectId}/commands`, { method: "POST", headers, body: JSON.stringify(request) });
  assert.equal(sent.status, 202, await sent.clone().text());
  assert.ok((await sent.json()).receipts.every(({ status }) => status === "committed"));
  await runtime.close(); runtime = undefined;
  if (mode === "kill") throw new Error(`Kill boundary not reached: ${point}`);
  assert.equal(effects().length, 1, "the exact follow-up has one externally observed effect");
  assert.equal(effects()[0].workItemId, request.decision.consultantResponses[0].workItemId);
  assert.equal(subagentProfileId(effects()[0].agentId), "api");
  const db = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
  try {
    const work = new Map();
    for (const row of db.prepare("SELECT payload FROM domain_events WHERE aggregate_type = 'workItem' ORDER BY global_seq").all()) {
      const { state } = JSON.parse(row.payload); work.set(state.id, state);
    }
    const tasks = [...work.values()].filter((state) => !["epic", "feature"].includes(state.kind));
    assert.equal(tasks.length, 1, "follow-up never creates a replacement Task");
    assert.equal(tasks[0].lifecycle, "IN_PROGRESS");
    assert.equal(tasks[0].version, request.decision.consultantResponses[0].expectedVersion);
    assert.equal(tasks[0].submissions.length, 0);
    assert.equal(managerTurns, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM domain_events WHERE aggregate_type = 'manager_attention'").get().count, 0);
    process.stdout.write(JSON.stringify({ point, effects: effects().length, tasks: tasks.length }));
  } finally { db.close(); }
} finally { await runtime?.close(); }
