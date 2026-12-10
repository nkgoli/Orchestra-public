// ADR-315/UI-172: a diagram the Agent draws reaches the cockpit, the app's read route, the Files view and agents' reads, and the human removes it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCockpitProjection } from "@orchestra/schemas/wire";
import { parseProjectDiagramView } from "@orchestra/schemas/wire/diagram";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { AGENT_BACKEND_PROTOCOL_VERSION } from "../../../../dist/domain/index.js";
import { buildDiagnosticRecord } from "../../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { FakeOperationalDiagnostics, FakeProjectDiagramFactory } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify the composed diagram path from the Agent's tool to the human's views. */
export async function verifyContract() {
  await assertContractCase("UI-172/FR-TOOL-001/UI-157: the Agent's diagram reaches Plan mode, the Files view and agents' reads, and the human removes it", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-diagrams-"));
    let context;
    // A Task's first activation, as the executor receives it.
    const started = [];
    let taskStarted = () => {};
    const taskStart = new Promise(resolve => { taskStarted = resolve; });
    const diagnostics = new FakeOperationalDiagnostics();
    const runtime = await startSidecar({ dataRoot: root, diagnostics, workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Drawn." }) },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`, attemptId: `attempt:${command.workItemId}`,
          executorId: "fixture", fence: 1 }),
        execute: async ({ taskContext, assignment }) => {
          started.push(taskContext);
          taskStarted();
          return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Fixture remains open." };
        },
      };
    } });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id, role: "Engineer", color: "#8f82ff", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-diagrams",
      project: { id: "diagrams", name: "Diagrams", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/diagrams/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    const project = await context.loadProject("diagrams");
    const session = context.managerContextBridge.provision({ projectId: "diagrams", projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:diagram", attemptId: "manager:diagram",
      contextReceiptId: "receipt:diagram", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const agentHeaders = { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" };
    const tool = async (name, args, requestId = `request:${name}:${JSON.stringify(args).length}`) => {
      const response = await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST", headers: agentHeaders,
        body: JSON.stringify({ requestId, arguments: args }) });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    const cockpit = async () => {
      const response = await fetch(`${base}/client/cockpit?projectId=diagrams`, { headers });
      assert.equal(response.status, 200);
      return parseCockpitProjection((await response.json()).projection).workHierarchy;
    };

    // Before any drawing, the cockpit lists none.
    assert.equal((await cockpit()).diagrams, undefined);
    const fixtures = new FakeProjectDiagramFactory();
    const drawn = await tool("diagram_write", { name: "request-flow", expectedRevision: 0, diagram: fixtures.requestFlow() }, "request:draw");
    assert.deepEqual([drawn.status, drawn.cite, drawn.diagram.revision], ["recorded", "Diagrams/request-flow", 1]);
    await tool("diagram_write", { name: "ideas", expectedRevision: 0, diagram: fixtures.productIdeasMap() }, "request:ideas");
    // A mind map sent without its edges is refused with its code and how to connect it; nothing is drawn.
    const unattached = await fetch(new URL("/agent/v1/manager/diagram_write", context.agentBridgeEndpoint()), { method: "POST", headers: agentHeaders,
      body: JSON.stringify({ requestId: "request:unattached", arguments: { name: "unattached", expectedRevision: 0, diagram: { ...fixtures.productIdeasMap(), edges: [] } } }) });
    const unattachedBody = await unattached.json();
    assert.deepEqual([unattached.status, unattachedBody.status, unattachedBody.code], [400, "rejected", "DIAGRAM_MINDMAP_NOT_A_TREE"]);
    assert.match(unattachedBody.instruction, /every other node needs exactly one edge into it, \{"from": its parent's id, "to": its own id\}/u);
    // The Agent's project overview names both designs and how to build from them.
    const overview = await tool("get_project_context", {});
    assert.deepEqual(overview.diagrams.map(({ cite, kind, revision }) => [cite, kind, revision]).sort(), [["Diagrams/ideas", "mindmap", 1], ["Diagrams/request-flow", "flowchart", 1]]);
    assert.match(overview.diagramGuidance, /cite Diagrams\/<name> and the relevant nodes/u);
    // ADR-316: the same overview counts the project's artifacts by type and names the newest, with how to read them.
    assert.deepEqual(overview.artifacts.counts, { input: 0, design: 2, research: 0, asset: 0, deliverable: 0, evidence: 0 });
    assert.deepEqual(overview.artifacts.newest.map(({ cite, type }) => [cite, type]).sort(),
      [["Artifacts/diagram:ideas", "design"], ["Artifacts/diagram:request-flow", "design"]]);
    assert.match(overview.artifacts.guidance, /artifact_list[\s\S]*artifact_read[\s\S]*Artifacts\/<id>/u);

    // Plan mode lists them newest first, through the cockpit's wire contract.
    const listed = (await cockpit()).diagrams;
    assert.deepEqual(listed.map(({ name, kind, title, revision, savedBy }) => [name, kind, title, revision, savedBy]),
      [["ideas", "mindmap", "Product ideas", 1, "agent"], ["request-flow", "flowchart", "How a plan edit reaches the Agent", 1, "agent"]]);
    // The app reads one to draw it, at its latest or an earlier revision.
    const read = await fetch(`${base}/projects/diagrams/diagrams/request-flow`, { headers });
    assert.equal(read.status, 200);
    const view = parseProjectDiagramView((await read.json()).diagram);
    assert.deepEqual(view.nodes.find(({ id }) => id === "client")?.ref, { path: "app/src/client/plan-review.ts", line: 40 });
    await tool("diagram_write", { name: "request-flow", expectedRevision: 1, diagram: fixtures.requestFlow({ title: "Plan edits, v2" }) }, "request:v2");
    assert.equal(parseProjectDiagramView((await (await fetch(`${base}/projects/diagrams/diagrams/request-flow`, { headers })).json()).diagram).title, "Plan edits, v2");
    const earlier = parseProjectDiagramView((await (await fetch(`${base}/projects/diagrams/diagrams/request-flow?revision=1`, { headers })).json()).diagram);
    assert.equal(earlier.title, "How a plan edit reaches the Agent");
    // Both reads name the saved revisions, newest first, so the app can open an earlier one.
    const latestHistory = parseProjectDiagramView((await (await fetch(`${base}/projects/diagrams/diagrams/request-flow`, { headers })).json()).diagram).history;
    assert.deepEqual(latestHistory?.map(({ revision, title, savedBy }) => [revision, title, savedBy]),
      [[2, "Plan edits, v2", "agent"], [1, "How a plan edit reaches the Agent", "agent"]]);
    assert.deepEqual(earlier.history, latestHistory);
    assert.equal((await fetch(`${base}/projects/diagrams/diagrams/nothing`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/projects/diagrams/diagrams/request-flow`)).status, 401);

    // ADR-316 step 2: the Code tab's Designs folder lists them as Design artifacts, each read as its outline; Plan mode draws it.
    const folder = await (await fetch(`${base}/projects/diagrams/artifacts?type=design`, { headers })).json();
    assert.deepEqual(folder.artifacts.map(({ id, version, savedBy }) => [id, version, savedBy]).sort(),
      [["diagram:ideas", 1, "agent"], ["diagram:request-flow", 2, "agent"]]);
    assert.equal(folder.counts.design, 2);
    const file = await (await fetch(`${base}/projects/diagrams/artifacts/read?id=diagram:request-flow`, { headers })).json();
    assert.equal(file.artifact.title, "Plan edits, v2");
    assert.match(file.outline, /^Diagrams\/request-flow, revision 2: .*"Plan edits, v2"/u);

    // Agents read the same diagram through their bridge, citing it as Diagrams/<name>.
    const bridged = await fetch(new URL("/agent/v1/diagrams/read", context.agentBridgeEndpoint()), { method: "POST", headers: agentHeaders,
      body: JSON.stringify({ name: "ideas" }) });
    assert.equal(bridged.status, 200, await bridged.clone().text());
    const bridgedBody = await bridged.json();
    assert.deepEqual([bridgedBody.cite, bridgedBody.outline.split("\n").slice(0, 3)],
      ["Diagrams/ideas", ['Diagrams/ideas, revision 1: Mind map "Product ideas".', "Topic: Product ideas", "- Personal"]]);

    // ADR-316: the Agent finds the same designs in its artifact catalog, and reads an earlier revision through its bridge.
    const bridge = async (path, body) => {
      const response = await fetch(new URL(path, context.agentBridgeEndpoint()), { method: "POST", headers: agentHeaders, body: JSON.stringify(body) });
      assert.equal(response.status, 200, `${path} ${await response.clone().text()}`);
      return response.json();
    };
    const designs = await bridge("/agent/v1/artifacts/list", { type: "design" });
    assert.deepEqual(designs.artifacts.map(({ id, type, version, savedBy }) => [id, type, version, savedBy]).sort(),
      [["diagram:ideas", "design", 1, "agent"], ["diagram:request-flow", "design", 2, "agent"]]);
    assert.equal(designs.counts.design, 2);
    const firstFlow = await bridge("/agent/v1/artifacts/read", { id: "diagram:request-flow", version: 1 });
    assert.deepEqual([firstFlow.artifact.version, firstFlow.artifact.title, firstFlow.outline.split("\n")[0]],
      [1, "How a plan edit reaches the Agent", 'Diagrams/request-flow, revision 1: Flowchart "How a plan edit reaches the Agent".']);

    // DIAGNOSTICS.md: a diagram the tool refused is logged with its reason, and its card says why; no argument value is kept.
    const runtimeEvent = (eventId, sequence, details) => ({ schemaVersion: AGENT_BACKEND_PROTOCOL_VERSION, eventId, backendId: "acp-runtime",
      sessionId: "session:lead", sequence, observedAt: new Date().toISOString(),
      binding: { tenantId: "local", projectId: "diagrams", taskId: "manager:turn", attemptId: "manager:diagram", workReceiptId: "receipt:diagram" },
      receipt: { contextReceiptId: "receipt:diagram", correlationId: "correlation:diagram", causationId: "cause:diagram" }, ...details });
    const refusal = { reasonCode: "TOOL_ARGUMENT_TOO_BIG", field: "diagram.nodes", issues: 2 };
    await context.agentPublicActivity.observe({ logicalAgentId: "lead", event: runtimeEvent("tool:start", 1, { type: "ToolStarted", inputId: "input:1",
      toolCallId: "call:1", toolName: "mcp__orchestra__diagram_write", toolCategory: "other" }) });
    await context.agentPublicActivity.observe({ logicalAgentId: "lead", event: runtimeEvent("tool:end", 2, { type: "ToolCompleted", inputId: "input:1",
      toolCallId: "call:1", outcome: "failed", artifactRefs: [], failure: refusal }) });
    const logged = diagnostics.records.filter(({ code }) => code === "AGENT_TOOL_CALL_FAILED");
    assert.deepEqual(logged.map(({ severity, subsystem, outcome, reasonCode, stage, projectId, workItemId, attemptId, correlationId, counters }) =>
      ({ severity, subsystem, outcome, reasonCode, stage, projectId, workItemId, attemptId, correlationId, counters })), [{ severity: "warning",
      subsystem: "toolGateway", outcome: "refused", reasonCode: "TOOL_ARGUMENT_TOO_BIG", stage: "orchestra.diagram_write:diagram.nodes",
      projectId: "diagrams", workItemId: "manager:turn", attemptId: "manager:diagram", correlationId: "correlation:diagram", counters: { issues: 2 } }]);
    // The log file admits it as it is.
    for (const { diagnosticId: _id, ...event } of logged) {
      assert.equal(buildDiagnosticRecord({ ...event, component: "sidecar", observedAt: "2026-09-29T00:00:00.000Z", diagnosticId: "diagnostic:fixture" }).ok, true);
    }
    const activity = async () => {
      const response = await fetch(`${base}/client/cockpit?projectId=diagrams`, { headers });
      return (await response.json()).projection.agentActivity.agents.find(({ agent }) => agent.id === "lead");
    };
    const card = (await activity()).liveStream.find(({ kind }) => kind === "toolActivity");
    assert.deepEqual([card.status, card.toolName, card.toolFailure], ["failed", "diagram_write", refusal]);

    // A Task the Agent files citing diagrams carries their outlines from its first activation; a cited diagram that does not exist adds nothing.
    const delegated = await tool("delegate_work", { title: "Personal ideas", objective: "Build the Personal branch of the release ideas",
      assignments: [{ ref: "personal", profileId: "worker", title: "Build the Personal ideas", kind: "implementation", artifactPolicy: "workspaceChanges",
        instructions: "Build the Personal branch of Diagrams/ideas, starting with automated task creation. Diagrams/missing is not drawn yet.",
        acceptanceCriteria: ["Each plan edit follows Diagrams/request-flow"], evidenceRequirements: ["Show the checks"] }] }, "request:delegate");
    assert.ok(delegated.requestId, JSON.stringify(delegated));
    await taskStart;
    assert.deepEqual(started[0].diagrams.map(({ cite, revision }) => [cite, revision]), [["Diagrams/ideas", 1], ["Diagrams/request-flow", 2]]);
    assert.deepEqual(started[0].diagrams[0].outline.split("\n").slice(0, 3), ['Diagrams/ideas, revision 1: Mind map "Product ideas".', "Topic: Product ideas", "- Personal"]);

    // The human removes one at the revision seen; a stale removal is refused and changes nothing.
    const stale = await fetch(`${base}/projects/diagrams/diagrams/request-flow/remove`, { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 1, idempotencyKey: "remove:stale" }) });
    assert.deepEqual([stale.status, (await stale.json()).code], [409, "DIAGRAM_REVISION_CONFLICT"]);
    const removed = await fetch(`${base}/projects/diagrams/diagrams/request-flow/remove`, { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 2, idempotencyKey: "remove:seen" }) });
    assert.deepEqual([removed.status, await removed.json()], [202, { accepted: true, revision: 3 }]);
    assert.deepEqual((await cockpit()).diagrams.map(({ name }) => name), ["ideas"]);
    assert.deepEqual((await tool("diagram_list", {})).diagrams.map(({ name }) => name), ["ideas"]);
    assert.equal((await fetch(`${base}/projects/diagrams/diagrams/request-flow`, { headers })).status, 404);
  });
}
