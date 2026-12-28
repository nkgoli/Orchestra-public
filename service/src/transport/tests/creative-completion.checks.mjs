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
import { buildHttpServer, registerAgentBridgeRoutes } from "../../../dist/transport/index.js";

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
    const server = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated", subject: {
        tenantId: "tenant:local", subjectId: packet.attemptId, method: "agentAttempt" } }) },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      registerRoutes(instance) {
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
  });
}
