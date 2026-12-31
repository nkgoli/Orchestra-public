/** Exercise the installed notification protocol against an isolated HTTP bridge and actual workspace digests. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { measureHarnessRepairs } from "../../../../scripts/harness-repairs.mjs";
import { buildDiagnosticRecord } from "../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { crc32, deflateSync } from "node:zlib";
import { BrowserCheckEvidenceKeeper } from "../../../dist/infrastructure/runtime/browser-check-evidence.js";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { deliverTerminalNotification } from "../../../../integrations/acp/managed-runtime/terminal-notification.mjs";
import { acceptedTerminalReceipt } from "../../../../integrations/acp/runtime-host/terminal-receipt.js";
import { captureSelectedWorkspaceEvidence } from "../../../dist/infrastructure/runtime/workspace-snapshot-evidence.js";
import { ConsultantTaskService, WorkItemService } from "../../../dist/application/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { buildHttpServer, registerAgentBridgeRoutes, registerMcpAgentRoutes } from "../../../dist/transport/index.js";

// A small true-color Chromium-style PNG. Only the chosen columns can change.
function frame(start, end, alpha = false, hidden = 0) {
  function chunk(type, payload) {
    const buf = Buffer.alloc(payload.length + 12);
    buf.writeUInt32BE(payload.length);
    buf.write(type, 4);
    payload.copy(buf, 8);
    buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4);
    return buf;
  }
  const header = Buffer.from([0, 0, 0, 8, 0, 0, 0, 4, 8, alpha ? 6 : 2, 0, 0, 0]);
  const raw = Buffer.alloc(4 * (alpha ? 33 : 25));
  for (let row = 0; row < 4; row++) {
    if (alpha) for (let col = 0; col < 8; col++) {
      const offset = 33 * row + 1 + 4 * col;
      if (col >= start && col < end) raw[offset + 3] = 255;
      else raw[offset] = hidden;
    }
    else raw.fill(220, 25 * row + 1 + 3 * start, 25 * row + 1 + 3 * end);
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** Verify repair and delivery of a checked creative submission. */
export async function verifyContract() {
  await assertContractCase("PM-125: a simulated owner repairs rejected checks from service receipts on the same running Task", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-check-repair-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "output"));
    const digest = bytes => createHash("sha256").update(bytes).digest("hex");
    const tenantId = "tenant:local", projectId = "bench-sample-01234567", taskId = "task:repair", attemptId = "attempt:repair";
    const agentId = "agent:owner", owner = { kind: "agent", id: agentId, agentAttemptId: attemptId };
    const authority = { tenantId, projectId, workspaceId: "workspace:repair", classification: ["internal"],
      aclSnapshotId: "acl:1", retentionPolicyId: "retention:1", actor: { kind: "agent", id: "agent:lead" },
      correlationId: "journey:1", permissions: ["workItem:write", "workItem:assign"] };
    let serial = 0;
    const ids = { nextId: () => "event:" + ++serial };
    const workItems = new WorkItemService({ events: new FakeEventStore(), eventIds: ids,
      clock: { now: () => "2026-08-05T00:00:00.000Z" },
      relationshipAuthorizer: { authorize: async () => ({ status: "authorized", targetTenantId: tenantId,
        targetProjectId: projectId, activeHardEdges: [] }) } });
    const tasks = new ConsultantTaskService({ workItems, digest, uuid: () => "unused",
      projectJira: async () => ({ asOfPosition: "0", truncated: false, items: [] }) });
    const executionContract = { action: "work", artifactPolicy: "projectOutput", acceptanceCriteria: ["The sprite matches its reference."],
      evidenceRequirements: ["Check the saved PNG."], stopCondition: "Submit after checks pass." };
    const brief = "Draw a pixel art sprite.";
    const step = (method, expectedVersion, fields = {}) => workItems[method]({ workItemId: taskId, expectedVersion,
      idempotencyKey: "repair:" + method, idempotencyFingerprint: "repair:" + method + ":1", ...fields }, authority);
    await step("create", 0, { input: { id: taskId, key: "TASK-REPAIR", kind: "implementation", priority: "P1", executionContract,
      titleRef: "title:Sprite", descriptionRef: brief, readyPolicyVersionId: "ready:1", donePolicyVersionId: "done:1", originRef: "manager:1",
      planTask: { planVersionId: "plan:1", planVersionOrdinal: 1, planVersionHash: "sha256:plan:1", taskKey: "TASK-REPAIR", taskId,
        taskHash: "sha256:repair", templateVersion: "manager-jira-v1", requirementSetId: "requirements:1",
        requirementSetVersionId: "requirements:1:v1", requirementSetOrdinal: 1, requirementSetContentHash: "sha256:requirements:1:v1",
        requirementKeys: ["REQ-1"], acceptanceCriterionKeys: ["AC-1"] } } });
    await step("ready", 1);
    await step("assign", 2, { targetOwner: owner, responsibilityAssignmentId: "responsibility:1" });
    const { requestedState: started } = await step("start", 3, { assignmentGeneration: 1 });
    const packet = { agentId, attemptId, executorId: "executor:fixture", task: { workItemId: taskId,
      workItemVersion: started.version, assignmentGeneration: started.assignmentGeneration, scope: { tenantId, projectId, journeyId: "journey:1" },
      outcomeRef: brief, executionContract } };
    const deliveries = [], terminal = [], reasons = [], observations = [], pending = new Map();
    const server = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated", subject: { tenantId, subjectId: attemptId, method: "agentAttempt" } }) },
      requestIds: ids, correlationIds: ids,
      registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {
          executionTask: () => packet, workingSetSession: () => ({ packet, workspaceRoot: root }),
          // Two HTTP callers share the original binding and the same pending submission.
          deliverSubmission(subject, key, fingerprint, deliver) {
            const token = JSON.stringify([subject, key, fingerprint]);
            if (!pending.has(token)) pending.set(token, deliver());
            return pending.get(token);
          },
          update: async (subject, update) => ({ kind: update.kind, workItemId: taskId, attemptId: subject, eventRef: ids.nextId() }),
        }, undefined, tasks, {
          prepareSubmission: async input => { deliveries.push(input); return { revision: "a".repeat(64) }; },
        }, undefined, { snapshot: (workspace, _packet, paths) => captureSelectedWorkspaceEvidence(workspace, paths), digest },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          async record(event) {
            observations.push(event);
            if (observations.length === 1) throw new Error("fixture diagnostic unavailable");
          },
        });
      },
    });
    t.after(() => server.close());
    const notify = fields => deliverTerminalNotification("completion", { summary: "Sprite check", ...fields }, {
      base: "http://127.0.0.1", token: "fixture", previewEvidencePath: join(root, "unused.jsonl"),
      fetchImpl: async (url, options) => {
        const post = () => server.inject({ method: "POST", url: url.pathname, headers: options.headers, payload: options.body });
        const [{ statusCode, body }, duplicate] = await Promise.all([post(), post()]);
        assert.equal(duplicate.statusCode, statusCode);
        assert.equal(duplicate.body, body);
        const receipt = acceptedTerminalReceipt(url.pathname, options.method, Buffer.from(options.body), statusCode, Buffer.from(body));
        if (receipt) terminal.push(receipt);
        return new Response(body, { status: statusCode });
      },
    });
    // This deterministic owner gets only the original brief and each notification's reply.
    // Run the failed check against actual saved bytes before claiming it passed.
    const file = "output/sprite.png", target = frame(1, 3);
    const art = { name: "creative-art", required: true, outcome: "passed", files: [file], details: "Checked the exported PNG at native scale." };
    const inspect = async () => {
      const matches = (await readFile(join(root, file))).equals(target);
      return { files: [file], checks: [art, { name: "reference-bytes", required: true, files: [file],
        outcome: matches ? "passed" : "failed", details: matches ? "Exact sprite bytes match." : "Sprite pixels differ." }] };
    };
    let receipt = await notify({});
    while (receipt.outcome === "needsWork") {
      assert.equal(receipt.kind, "progress");
      assert.ok(reasons.length < 3, "stop if a repair repeats");
      assert.deepEqual([deliveries, terminal], [[], []]);
      const active = await tasks.validate(packet);
      assert.equal(active.lifecycle, "IN_PROGRESS");
      assert.equal(active.assignmentGeneration, started.assignmentGeneration);
      reasons.push(receipt.reasonCode);
      if (receipt.reasonCode === "CREATIVE_CHECKS_INCOMPLETE") {
        assert.match(receipt.guidance, /creative-art/u);
        receipt = await notify({ files: [file], checks: [art] });
      } else if (receipt.reasonCode === "TASK_CHECK_EVIDENCE_MISSING") {
        assert.match(receipt.guidance, /output\/sprite\.png.*creative-art/u);
        await writeFile(join(root, file), frame(0, 0));
        receipt = await notify(await inspect());
      } else {
        assert.equal(receipt.reasonCode, "TASK_CHECKS_INCOMPLETE");
        assert.match(receipt.guidance, /same Task.*rerun failed and affected checks.*resubmit/u);
        assert.match(receipt.guidance, /reference-bytes.*failed/u);
        assert.equal(active.submissions.length, 1);
        assert.equal(active.submissions[0].workReport.checks[1].outcome, "failed");
        await assert.rejects(tasks.validate({ ...packet, attemptId: "attempt:other" }), /BINDING_STALE/u);
        await writeFile(join(root, file), target);
        receipt = await notify(await inspect());
      }
    }
    assert.deepEqual(reasons, ["CREATIVE_CHECKS_INCOMPLETE", "TASK_CHECK_EVIDENCE_MISSING", "TASK_CHECKS_INCOMPLETE"]);
    assert.deepEqual(terminal, [{ kind: "submission", attemptId }]);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].reportedFiles[0].digest, "sha256:" + digest(target));
    const closed = await tasks.settleSubmission(packet);
    assert.equal(closed.lifecycle, "CLOSED");
    assert.deepEqual(closed.submissions.map(item => item.workReport.checks[1].outcome), ["failed", "passed"]);
    assert.deepEqual(observations.map(entry => entry.code), [...reasons.map(() => "TASK_REPAIR_GUIDANCE_ISSUED"),
      "TASK_OWNER_SUBMISSION_ACCEPTED"]);
    assert.equal(new Set(observations.map(entry => entry.runId)).size, 1);
    assert.equal(new Set(observations.map(entry => entry.operationId)).size, 4);
    assert.ok(observations.every(entry => entry.projectId === projectId && entry.attemptId === attemptId &&
      entry.workItemId === taskId && entry.counters.directed === 0));
    const final = closed.submissions.at(-1).workReport;
    assert.equal(observations.at(-1).operationId, "report:" + digest(JSON.stringify([taskId, attemptId,
      final.files.map(file => file.referenceId), final.checks.map(check => check.referenceId)])));
    assert.doesNotMatch(JSON.stringify(observations), /sprite|agent:owner|reference-bytes|output\/|creative-art|details|guidance/u);
    assert.ok(closed.submissions.every(item => item.workReport.taskId === taskId && item.workReport.attemptId === attemptId));
    // Grade the records that would survive the simulated logging outage, using the real log schema.
    const records = observations.slice(1).map((event, i) => {
      const result = buildDiagnosticRecord({ ...event, component: "sidecar", diagnosticId: ids.nextId(),
        observedAt: new Date(1000 + i).toISOString() });
      assert.equal(result.ok, true);
      return result.record;
    });
    const last = closed.submissions.at(-1);
    const repairs = measureHarnessRepairs(records, { projectId, mode: "oneShot", openingMessages: 1,
      receipts: [{ id: taskId, resolution: closed.resolutions.at(-1)?.code, report: last.workReport,
        checkRefs: last.checkRefs, evidenceRefs: last.evidenceRefs }] });
    assert.deepEqual(repairs, { status: "measured", guidance: 2, attempts: 1, corrected: 1,
      failed: 0, intervened: 0, unknown: 0, rate: 1 });
  });

  await assertContractCase("FR-TOOL-004: creative checks return repair guidance before Output and only the corrected report ends the turn", async t => {
    const fixture = await mkdtemp(join(tmpdir(), "orchestra-creative-completion-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    const root = join(fixture, "workspace"), output = join(fixture, "saved-output");
    await Promise.all([mkdir(root), mkdir(output)]);
    await symlink(output, join(root, "output"), "junction");
    const file = "output/sprite.png";
    const executionContract = { action: "work", artifactPolicy: "projectOutput", acceptanceCriteria: [], evidenceRequirements: [] };
    const packet = { agentId: "agent:1", attemptId: "attempt:1", task: {
      workItemId: "task:1", scope: { projectId: "project:1" }, outcomeRef: "Draw a pixel art sprite.", executionContract } };
    const effects = [], terminal = [];
    // Exercise both relay paths with a local fake bound to the same service-issued attempt.
    const component = "3d-creation", id = "bundled:" + component;
    let mcpResult, inherited;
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
          inheritedSceneSources: async current => {
            assert.equal(current, packet);
            if (inherited instanceof Error) throw inherited;
            return inherited;
          },
          snapshot: (workspace, _packet, paths) => captureSelectedWorkspaceEvidence(workspace, paths, output),
          digest: input => createHash("sha256").update(input).digest("hex"),
        }, ...Array(11).fill(undefined), new BrowserCheckEvidenceKeeper({ keep: async () => undefined },
          () => 8, // This preference prevents retention, never comparison.
          async (projectId, attemptId) => projectId === "project:1" && attemptId === "attempt:1" ? output : undefined));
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

    const excess = await submit({ ...report, files: Array.from({ length: 64 }, (_, i) => "output/asset-" + i + ".png") });
    assert.equal(excess.outcome, "needsWork");
    assert.equal(excess.reasonCode, "TASK_REPORT_FILES_LIMIT_EXCEEDED");
    assert.match(excess.guidance, /65 distinct paths.*64 across files.*same Task/u);
    await mkdir(join(output, "folder"));
    const folder = await submit({ ...report, files: ["output/folder"] });
    assert.equal(folder.outcome, "needsWork");
    assert.equal(folder.reasonCode, "TASK_REPORT_PATH_NOT_FILE");
    assert.match(folder.guidance, /individual existing/u);
    const missingFiles = await submit({ ...report, files: ["output/banner.png"] });
    assert.equal(missingFiles.kind, "progress");
    assert.equal(missingFiles.outcome, "needsWork");
    assert.equal(missingFiles.reasonCode, "TASK_REPORT_FILES_MISSING");
    assert.match(missingFiles.guidance, /Missing deliverables .*output\/banner\.png/u);
    assert.match(missingFiles.guidance, /Missing paths and affected checks .*output\/sprite\.png.*creative-art/u);
    assert.ok(missingFiles.guidance.length <= 4096 && missingFiles.guidance.includes("same Task"));
    const uncaptured = await submit(report);
    assert.equal(uncaptured.outcome, "needsWork");
    assert.equal(uncaptured.reasonCode, "TASK_CHECK_EVIDENCE_MISSING");
    assert.match(uncaptured.guidance, /output\/sprite\.png.*creative-art/u);
    const absent = await submit({ checks: [{ ...check, files: Array.from({ length: 15 }, (_, i) => "x".repeat(150) + "/" + "y".repeat(200) + i + ".png") }] });
    assert.ok(absent.guidance.length <= 4096 && absent.guidance.includes("same Task"));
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
    // The installed GLB may precede its original in the submission. It must
    // never replace the verified export or legitimize a different model.
    const model = "output/three-d/" + sceneId + "/model.glb";
    const copy = "output/assets/turtle/model.glb";
    const glb = Buffer.alloc(24);
    glb.write("glTF");
    glb.writeUInt32LE(2, 4);
    glb.writeUInt32LE(glb.length, 8);
    await mkdir(join(output, "assets/turtle"), { recursive: true });
    await writeFile(join(root, model), glb);
    await writeFile(join(root, copy), glb);
    await send({ ...exported, revision: 3, jobId: "00000000-0000-4000-8000-000000000005", files: [
      ...exported.files, { path: model, bytes: glb.length, sha256: createHash("sha256").update(glb).digest("hex") },
    ] }, true);
    const copied = paths => submit({ files: paths, checks: sceneReport.checks.map(check => ({ ...check, files: paths })) });
    assert.match((await copied([copy, path])).guidance, /No matching verified GLB/u);
    const changed = Buffer.from(glb);
    changed[23] = 9;
    await writeFile(join(root, copy), changed);
    assert.match((await copied([copy, model, path])).guidance, /No matching verified GLB/u);
    await writeFile(join(root, copy), glb);
    const missingSource = await copied([copy, model]);
    assert.equal(missingSource.outcome, "needsWork");
    assert.match(missingSource.guidance, /verify the editable \.blend file/u);
    assert.deepEqual([effects, terminal], [[], []]);
    await send({ ...preview, revision: 3, jobId: "00000000-0000-4000-8000-000000000006",
      reviewMetrics: { ...preview.reviewMetrics, quality: { composition: 80, materials: 24, proportions: 66, lighting: 92 } } });
    const flagged = await copied([copy, path, model]);
    assert.equal(flagged.outcome, "needsWork");
    assert.match(flagged.guidance, /materials, proportions/u);
    assert.deepEqual([effects, terminal], [[], []]);
    sceneReport.checks[0].details += " Matte materials and exaggerated proportions match the toy boat reference.";
    const result = await copied([copy, path, model]);
    assert.equal(result.kind, "submission", JSON.stringify(result));
    const verified = effects[1][1].workReport;
    assert.match(verified.checks[0].referenceId, /^scene-mcp:v1:[0-9a-f]{64}$/u);
    assert.match(verified.checks[1].referenceId, /^owner-check:/u);
    assert.deepEqual(terminal, [{ kind: "submission", attemptId: packet.attemptId }]);

    // The consumer must be able to retain its producer's verified turtle alongside
    // a new export, without authorizing a changed image, a different path or a new model.
    effects.length = terminal.length = 0;
    const parentDir = "output/three-d/1298cbaf-f88c-4a6b-a521-bdb2f20993c1";
    await mkdir(join(root, parentDir), { recursive: true });
    const priorFiles = [];
    for (const [name, data] of [["render.png", frame(0, 6)], ["scene.blend", bytes], ["model.glb", glb], ["scene.json", "{}"]]) {
      await writeFile(join(root, parentDir, name), data);
      priorFiles.push({ path: parentDir.slice(7) + "/" + name, digest: "sha256:" + createHash("sha256").update(data).digest("hex"),
        sceneReceipt: "scene-mcp:v1:" + "a".repeat(64) });
    }
    const retained = priorFiles.map(file => "output/" + file.path);
    const combined = [...retained, path, model];
    const producer = { workItemId: "task:parent", submissionId: "submission:parent", revision: "c".repeat(64), files: priorFiles };
    assert.match((await copied(combined)).guidance, /No matching current review/u);
    inherited = producer;
    assert.equal((await copied(retained)).outcome, "needsWork", "a new authoring assignment still needs its own export");
    await writeFile(join(root, retained[0]), frame(1, 7));
    assert.match((await copied(combined)).guidance, /No matching current review/u);
    await writeFile(join(root, retained[0]), frame(0, 6));
    inherited = { ...producer, files: priorFiles.map(file => ({ ...file, sceneReceipt: "owner-check:" + "a".repeat(64) })) };
    assert.match((await copied(combined)).guidance, /No matching current review/u);
    inherited = new Error("PROJECT_OUTPUT_DEPENDENCY_CHANGED");
    assert.match((await copied(combined)).guidance, /No matching current review/u);
    assert.deepEqual([effects, terminal], [[], []]);
    inherited = { sources: [producer] };
    assert.equal((await copied(combined)).kind, "submission");
    const mixed = effects[1][1].workReport;
    assert.deepEqual(mixed.files.map(f => f.path), combined);
    assert.match(mixed.checks[0].referenceId, /^scene-mcp:v1:[0-9a-f]{64}$/u);
    effects.length = terminal.length = 0;
    inherited = { ...producer, revision: "b".repeat(64) };
    assert.equal((await copied(combined)).kind, "submission");
    assert.notEqual(effects[1][1].workReport.checks[0].referenceId, mixed.checks[0].referenceId);
    effects.length = terminal.length = 0;
    packet.attemptId = "attempt:integration";
    packet.task.outcomeRef = "Integrate the existing Blender turtle model.";
    const existing = paths => submit({ files: paths, checks: [...sceneReport.checks,
      { name: "creative-integration", required: true, outcome: "passed", details: "Checked the model at 60 fps in the viewer." }]
      .map(check => ({ ...check, files: paths })) });
    assert.equal((await existing(retained.slice(0, 2))).outcome, "needsWork", "no delivered model");
    assert.equal((await copied(retained)).outcome, "needsWork", "integration still needs an observation");
    assert.deepEqual([effects, terminal], [[], []]);
    const integration = await existing(retained);
    assert.equal(integration.kind, "submission", JSON.stringify(integration));
    assert.match(effects[1][1].workReport.checks[0].referenceId, /^scene-mcp:v1:[0-9a-f]{64}$/u);
    inherited = undefined;
    packet.attemptId = "attempt:1";

    // Run both comparisons before any Output preparation. A clock moves outside the
    // affected area. The control has not changed the visible subject yet.
    effects.length = terminal.length = 0;
    packet.task.outcomeRef = "Build an interactive browser game with moving fish.";
    packet.task.creativeKinds = [];
    packet.task.creativeRequirements = [];
    const app = "output/game.html";
    const pair = ["output/before.png", "output/after.png"];
    await writeFile(join(root, app), "<canvas></canvas>");
    await writeFile(join(root, pair[0]), frame(0, 0));
    await writeFile(join(root, pair[1]), frame(6, 8));
    const game = { files: [app], checks: [
      { name: "visual-layout", files: [app, pair[0]], kind: "browser", outcome: "passed", required: true, details: "Score and fish fit in the viewport." },
      ...["visual-interaction", "visual-motion"].map(name => ({
        name, kind: "browser", files: [app, ...pair], outcome: "passed", required: true,
        details: "After pressing Feed the fish moved to the left edge. region=0,0,4,4",
      })),
    ] };
    const frozen = await submit(game);
    assert.equal(frozen.outcome, "needsWork");
    assert.match(frozen.guidance, /visual-interaction showed no visible change/u);
    assert.match(frozen.guidance, /visual-motion showed no visible change/u);
    const damaged = frame(1, 3);
    damaged[damaged.length - 2] ^= 1;
    await writeFile(join(root, pair[1]), damaged);
    assert.match((await submit(game)).guidance, /could not compare/u);
    assert.deepEqual([effects, terminal], [[], []]);
    await writeFile(join(root, pair[0]), frame(0, 0, true));
    await writeFile(join(root, pair[1]), frame(0, 0, true, 200));
    assert.match((await submit(game)).guidance, /showed no visible change/u, "invisible color changes do not count");
    await writeFile(join(root, pair[1]), frame(1, 3, true)); // Opaque black appears where the image was transparent.
    const played = await submit(game);
    assert.equal(played.kind, "submission", JSON.stringify(played));
    assert.deepEqual(effects.map(([kind]) => kind), ["output", "submit"]);
    assert.deepEqual(terminal, [{ kind: "submission", attemptId: packet.attemptId }]);
  });
}
