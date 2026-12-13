// ADR-353: a settled project leaves one sidecar as an archive and arrives in another with its history and files, its code
// carried by Git into the human's clone; authority never travels and the same project cannot arrive twice.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseCockpitProjection } from "@orchestra/schemas/wire";
import { parseUsageDashboard } from "@orchestra/schemas/wire/usage";
import {
  parseProjectArchiveExportReceipt, parseProjectArchiveImportPreview, parseProjectArchiveImportReceipt, parseProjectArchiveReadiness,
  parseProjectArchiveSelection,
} from "@orchestra/schemas/wire/project-archive";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { LocalProjectGitWorkspace } from "../../../../dist/infrastructure/runtime/local-project-git-workspace.js";
import { readOutputManifest, recordOutputManifest } from "../../../../dist/infrastructure/runtime/recorded-output-manifest.js";
import { FakeOperationalDiagnostics, FakeProjectPlanFactory } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** One sidecar with real Git custody and a fixture executor; the Agent's turns are instant. */
async function sidecar(root, t) {
  let sequence = 0;
  const custody = new LocalProjectGitWorkspace({ stateRoot: join(root, "project-git"), workspaceRoot: join(root, "project-workspaces"),
    now: () => new Date().toISOString(), createId: () => `git-${++sequence}` });
  let context;
  const diagnostics = new FakeOperationalDiagnostics();
  const runtime = await startSidecar({ dataRoot: root, projectGit: custody, diagnostics, workExecutorFactory: async input => {
    context = input;
    return {
      managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Planned." }) },
      assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`, attemptId: `attempt:${command.workItemId}`,
        executorId: "fixture", fence: 1 }),
      execute: async ({ assignment }) => ({ ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Fixture." }),
    };
  } });
  t.after(() => runtime.close());
  const base = `http://127.0.0.1:${runtime.port}`;
  const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
  const call = async (method, path, body, extra = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "x-orchestra-session": runtime.sessionToken,
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    const result = { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
    if (response.status === 500) result.body.fixtureFailure = { method, route: path,
      diagnostics: diagnostics.records.filter(record => record.diagnosticId === result.body.diagnosticId) };
    return result;
  };
  return { runtime, custody, base, headers, call, context: () => context };
}

/** A fixture commit by the human in the project's own folder. */
function commit(folder, path, contents) {
  return writeFile(join(folder, path), contents).then(() => {
    const run = (args) => {
      const result = spawnSync("git", ["-C", folder, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Human", GIT_AUTHOR_EMAIL: "human@orchestra.invalid", GIT_COMMITTER_NAME: "Human", GIT_COMMITTER_EMAIL: "human@orchestra.invalid" } });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    run(["add", "--", path]);
    run(["commit", "--quiet", "-m", "Human edit"]);
    return run(["rev-parse", "HEAD"]);
  });
}

/** The human's Git: push on one machine and clone on the other, here a local clone of the project's folder. */
function gitClone(from, to) {
  const result = spawnSync("git", ["clone", "--quiet", from, to], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  assert.equal(result.status, 0, result.stderr);
  return to;
}

/** Verify the whole move, the arrival changes, the refusals and that the arrived project resumes. */
export async function verifyContract() {
  await assertContractCase("ADR-353/UI-106/NFR-SEC-001: a settled project moves to another sidecar with its history, files and code, and authority stays home", { timeout: 90000 }, async t => {
    // Native archive picks deliberately refuse application-data folders (Windows TEMP)
    // and private path segments (.codex worktrees). Use a disposable child of the
    // person's home, just as an ordinary native-picked project folder would be.
    const fixtureRoot = await realpath(homedir());
    const scratch = await mkdtemp(join(fixtureRoot, "orchestra-project-move-"));
    const shutdowns = [];
    const lifecycle = { after: shutdown => shutdowns.push(shutdown) };
    t.after(async () => {
      for (const shutdown of shutdowns) await shutdown();
      if (dirname(resolve(scratch)) !== fixtureRoot || !basename(scratch).startsWith("orchestra-project-move-")) {
        throw new Error("Unexpected project archive fixture cleanup target");
      }
      await rm(scratch, { recursive: true, force: true });
    });
    const rootA = join(scratch, "a"), rootB = join(scratch, "b"), carried = join(scratch, "carried");
    await Promise.all([mkdir(rootA), mkdir(rootB), mkdir(carried)]);
    const a = await sidecar(rootA, lifecycle);
    const agent = (id, extra = {}) => ({ id, name: id === "lead" ? "Lead" : "Builder", role: "Engineer", color: "#8f82ff", runtimeKind: "codex-cli", ...extra });
    const created = await a.call("POST", "/projects", { expectedVersion: 1, idempotencyKey: "project-moving",
      project: { id: "moving", name: "Moving day", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("builder", { executionBackendId: "remote:old-desk" })] } } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await a.call("POST", "/projects/moving/activate")).status, 200);

    // The project's life on machine A: a plan, measured turns, the human's checks, an attachment and a commit in its folder.
    const context = a.context();
    const project = await context.loadProject("moving");
    const session = context.managerContextBridge.provision({ projectId: "moving", projectRevision: project.revision, agentId: "lead", workspaceRoot: rootA,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:plan", attemptId: "manager:plan",
      contextReceiptId: "receipt:plan", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const plans = new FakeProjectPlanFactory();
    const planned = await fetch(new URL("/agent/v1/manager/plan_edit", context.agentBridgeEndpoint()), { method: "POST",
      headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "request:plan", arguments: { expectedVersion: 0, ops: plans.gamePlanOps([]) } }) });
    assert.equal(planned.status, 200, `plan_edit: ${await planned.clone().text()}`);
    for (const [turn, tokens] of [[1, 1_200], [2, 800]]) {
      context.captureUsage({ provider: "codex", model: "gpt-6", turnId: `turn-${turn}`,
        binding: { tenantId: "local", projectId: "moving", taskId: "manager:lead", attemptId: "manager:plan", workReceiptId: "receipt:plan" },
        raw: { inputTokens: tokens - 100, outputTokens: 100, cacheReadTokens: 0, costUsd: "0.010000", costProvenance: "providerReported" } });
    }
    const checks = await a.call("PUT", "/projects/moving/checks", { expectedVersion: 0, idempotencyKey: "checks-1",
      settings: { commands: [{ name: "Unit tests", command: "npm test" }], holdMerge: true, timeoutMinutes: 10 } }, { "idempotency-key": "checks-1" });
    assert.equal(checks.status, 200, JSON.stringify(checks.body));
    const library = { workflows: [{ id: "review", name: "Review", instructions: "Report the checks." }],
      releases: [{ candidateId: "candidate:1", commitSha: "a".repeat(40), releaseSha: "b".repeat(40),
        pushed: "main", deployed: "test rollout", productionVerified: "" }] };
    for (const [kind, items] of Object.entries(library)) {
      const key = "library-" + kind;
      const result = await a.call("PUT", "/projects/moving/library/" + kind, { items, expectedVersion: 0, idempotencyKey: key },
        { "idempotency-key": key });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual(result.body.items, items);
    }
    const upload = await fetch(`${a.base}/projects/moving/chat-attachments`, { method: "POST", body: Buffer.from("level one\n"),
      headers: { "x-orchestra-session": a.runtime.sessionToken, "content-type": "application/octet-stream", "x-orchestra-file-name": "notes.txt",
        "x-orchestra-idempotency-key": "attachment-1" } });
    assert.equal(upload.status, 201, `upload: ${await upload.clone().text()}`);
    const folder = (await a.custody.readProject("moving")).workspaceRoot;
    // A measurement asks only for a category. Unregistered projects, hidden paths, links and other
    // projects' artifacts cannot be turned into a directory or file-size oracle.
    const storage = "/projects/moving/storage";
    const query = category => a.call("GET", storage + "?category=" + category);
    assert.equal((await fetch(a.base + storage + "?category=git")).status, 401);
    assert.equal((await a.call("GET", "/projects/unknown/storage?category=git")).status, 404);
    assert.equal((await query("git&path=other")).status, 400);
    assert.equal((await query("unknown")).status, 400);
    const artifacts = await query("artifacts");
    assert.equal(artifacts.status, 200, JSON.stringify(artifacts.body));
    assert.equal(artifacts.body.partial, false);
    assert.ok(artifacts.body.bytes > 0);
    const installed = join(rootA, "workspaces", "autonomous", createHash("sha256").update("moving").digest("hex").slice(0, 24), "project-output");
    assert.equal(existsSync(installed), false, "no new output store from a read");
    await mkdir(installed, { recursive: true });
    await writeFile(join(installed, "file"), "1234567");
    const unrelated = join(rootA, "workspaces", "autonomous", "another-project", "project-output");
    await mkdir(unrelated, { recursive: true });
    await writeFile(join(unrelated, "file"), "unrelated");
    assert.equal((await query("artifacts")).body.bytes, artifacts.body.bytes + 7);
    assert.ok((await query("git")).body.bytes > 0);
    assert.equal((await query("archives")).body.entries, 0);
    const checkouts = join(folder, ".orchestra", "workspaces", "@storage");
    await mkdir(checkouts, { recursive: true });
    await writeFile(join(checkouts, "test.txt"), "abc");
    await writeFile(join(carried, "outside.txt"), "forbidden");
    const link = join(checkouts, "external");
    await symlink(carried, link, "junction");
    const usage = await query("checkouts");
    assert.deepEqual(usage.body, { projectId: "moving", category: "checkouts", entries: 1, bytes: 3, partial: true,
      cleanupAfterHours: artifacts.body.cleanupAfterHours });
    await unlink(link);
    await rm(checkouts, { recursive: true });
    assert.equal((await query("checkouts")).body.partial, false);
    const cleanup = instanceId => a.call("POST", storage + "/cleanup", { instanceId, idempotencyKey: "cleanup-once" }, { "idempotency-key": "cleanup-once" });
    assert.equal((await cleanup("different-service")).status, 409);
    const requested = await cleanup(a.runtime.instanceId);
    assert.equal(requested.status, 202, JSON.stringify(requested.body));
    assert.deepEqual(requested.body, { projectId: "moving", status: "queued" });
    assert.deepEqual(await cleanup(a.runtime.instanceId), requested);
    await writeFile(join(folder, "draft.md"), "not yet\n");
    const blocked = await a.call("GET", "/projects/moving/archive/readiness");
    assert.deepEqual(parseProjectArchiveReadiness(blocked.body, "moving").blockers.map(({ code }) => code), ["PROJECT_ARCHIVE_UNCOMMITTED_CHANGES"],
      JSON.stringify(blocked.body));
    await rm(join(folder, "draft.md"));
    const head = await commit(folder, "game.js", "console.log('level one');\n");
    const ready = await a.call("GET", "/projects/moving/archive/readiness");
    assert.deepEqual(parseProjectArchiveReadiness(ready.body, "moving"), { projectId: "moving", ready: true, blockers: [] });

    // A closed Task can retain a short revision reference. Discovery on arrival needs the matching file list.
    const outputStore = root => join(root, "project-output", createHash("sha256").update("moving").digest("hex"));
    const revision = "f".repeat(64);
    const files = ["scout/model.glb", "scout/scene.json"];
    await recordOutputManifest(outputStore(rootA), revision, files);

    // Export through a native file grant; the renderer never sees the path.
    const target = join(carried, "Moving day.orchestra-project");
    for (const protectedFolder of [rootA, join(carried, ".codex")]) {
      await mkdir(protectedFolder, { recursive: true });
      const refused = await a.call("POST", "/native/project-archive-selections", {
        mode: "exportArchive", selectedPath: join(protectedFolder, "refused.orchestra-project"),
      });
      assert.equal(refused.status, 400, "private and service-data folders remain forbidden");
      assert.equal(refused.body.code, "PROJECT_ARCHIVE_SELECTION_INVALID");
    }
    const grant = await a.call("POST", "/native/project-archive-selections", { mode: "exportArchive", selectedPath: target });
    assert.equal(grant.status, 201, JSON.stringify(grant.body));
    assert.equal(parseProjectArchiveSelection(grant.body, "exportArchive").label, "Moving day.orchestra-project", "the renderer gets a label, never the path");
    const exported = await a.call("POST", "/projects/moving/archive/export", { selectionId: grant.body.selectionId, idempotencyKey: "export-1" },
      { "idempotency-key": "export-1" });
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    assert.equal(parseProjectArchiveExportReceipt(exported.body, "moving").fileLabel, "Moving day.orchestra-project");
    assert.deepEqual(exported.body.repository, { branch: "main", commit: head }, "the receipt names what to push; the file never holds the code");
    // The attachment's bytes and metadata, plus one Output manifest.
    assert.ok(exported.body.counts.events > 0 && exported.body.counts.measurements === 2 && exported.body.counts.files === 3, JSON.stringify(exported.body));
    assert.deepEqual((await a.call("POST", "/projects/moving/archive/export", { selectionId: grant.body.selectionId, idempotencyKey: "export-1" },
      { "idempotency-key": "export-1" })).body, exported.body, "a replayed export returns the first outcome");
    assert.equal((await a.call("POST", "/projects/moving/archive/export", { selectionId: grant.body.selectionId, idempotencyKey: "export-2" },
      { "idempotency-key": "export-2" })).status, 400, "a grant is spent once");
    assert.equal((await fetch(`${a.base}/projects/moving/archive/readiness`)).status, 401);
    const planA = parseCockpitProjection((await a.call("GET", "/client/cockpit?projectId=moving")).body.projection).workHierarchy.plan;
    const usageA = parseUsageDashboard((await a.call("GET", "/projects/moving/usage-dashboard?range=all")).body);

    // The human moves the code with Git; machine B never sees machine A's folder.
    const clone = gitClone(folder, join(carried, "game"));

    // Machine B: stage, preview, choose the folder holding the code, confirm.
    const b = await sidecar(rootB, lifecycle);
    const pick = await b.call("POST", "/native/project-archive-selections", { mode: "importArchive", selectedPath: target });
    const staged = await b.call("POST", "/project-archives/imports", { selectionId: pick.body.selectionId });
    assert.equal(staged.status, 201, JSON.stringify(staged.body));
    const preview = parseProjectArchiveImportPreview(staged.body);
    assert.deepEqual(preview.project, { id: "moving", name: "Moving day" });
    assert.deepEqual(preview.counts, exported.body.counts);
    assert.deepEqual(preview.arrival.checksTurnedOff, ["Unit tests"], "the human's checks are named and arrive turned off");
    assert.equal(preview.blocked, undefined);
    assert.deepEqual(preview.repository, { branch: "main", commit: head });
    const pickFolder = async (selectedPath) => {
      const picked = await b.call("POST", "/native/project-workspace-selections", { mode: "useFolder", selectedPath });
      assert.equal(picked.status, 201, JSON.stringify(picked.body));
      return { selectionId: picked.body.selectionId };
    };
    const plain = join(carried, "not-git"); await mkdir(plain);
    const notGit = await b.call("POST", `/project-archives/imports/${preview.importId}/commit`, { idempotencyKey: "import-0", workspace: await pickFolder(plain) },
      { "idempotency-key": "import-0" });
    assert.equal(notGit.status, 400);
    assert.match(JSON.stringify(notGit.body), /PROJECT_GIT_ARCHIVE_NOT_GIT/u, "a folder without the code is refused and the preview stays");
    const workspaceGrant = await pickFolder(clone);
    const confirmed = await b.call("POST", `/project-archives/imports/${preview.importId}/commit`, { idempotencyKey: "import-1", workspace: workspaceGrant },
      { "idempotency-key": "import-1" });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.deepEqual(parseProjectArchiveImportReceipt(confirmed.body, "moving").project, { id: "moving", name: "Moving day" });
    assert.ok(confirmed.body.registry.projects.some(({ id }) => id === "moving"));
    assert.deepEqual((await b.call("POST", `/project-archives/imports/${preview.importId}/commit`, { idempotencyKey: "import-1", workspace: workspaceGrant },
      { "idempotency-key": "import-1" })).body.project, confirmed.body.project, "a replayed confirmation returns the same project");

    // Everything arrived: the plan, the spend, the attachment and the code, with checks off and machine bindings gone.
    const planB = parseCockpitProjection((await b.call("GET", "/client/cockpit?projectId=moving")).body.projection).workHierarchy.plan;
    assert.deepEqual(planB, planA, "the plan arrives exactly as it left");
    for (const [kind, items] of Object.entries(library)) {
      const read = await b.call("GET", "/projects/moving/library/" + kind);
      assert.equal(read.status, 200);
      assert.deepEqual(read.body, { projectId: "moving", version: 1, collection: kind, items });
    }
    const usageB = parseUsageDashboard((await b.call("GET", "/projects/moving/usage-dashboard?range=all")).body);
    assert.deepEqual(usageB.totals, usageA.totals, "the measured spend travels");
    assert.deepEqual((await b.call("GET", "/projects/moving/checks")).body.settings.commands, [], "checks arrive turned off");
    const workspace = (await b.call("GET", "/projects/moving/workspace")).body.workspace;
    assert.deepEqual([workspace.headCommit, workspace.repositoryId, workspace.mode], [head, "repository:moving", "selected"]);
    const arrivedFolder = (await b.custody.readProject("moving")).workspaceRoot;
    assert.equal(arrivedFolder, await realpath(clone), "the project works in the human's clone");
    assert.equal(await readFile(join(arrivedFolder, "game.js"), "utf8"), "console.log('level one');\n");
    assert.equal(existsSync(join(rootB, "project-workspaces")) ? (await readdir(join(rootB, "project-workspaces"))).length : 0, 0,
      "no copy of the code is made in Orchestra's folders");
    const inputs = (root) => readdir(join(root, "project-inputs", createHash("sha256").update("moving").digest("hex")));
    assert.deepEqual((await inputs(rootB)).sort(), (await inputs(rootA)).sort(), "the attachment's store arrives");
    assert.deepEqual(await readOutputManifest(outputStore(rootB), revision.slice(0, 32)), { revision, files },
      "the short reference still resolves without scanning the project or Task workspace");
    const team = (await b.call("GET", "/projects")).body.registry.projects.find(({ id }) => id === "moving");
    assert.ok(team !== undefined);
    const trust = JSON.parse(await readFile(join(rootB, "context-trust.json"), "utf8"));
    const keyA = JSON.parse(await readFile(join(rootA, "context-signing-key.json"), "utf8"));
    assert.equal(trust.keys.length, 1, "machine A's key verifies the records that came with the project");
    assert.equal(trust.keys[0].publicKey, keyA.publicKey);
    assert.equal(JSON.stringify(trust).includes(keyA.privateKey), false, "a private key never travels");

    // The same file again is the same import; a later export of the same project cannot arrive beside it.
    const again = await b.call("POST", "/project-archives/imports", { selectionId: (await b.call("POST", "/native/project-archive-selections",
      { mode: "importArchive", selectedPath: target })).body.selectionId });
    assert.equal(again.body.blocked, "PROJECT_ARCHIVE_PROJECT_KNOWN");
    assert.deepEqual((await b.call("POST", `/project-archives/imports/${again.body.importId}/commit`, { idempotencyKey: "import-2", workspace: await pickFolder(clone) },
      { "idempotency-key": "import-2" })).body.project, confirmed.body.project, "the same archive is recognized as the import already made");
    const later = join(carried, "Moving day (2).orchestra-project");
    const regrant = await a.call("POST", "/native/project-archive-selections", { mode: "exportArchive", selectedPath: later });
    assert.equal((await a.call("POST", "/projects/moving/archive/export", { selectionId: regrant.body.selectionId, idempotencyKey: "export-3" },
      { "idempotency-key": "export-3" })).status, 200);
    const second = await b.call("POST", "/project-archives/imports", { selectionId: (await b.call("POST", "/native/project-archive-selections",
      { mode: "importArchive", selectedPath: later })).body.selectionId });
    assert.equal(second.body.blocked, "PROJECT_ARCHIVE_PROJECT_KNOWN");
    const refused = await b.call("POST", `/project-archives/imports/${second.body.importId}/commit`, { idempotencyKey: "import-3", workspace: await pickFolder(clone) },
      { "idempotency-key": "import-3" });
    assert.equal(refused.status, 409);
    assert.match(JSON.stringify(refused.body), /PROJECT_ARCHIVE_PROJECT_KNOWN/u);
    assert.equal((await b.call("DELETE", `/project-archives/imports/${second.body.importId}`)).status, 204);
    assert.equal((await b.call("POST", "/projects/moving/activate")).status, 200);
    assert.equal(existsSync(join(rootB, "project-archives")) ? (await readdir(join(rootB, "project-archives"))).length : 0, 0,
      "staging and the import journal are gone");
    void dirname;
  });
}
