/** Exercise the installed notification protocol against an isolated HTTP bridge and actual workspace digests. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { deliverTerminalNotification } from "../../../../integrations/acp/managed-runtime/terminal-notification.mjs";
import { acceptedTerminalReceipt } from "../../../../integrations/acp/runtime-host/terminal-receipt.js";
import { captureSelectedWorkspaceEvidence } from "../../../dist/infrastructure/runtime/workspace-snapshot-evidence.js";
import { buildHttpServer, registerAgentBridgeRoutes, registerMcpAgentRoutes } from "../../../dist/transport/index.js";

/** Verify repair and delivery of a checked creative submission. */
export async function verifyContract() {
  await assertContractCase("FR-TOOL-004: creative checks return repair guidance before Output and only the corrected report ends the turn", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-creative-completion-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "output"));
    const file = "output/sprite.png";
    const executionContract = { action: "work", artifactPolicy: "projectOutput", acceptanceCriteria: [], evidenceRequirements: [] };
    const packet = { agentId: "agent:1", attemptId: "attempt:1", task: {
      workItemId: "task:1", scope: { projectId: "project:1" }, outcomeRef: "Draw a pixel art sprite.", executionContract } };
    const effects = [], terminal = [];
    // Exercise both relay paths with a local fake bound to the same service-issued attempt.
    const component = "3d-creation", id = "bundled:" + component;
    let mcpResult;
    const configuration = async () => ({ projectId: packet.task.scope.projectId,
      configuration: { version: 1, connections: [], bundledServers: [{ id, enabled: true }] } });
    const mcp = {
      configuration, liveConfiguration: configuration,
      execution: async () => ({ projectId: packet.task.scope.projectId, workItemId: packet.task.workItemId,
        attemptId: packet.attemptId, workspaceRoot: root, correlationId: "test" }),
      managed: { start: async () => ({ id, revision: 1, enabled: true, discovery: { name: "3D", capabilities: { tools: true } } }) },
      connections: { request: async () => ({ content: [{ type: "text", text: JSON.stringify(mcpResult) }] }) },
      gateway: { async handle(_request, response, body, input) {
        const result = await input.execute(body.method, body.params, new AbortController().signal);
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(result));
      } },
      desktop: { supervisor: {} },
    };
    const server = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated", subject: {
        tenantId: "tenant:local", subjectId: packet.attemptId, method: "agentAttempt" } }) },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      registerRoutes(instance) {
        registerMcpAgentRoutes(instance, mcp);
        registerAgentBridgeRoutes(instance, {
          executionTask: () => packet,
          workingSetSession: () => ({ packet, workspaceRoot: root }),
          update: async (_subject, update) => ({ kind: update.kind, attemptId: packet.attemptId, eventRef: "event:1" }),
        }, undefined, {
          validate: async () => ({ id: packet.task.workItemId, executionContract }),
          submit: async (_packet, update) => { effects.push(["submit", update]); },
        }, {
          prepareSubmission: async input => { effects.push(["output", input]); return { revision: "a".repeat(64) }; },
        }, undefined, {
          snapshot: (workspace, _packet, paths) => captureSelectedWorkspaceEvidence(workspace, paths),
          digest: input => createHash("sha256").update(input).digest("hex"),
        });
      },
    });
    t.after(() => server.close());
    const submit = fields => deliverTerminalNotification("completion", { summary: "Sprite ready.", ...fields }, {
      base: "http://127.0.0.1", token: "fixture", previewEvidencePath: join(root, "unused.jsonl"),
      fetchImpl: async (url, options) => {
        const { statusCode, body } = await server.inject({ method: "POST", url: url.pathname, headers: options.headers, payload: options.body });
        const receipt = acceptedTerminalReceipt(url.pathname, options.method, Buffer.from(options.body), statusCode, Buffer.from(body));
        if (receipt) terminal.push(receipt);
        return new Response(body, { status: statusCode });
      },
    });
    const check = { name: "creative-art", required: true, outcome: "passed", files: [file],
      details: "Opened the exported PNG at native scale and checked the pixel and its opacity." };
    const report = { files: [file], checks: [check] };
    const missing = await submit({});
    assert.equal(missing.kind, "progress");
    assert.equal(missing.outcome, "needsWork");
    assert.equal(missing.reasonCode, "CREATIVE_CHECKS_INCOMPLETE");
    assert.match(missing.guidance, /creative-art/u);

    await writeFile(join(root, file), "a renamed text file");
    const fake = await submit(report);
    assert.equal(fake.outcome, "needsWork");
    assert.match(fake.guidance, /format|invalid/u);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    await writeFile(join(root, file), png);
    assert.equal((await submit({ ...report, reportOnly: true })).outcome, "needsWork");
    assert.equal((await submit({ ...report, checks: [{ ...check, outcome: "notRun" }] })).outcome, "needsWork");
    assert.deepEqual(effects, [], "no Output prepared and no candidate submitted during repair");
    assert.deepEqual(terminal, [], "repair never ends the owner's turn");

    const corrected = await submit({ ...report, summary: "Checked the repaired sprite." });
    assert.equal(corrected.kind, "submission");
    assert.deepEqual(terminal, [{ kind: "submission", attemptId: packet.attemptId }]);
    assert.deepEqual(effects.map(([kind]) => kind), ["output", "submit"]);
    const bound = effects[1][1].workReport;
    assert.deepEqual(effects[0][1].reportedFiles, bound.files);
    assert.equal(bound.files[0].digest, "sha256:" + createHash("sha256").update(png).digest("hex"));
    assert.deepEqual(bound.checks[0].files, [file]);

    // A plausible owner observation must never substitute for a review and export receipt.
    packet.task.outcomeRef = "Build a 3D boat in Blender. Use the 3D Creation MCP.";
    packet.task.creativeKinds = ["3d"];
    packet.task.creativeRequirements = ["Blender", "3D Creation MCP"].map(tool => ({ tool, mode: "require", scope: "3d" }));
    effects.length = terminal.length = 0;
    const sceneId = "70482113-9a65-4120-8493-bcb980caa116";
    const path = "output/three-d/" + sceneId + "/scene.blend";
    await mkdir(join(root, "output/three-d", sceneId), { recursive: true });
    const bytes = "BLENDER-v410 test boat";
    await writeFile(join(root, path), bytes);
    const files = [path];
    const sceneReport = { files, checks: ["creative-3d", "creative-tools"].map(name => ({
      name, files, required: true, outcome: "passed", details: "Inspected the Blender hull from nine views with the 3D Creation MCP."
    })) };
    const send = async (result, native = false, session = "a", name = "scene_status") => {
      mcpResult = result;
      const url = native ? "/agent/v1/mcp/" + id : "/agent/v1/mcp/live/" + id + "/call";
      const response = await server.inject({ method: "POST", url,
        headers: { authorization: "Bearer fixture", "x-orchestra-mcp-runtime-session": session.repeat(32) },
        payload: { jsonrpc: "2.0", id: "scene", method: "tools/call", ...(native ? {} : { revision: 1, component }),
          params: { name, arguments: { jobId: result.jobId } } } });
      assert.equal(response.statusCode, 200, response.body);
    };
    const image = { path: "output/three-d/" + sceneId + "/review.png", bytes: 90, sha256: "1".repeat(64) };
    const preview = { jobId: "00000000-0000-4000-8000-000000000001", sceneId, revision: 1, mode: "preview",
      views: ["front", "right", "top", "authored"], state: "completed", files: [image],
      reviewMetrics: { triangles: 51, belowGround: false, clipped: false } };
    const exported = { jobId: "00000000-0000-4000-8000-000000000002", sceneId, revision: 2, mode: "export",
      state: "completed", files: [{ path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }] };
    const repair = async () => {
      const res = await submit(sceneReport);
      assert.equal(res.outcome, "needsWork", JSON.stringify(res));
      assert.match(res.guidance, /scene_status/u);
      assert.deepEqual([effects, terminal], [[], []]);
    };
    await repair();
    await send(preview);
    await send(exported, true);
    await repair(); // preview and export on different revisions
    await send({ ...preview, revision: 2 }, false, "b");
    await repair(); // a different runtime session
    await send({ ...preview, revision: 2, reviewMetrics: undefined });
    await repair();
    await send({ ...preview, revision: 2, views: Array(4).fill("front") });
    await repair(); // a repeated view does not count as a multi-view inspection
    await send({ ...preview, revision: 2 });
    packet.attemptId = "attempt:other";
    await repair();
    packet.attemptId = "attempt:1";
    await writeFile(join(root, path), bytes + " changed");
    await repair(); // path matches, bytes do not
    await writeFile(join(root, path), bytes);
    await send({ sceneId, revision: 3 }, true, "a", "scene_update");
    await send(exported);
    await repair(); // re-polling an old job cannot revive an edited revision
    await send({ ...preview, revision: 3, jobId: "00000000-0000-4000-8000-000000000003" });
    await send({ ...exported, revision: 3, jobId: "00000000-0000-4000-8000-000000000004" }, true);
    const result = await submit(sceneReport);
    assert.equal(result.kind, "submission", JSON.stringify(result));
    const verified = effects[1][1].workReport;
    assert.match(verified.checks[0].referenceId, /^scene-mcp:v1:[0-9a-f]{64}$/u);
    assert.match(verified.checks[1].referenceId, /^owner-check:/u);
    assert.deepEqual(terminal, [{ kind: "submission", attemptId: packet.attemptId }]);
  });
}
