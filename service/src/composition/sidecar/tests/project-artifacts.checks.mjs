// ADR-316/UI-173: in a real Agent turn the artifact catalog lists the Input the human sent and a report the Agent saves, typed by origin, and reads both through the bridge.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify the composed catalog from the stores that keep each artifact to the Agent's reads. */
export async function verifyContract() {
  await assertContractCase("P10REPORTLINKS-01/UI-173/FR-ART-001/MEM-101/NFR-SEC-001: the catalog reads current report links through the authorized project and hides drafts and retired reports", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-artifacts-"));
    let draftAttachmentId = "attachment:unset";
    const turn = Promise.withResolvers();
    void turn.promise.catch(() => undefined); // the turn can fail before the posting response arrives
    const runtime = await startSidecar({ dataRoot: root, workExecutorFactory: async ({ managerContextBridge, agentBridgeEndpoint, loadProject }) => ({
      managerTurns: {
        prepare: async () => {},
        /** Reads and writes as the Agent does in its turn, through a session bound to that turn. */
        decide: async input => {
          let session;
          try {
            const project = await loadProject(input.projectId);
            session = managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
              runtimeKind: "codex-cli" });
            await managerContextBridge.activate(session.subjectId, { sourceMessageId: input.sourceMessageId, attemptId: "artifacts-turn",
              contextReceiptId: input.contextReceiptId, contextReceiptHash: input.contextReceiptHash, inputAttachments: [] });
            const headers = { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" };
            const bridge = async (path, body) => {
              const response = await fetch(`${agentBridgeEndpoint()}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
              assert.ok(response.status < 300, `${path} ${response.status} ${await response.clone().text()}`);
              return response.json();
            };
            const overview = JSON.parse(input.preparedMcpOverview).artifacts;
            const inputs = await bridge("/agent/v1/artifacts/list", { type: "input" });
            const brief = await bridge("/agent/v1/artifacts/read", { id: inputs.artifacts[0].id });
            // A file uploaded to a draft and never sent was never given to the project: the Agent can neither list nor read it.
            const draftRead = await fetch(`${agentBridgeEndpoint()}/agent/v1/artifacts/read`, { method: "POST", headers,
              body: JSON.stringify({ id: `input:${draftAttachmentId.slice("attachment:".length)}` }) });
            await bridge("/agent/v1/memory", { key: "rental-market-report", content: "# Rental market\nWeekend demand doubles in summer.",
              idempotencyKey: "memory:rental-market" });
            const research = await bridge("/agent/v1/artifacts/list", { type: "research" });
            const report = await bridge("/agent/v1/artifacts/read", { id: research.artifacts[0].id });
            turn.resolve({ overview, inputs, brief, research, report, draftStatus: draftRead.status });
          } catch (error) { turn.reject(error); throw error; }
          finally { if (session !== undefined) managerContextBridge.revoke(session.subjectId); }
          return { kind: "conversation", reply: "I read the brief and saved the market research." };
        },
      },
      assign: async () => { throw new Error("This case files no Tasks"); },
      execute: async () => { throw new Error("This case files no Tasks"); },
    }) });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-artifacts",
      project: { id: "artifacts", name: "Artifacts", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1 } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const staffed = await fetch(`${base}/projects/artifacts/team`, { method: "PUT", headers, body: JSON.stringify({ expectedProjectRevision: 1, expectedVersion: 2,
      idempotencyKey: "project-artifacts-team", team: { manager: { id: "lead", name: "Lead", role: "Project Manager", color: "#f58f86", runtimeKind: "codex-cli" },
        consultants: [] } }) });
    assert.equal(staffed.status, 200, await staffed.clone().text());
    // The human attaches a brief to a message; the Agent's turn starts from that message.
    const uploaded = await fetch(`${base}/projects/artifacts/chat-attachments`, { method: "POST", headers: { "content-type": "application/octet-stream",
      "x-orchestra-session": runtime.sessionToken, "x-orchestra-file-name": encodeURIComponent("brief.txt"), "x-orchestra-idempotency-key": "artifacts-brief",
      "x-orchestra-declared-media-type": "text/plain" }, body: Buffer.from("Build a rental app for weekend trips.", "utf8") });
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    const attachment = (await uploaded.json()).attachment;
    const draft = await fetch(`${base}/projects/artifacts/chat-attachments`, { method: "POST", headers: { "content-type": "application/octet-stream",
      "x-orchestra-session": runtime.sessionToken, "x-orchestra-file-name": encodeURIComponent("draft.txt"), "x-orchestra-idempotency-key": "artifacts-draft",
      "x-orchestra-declared-media-type": "text/plain" }, body: Buffer.from("Not for the Agent.", "utf8") });
    assert.equal(draft.status, 201, await draft.clone().text());
    draftAttachmentId = (await draft.json()).attachment.attachmentId;
    const cockpit = (await (await fetch(`${base}/client/cockpit?projectId=artifacts`, { headers })).json()).projection;
    const posted = await fetch(`${base}/phase3/channels/${cockpit.selectedChannelId}/messages`, { method: "POST", headers, body: JSON.stringify({
      projectId: "artifacts", expectedVersion: cockpit.selectedChannelVersion, content: "Here is the brief.", attachmentIds: [attachment.attachmentId],
      idempotencyKey: "artifacts-message" }) });
    assert.equal(posted.status, 202, await posted.clone().text());
    const { overview, inputs, brief, research, report, draftStatus } = await turn.promise;

    // The overview the Agent starts its turn with counts the Input and names it.
    const inputId = `input:${attachment.attachmentId.slice("attachment:".length)}`;
    assert.deepEqual(overview.counts, { input: 1, design: 0, research: 0, asset: 0, deliverable: 0, evidence: 0 });
    assert.deepEqual(overview.newest, [{ cite: `Artifacts/${inputId}`, type: "input", title: "brief.txt" }]);
    // The attachment is an Input, described from its own record and read as its text.
    assert.deepEqual(inputs.artifacts.map(({ id, type, title, mediaType, byteLength, sha256, savedBy, attachmentId }) =>
      ({ id, type, title, mediaType, byteLength, sha256, savedBy, attachmentId })),
      [{ id: inputId, type: "input", title: "brief.txt", mediaType: "text/plain", byteLength: attachment.byteLength,
        sha256: attachment.contentDigest.slice("sha256:".length), savedBy: "human", attachmentId: attachment.attachmentId }]);
    assert.equal(brief.content, "Build a rental app for weekend trips.");
    assert.equal(draftStatus, 404);
    // The report the Agent saved is Research, titled by its first line, and reads back as the Agent wrote it.
    assert.deepEqual(research.artifacts.map(({ type, title, mediaType, savedBy, cite }) => [type, title, mediaType, savedBy, cite.startsWith("Artifacts/report:")]),
      [["research", "Rental market", "text/markdown", "agent", true]]);
    assert.deepEqual(research.counts, { input: 1, design: 0, research: 1, asset: 0, deliverable: 0, evidence: 0 });
    assert.equal(report.content, "# Rental market\nWeekend demand doubles in summer.");

    // A report filename is an alias for its current project record, never an arbitrary local file read.
    const digest = createHash("sha256").update(report.content, "utf8").digest("hex");
    assert.equal(report.artifact.sha256, digest);
    const alias = `report-file:${digest}`;
    const readUrl = (projectId, id = alias, extra = {}) => `${base}/projects/${projectId}/artifacts/read?${new URLSearchParams({ id, ...extra })}`;
    const humanRead = await fetch(readUrl("artifacts"), { headers });
    assert.equal(humanRead.status, 200, await humanRead.clone().text());
    assert.equal(humanRead.headers.get("cache-control"), "no-store");
    assert.deepEqual(await humanRead.json(), report, "the filename alias returns canonical report:<recordId> metadata, digest and Markdown");
    assert.equal(report.artifact.id.startsWith("report:memory:"), true);
    assert.equal(report.artifact.cite, `Artifacts/${report.artifact.id}`);
    const canonical = await fetch(readUrl("artifacts", report.artifact.id), { headers });
    assert.equal(canonical.status, 200);
    assert.deepEqual(await canonical.json(), report);

    // A filename grants no session, tenant or project authority; another registered project cannot read it.
    assert.equal((await fetch(readUrl("artifacts"))).status, 401);
    assert.equal((await fetch(readUrl("artifacts"), { headers: { "x-orchestra-session": "another-tenant-session" } })).status, 401);
    assert.equal((await fetch(readUrl("missing-project"), { headers })).status, 404);
    const registry = (await (await fetch(`${base}/projects`, { headers })).json()).registry;
    const otherProject = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: registry.version,
      idempotencyKey: "project-artifacts-other", project: { id: "artifacts-other", name: "Other artifacts", organization: "Local",
        environment: "Development", dataClassification: "local", definitionSchemaVersion: 1 } }) });
    assert.equal(otherProject.status, 201, await otherProject.clone().text());
    assert.equal((await fetch(readUrl("artifacts-other"), { headers })).status, 404);
    assert.equal((await fetch(readUrl("artifacts", `report-file:${"0".repeat(64)}`), { headers })).status, 404);

    // The read alias admits only a lowercase digest; no local path, earlier version or media endpoint bypass is added.
    for (const id of [`report-file:${digest.toUpperCase()}`, `report-file:${digest}.md`, `Reports/${digest}.md`,
      `report-file:../${digest}`, `report-file:${digest.slice(1)}`]) {
      assert.equal((await fetch(readUrl("artifacts", id), { headers })).status, 400, id);
    }
    assert.equal((await fetch(readUrl("artifacts", alias, { path: `Reports/${digest}.md` }), { headers })).status, 400);
    assert.equal((await fetch(readUrl("artifacts", alias, { version: String(report.artifact.version) }), { headers })).status, 400);
    assert.equal((await fetch(`${base}/projects/artifacts/artifacts/media?${new URLSearchParams({ id: alias })}`, { headers })).status, 400);
    assert.equal((await fetch(`${base}/projects/artifacts/artifacts?${new URLSearchParams({ after: alias })}`, { headers })).status, 400);

    // Retiring the memory head closes the filename link too, even though its original report bytes remain saved.
    const recordId = report.artifact.id.slice("report:".length);
    for (const verb of ["supersede", "tombstone"]) {
      const previewResponse = await fetch(`${base}/phase3/memory/${recordId}/curation/preview`, { method: "POST", headers,
        body: JSON.stringify({ projectId: "artifacts", verb }) });
      assert.equal(previewResponse.status, 200, await previewResponse.clone().text());
      const { preview } = await previewResponse.json();
      assert.equal(preview.permitted, true);
      const retired = await fetch(`${base}/phase3/memory/${recordId}/curation`, { method: "POST", headers,
        body: JSON.stringify({ projectId: "artifacts", verb, expectedHeadVersion: preview.atVersion,
          previewToken: preview.previewToken, idempotencyKey: `artifacts-report-${verb}` }) });
      assert.equal(retired.status, 200, await retired.clone().text());
      assert.equal((await fetch(readUrl("artifacts"), { headers })).status, 404, `${verb} report alias is unavailable`);
      assert.equal((await fetch(readUrl("artifacts", report.artifact.id), { headers })).status, 404);
      assert.equal((await fetch(readUrl("artifacts", alias, { version: String(report.artifact.version) }), { headers })).status, 400);
    }
  });

  await assertContractCase("UI-163/UI-173/FR-ART-001: a Task that cites the human's image by its artifact path receives it when it starts, on a later turn too; a cite of no Input is refused", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-task-inputs-"));
    const files = {};
    const firstTurn = Promise.withResolvers();
    const laterTurn = Promise.withResolvers();
    void laterTurn.promise.catch(() => undefined);
    const taskStart = Promise.withResolvers();
    const started = [];
    let turns = 0;
    const runtime = await startSidecar({ dataRoot: root, workExecutorFactory: async ({ managerContextBridge, agentBridgeEndpoint, loadProject }) => ({
      managerTurns: {
        prepare: async () => {},
        decide: async input => {
          // The first turn answers the screenshot; the Agent files the work on a later turn, which carries only the note.
          if (turns++ === 0) { firstTurn.resolve(); return { kind: "conversation", reply: "Got the screenshot." }; }
          let session;
          try {
            const project = await loadProject(input.projectId);
            session = managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
              runtimeKind: "codex-cli" });
            await managerContextBridge.activate(session.subjectId, { sourceMessageId: input.sourceMessageId, attemptId: "task-inputs-turn",
              contextReceiptId: input.contextReceiptId, contextReceiptHash: input.contextReceiptHash, inputAttachments: [files.note] });
            const headers = { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" };
            const tool = async (name, args, requestId) => {
              const response = await fetch(`${agentBridgeEndpoint()}/agent/v1/manager/${name}`, { method: "POST", headers,
                body: JSON.stringify({ requestId, arguments: args }) });
              return { status: response.status, body: await response.json() };
            };
            const assignment = (instructions, extra = {}) => ({ ref: "login", profileId: "worker", title: "Build the login screen", kind: "implementation",
              artifactPolicy: "workspaceChanges", instructions, acceptanceCriteria: ["The screen matches the screenshot"], evidenceRequirements: ["Show the checks"], ...extra });
            const delegation = (instructions, extra) => ({ title: "Login screen", objective: "Build the login screen", assignments: [assignment(instructions, extra)] });
            const cite = `Artifacts/input:${files.screenshot.attachmentId.slice("attachment:".length)}`;
            const unknown = await tool("delegate_work", delegation(`Build the login screen.\n- Match Artifacts/input:${"0".repeat(64)}`), "request:unknown");
            const outside = await tool("delegate_work", delegation("Build the login screen.\n- Match the screenshot",
              { attachmentIds: [files.screenshot.attachmentId] }), "request:outside");
            const filed = await tool("delegate_work", delegation(`Build the login screen.\n- Lay it out as ${cite} shows`,
              { attachmentIds: [files.note.attachmentId] }), "request:filed");
            laterTurn.resolve({ unknown, outside, filed });
          } catch (error) { laterTurn.reject(error); throw error; }
          finally { if (session !== undefined) managerContextBridge.revoke(session.subjectId); }
          return { kind: "conversation", reply: "Filed the login screen." };
        },
      },
      assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`, attemptId: `attempt:${command.workItemId}`,
        executorId: "fixture", fence: 1 }),
      execute: async ({ taskContext, assignment }) => {
        started.push(taskContext);
        taskStart.resolve();
        return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Fixture remains open." };
      },
    }) });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = (id, role) => ({ id, name: id, role, color: "#8f82ff", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-task-inputs",
      project: { id: "task-inputs", name: "Task inputs", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1 } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const staffed = await fetch(`${base}/projects/task-inputs/team`, { method: "PUT", headers, body: JSON.stringify({ expectedProjectRevision: 1, expectedVersion: 2,
      idempotencyKey: "project-task-inputs-team", team: { manager: agent("lead", "Project Manager"), consultants: [agent("worker", "Engineer")] } }) });
    assert.equal(staffed.status, 200, await staffed.clone().text());
    const upload = async (name, mediaType, bytes) => {
      const uploaded = await fetch(`${base}/projects/task-inputs/chat-attachments`, { method: "POST", headers: { "content-type": "application/octet-stream",
        "x-orchestra-session": runtime.sessionToken, "x-orchestra-file-name": encodeURIComponent(name), "x-orchestra-idempotency-key": `task-inputs-${name}`,
        "x-orchestra-declared-media-type": mediaType }, body: bytes });
      assert.equal(uploaded.status, 201, await uploaded.clone().text());
      return (await uploaded.json()).attachment;
    };
    const send = async (content, attachment, key) => {
      const cockpit = (await (await fetch(`${base}/client/cockpit?projectId=task-inputs`, { headers })).json()).projection;
      const posted = await fetch(`${base}/phase3/channels/${cockpit.selectedChannelId}/messages`, { method: "POST", headers, body: JSON.stringify({
        projectId: "task-inputs", expectedVersion: cockpit.selectedChannelVersion, content, attachmentIds: [attachment.attachmentId], idempotencyKey: key }) });
      assert.equal(posted.status, 202, await posted.clone().text());
    };
    // The human shares a screenshot, and later a note; the Agent files the work on the later turn.
    files.screenshot = await upload("login.png", "image/png",
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"));
    await send("This is the login screen I want.", files.screenshot, "task-inputs-screenshot");
    await firstTurn.promise;
    files.note = await upload("copy.txt", "text/plain", Buffer.from("Sign in to Weekend Trips", "utf8"));
    await send("Use this copy on it, then build it.", files.note, "task-inputs-note");
    const { unknown, outside, filed } = await laterTurn.promise;

    // A cite that names no file the human gave the project is refused before anything is filed, naming the Task.
    assert.deepEqual([unknown.status, unknown.body.status, unknown.body.code, unknown.body.taskRef], [404, "rejected", "MANAGER_TOOL_INPUT_NOT_FOUND", "login"]);
    assert.match(unknown.body.instruction, /^Artifacts\/input:0{64}: this cite names no file the human gave this project\..*artifact_list\(type=input\)/u);
    // An attachment ID outside the turn's messages is still refused, and now says to cite the file instead.
    assert.deepEqual([outside.status, outside.body.code, outside.body.taskRef], [400, "MANAGER_JIRA_ATTACHMENT_MISSING", "login"]);
    assert.match(outside.body.instruction, /Cite any file the human gave the project as Artifacts\/input:<id> in the Task's instructions instead/u);
    // The cited screenshot reaches the Task when it starts, after the file its attachmentIds name, as its own admitted reference.
    assert.equal(filed.body.status, "committed", JSON.stringify(filed.body));
    await taskStart.promise;
    const reference = ({ attachmentId, versionId, safeName, detectedMediaType, byteLength, contentDigest }) =>
      ({ attachmentId, versionId, safeName, detectedMediaType, byteLength, contentDigest });
    assert.deepEqual(started[0].managerTask.inputAttachments, [reference(files.note), reference(files.screenshot)]);
    assert.equal(files.screenshot.detectedMediaType, "image/png");
  });
}
