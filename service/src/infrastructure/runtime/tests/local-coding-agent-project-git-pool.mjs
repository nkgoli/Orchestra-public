/** Workspace-pool integration checks with real temporary Git repositories and a fake agent backend. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { copyFile, link, mkdir, mkdtemp, readFile, writeFile, realpath, rm, lstat, open, symlink } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, isAbsolute, delimiter } from "node:path";
import { LocalProjectGitWorkspace, LocalProjectCheckRunner, LocalCodingAgentWorkspacePool, LocalCodingAgentWorkExecutor,
  AgentBackendPersistentSessionFactory, captureTaskGitEvidence } from "../../../../dist/infrastructure/runtime/index.js";
import { hardenedGitArguments, hardenedGitEnvironment } from "../../../../dist/infrastructure/runtime/hardened-git.js";
import { featureBuildHint } from "../../../../dist/infrastructure/runtime/feature-build-inputs.js";
import { materializeReviewedAssets, reviewedAssetDirectory, reviewedVideoInputs } from "../../../../dist/infrastructure/runtime/reviewed-asset-materializer.js";
import { reviewedProjectPath } from "../../../../dist/domain/reviewed-asset.js";
import { FakeAgentBackend, FakeEventStore } from "../../../../../testkit/src/index.mjs";
import { CandidateMergeService, ProjectCheckService, TaskResultMergeService } from "../../../../dist/application/index.js";
import { taskInstructionFixture } from "./fixtures/task-instructions.mjs";
import { taskBootstrapContext, taskReplyContinuity } from "../../../../dist/infrastructure/runtime/task-model-context.js";

// FR-GIT-001–004/FR-RUNTIME-004: deterministic commit and recovery timestamps.
const NOW = "2026-09-08T12:00:00.000Z";

/** FR-RUNTIME-004: two owners can seal independent results without consuming one another's Output allowance. */
export async function verifySharedOutputSelection() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-shared-output-")));
  try {
    let ordinal = 0;
    const projectId = "shared-delivery";
    const custody = new LocalProjectGitWorkspace({ stateRoot: join(root, "git"), workspaceRoot: join(root, "projects"),
      now: () => NOW, createId: () => "shared-fixture-" + ++ordinal });
    const binding = await custody.prepareProject({ projectId, repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const restart = () => new LocalCodingAgentWorkspacePool({ projectGit: custody, executionRoot: join(root, "runtime"), now: () => NOW });
    const pool = restart();
    const allocate = async (name, sharedCheckout) => {
      const lease = await pool.allocate({ projectId, workItemId: "task:" + name, workKind: "implementation", agentId: name,
        displayName: name, assignedRole: "Builder", responsibility: "consultant", lineageId: name, executorId: name,
        action: "work", artifactPolicy: "projectOutput", git: { repositoryId: binding.repositoryId, repositoryGeneration: 1,
          operation: "work", baseCommit: binding.initialCommit, sharedCheckout } });
      await pool.prepareExecution(lease, async () => {});
      return lease;
    };
    const report = (path, bytes) => ({ path: "output/" + path, digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") });
    const single = await allocate("single", "solo-request");
    await writeFile(join(single.path, "output", "named"), "named");
    await writeFile(join(single.path, "output", "also-delivered"), "extra");
    const whole = await pool.sealOutput(single.assignment.attemptId, { reportedFiles: [report("named", "named")] });
    assert.equal(await readFile(join(whole.path, "also-delivered"), "utf8"), "extra", "a shared label alone never narrows Output");

    const sound = await allocate("sound", "pond-request");
    const model = await allocate("model", "pond-request");
    assert.equal(sound.path, model.path);
    const recovery = lease => structuredClone({ projectId, workItemId: lease.workItemId, assignment: lease.assignment, workspace: lease });
    const soundRecord = recovery(sound), modelRecord = recovery(model);
    const output = join(sound.path, "output");
    await mkdir(join(output, "audio"));
    const reportedFiles = [];
    for (let i = 0; i < 20; i++) {
      const path = "audio/track-" + i + ".wav", bytes = "recording " + i;
      await writeFile(join(output, path), bytes);
      reportedFiles.push(report(path, bytes));
    }
    const large = await open(join(output, "model.blend"), "wx");
    try { await large.truncate(64 * 1024 * 1024); } finally { await large.close(); }
    // Design cites the generated path directly, even alongside another owner's 64 MiB model.
    const image = await allocate("image", "pond-request");
    const picture = "generated-images/image-00000000-0000-4000-8000-000000000001.png";
    const imageRecord = recovery(image);
    const generated = { path: picture, digest: report(picture, "picture bytes").digest };
    await mkdir(join(image.path, "generated-images"));
    await writeFile(join(image.path, picture), "picture bytes");
    const sealPictures = files => pool.sealOutput(image.assignment.attemptId, { reportedFiles: files });
    await assert.rejects(sealPictures([{ ...generated, digest: report(picture, "changed").digest }]), /REPORTED_FILE_CHANGED/);
    await assert.rejects(sealPictures([generated, report(picture, "picture bytes")]), /REPORTED_FILE_INVALID/);
    const art = await sealPictures([generated]);
    assert.deepEqual((await pool.submittedOutput(art.revision)).files, [picture]);
    const sheet = await allocate("sheet", "pond-request");
    const second = picture.replace("001.png", "002.png");
    await writeFile(join(image.path, second), "poster");
    await writeFile(join(output, second), "someone else's file");
    const poster = { path: second, digest: report(second, "poster").digest };
    const submitSheet = () => pool.sealOutput(sheet.assignment.attemptId, { reportedFiles: [poster, report("sheet.md", "caption")] });
    await writeFile(join(output, "sheet.md"), "caption");
    await assert.rejects(submitSheet(), /REPORTED_FILE_CHANGED/);
    assert.equal(await readFile(join(output, second), "utf8"), "someone else's file");
    await writeFile(join(output, second), "poster");
    const mixed = await submitSheet();
    assert.deepEqual((await pool.submittedOutput(mixed.revision)).files.sort(), [second, "sheet.md"]);
    const restored = restart();
    await restored.restoreRecoveryLease(imageRecord);
    assert.deepEqual(await restored.requireSealedOutput(image.assignment.attemptId), art);

    const seal = options => pool.sealOutput(sound.assignment.attemptId, options);
    for (const options of [{}, { reportedFiles: [] }, { reportedFiles, forPreview: true },
      { reportedFiles: [...reportedFiles, { ...reportedFiles[0], path: "source.js" }] },
      { reportedFiles: [...reportedFiles, report("model.blend", "")] }]) {
      await assert.rejects(seal(options), /LOCAL_CODING_WORKSPACE_CAPTURE_LIMIT/);
    }
    await assert.rejects(seal({ reportedFiles: Array(65).fill(reportedFiles[0]) }), /PROJECT_OUTPUT_REPORTED_FILES_LIMIT/);
    await assert.rejects(seal({ reportedFiles: [report("../outside", "")] }), /TASK_REPORT_PATH_OUTSIDE_WORKSPACE/);
    await assert.rejects(seal({ reportedFiles: [report("audio/track-0.wav", "changed")] }), /PROJECT_OUTPUT_REPORTED_FILE_CHANGED/);
    await symlink(join(output, "audio"), join(output, "linked"), "junction");
    await assert.rejects(seal({ reportedFiles: [report("linked/track-0.wav", "recording 0")] }), /SYMLINK_REJECTED/);
    await writeFile(join(output, "AGENTS.md"), "");
    for (const path of ["audio", "missing", "file:stream", "AGENTS.md"]) {
      await assert.rejects(seal({ reportedFiles: [report(path, "")] }), /PROJECT_OUTPUT_REPORTED_FILE_INVALID/);
    }
    const audio = await seal({ reportedFiles });
    assert.deepEqual((await pool.submittedOutput(audio.revision)).files.sort(), reportedFiles.map(item => item.path.slice(7)).sort());
    assert.equal((await lstat(join(output, "model.blend"))).size, 64 * 1024 * 1024, "the sibling's file is untouched");
    await writeFile(join(output, "materials.md"), "textures");
    const recovered = restart();
    await recovered.restoreRecoveryLease(modelRecord);
    const materials = await recovered.sealOutput(model.assignment.attemptId, { reportedFiles: [report("materials.md", "textures")] });
    assert.deepEqual((await recovered.submittedOutput(materials.revision)).files, ["materials.md"], "custody identifies sharing after restart");
    await recovered.restoreRecoveryLease(soundRecord);
    assert.deepEqual(await recovered.requireSealedOutput(sound.assignment.attemptId), audio, "sibling changes leave the receipt valid");
    await writeFile(join(output, "audio", "track-2.wav"), "new recording");
    await assert.rejects(restart().restoreRecoveryLease(soundRecord), /PROJECT_OUTPUT_SEAL_CONFLICT/);
  } finally {
    const suffix = relative(await realpath(tmpdir()), await realpath(root));
    assert.ok(!isAbsolute(suffix) && /^orchestra-shared-output-[^\\/]+$/u.test(suffix));
    await rm(root, { recursive: true, force: true });
  }
}

/** FR-GIT-001/FR-RUNTIME-004: only the exact project assets in the selected commit can satisfy an implementation pin. */
export async function verifyProjectAssetBindings() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-asset-pins-")));
  try {
    let next = 0;
    const projectId = "game";
    const custody = new LocalProjectGitWorkspace({ stateRoot: join(root, "state"), workspaceRoot: join(root, "projects"),
      now: () => NOW, createId: () => "asset-fixture-" + ++next });
    const binding = await custody.prepareProject({ projectId, repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const contract = { repositoryId: binding.repositoryId, repositoryGeneration: 1, operation: "work", baseCommit: binding.initialCommit };
    const attempt = await custody.allocate({ projectId, workItemId: "task:game", agentId: "builder", attemptId: "game-run",
      fence: 1, git: contract });
    await custody.activateAttempt(attempt, async () => {});
    const { workspace, gitDirectory, gitCommonDirectory } = attempt;
    const bytes = Buffer.from("fixture\0asset");
    const model = { assetId: "aca0664e-7d1c-47d7-9ea2-54e43340be78", revision: 2, reviewVersion: 9,
      purpose: "implementation", sha256: createHash("sha256").update(bytes).digest("hex") };
    const audio = { ...model, assetId: "aca0664e-7d1c-47d7-9ea2-54e43340be79", format: "ogg", oneShot: true };
    const assets = [model, audio].map(asset => ({ ...asset, projectPath: reviewedProjectPath(asset) }));
    const paths = assets.map(asset => asset.projectPath);
    assert.notEqual(reviewedAssetDirectory(assets[0]), reviewedAssetDirectory(model), "private input provenance differs");
    assert.notEqual(reviewedAssetDirectory(assets[0]), reviewedAssetDirectory({ ...assets[0], oneShot: true }));
    assert.deepEqual(reviewedVideoInputs(workspace, assets).map(item => item.assetId), [model.assetId],
      "verified One shot bytes do not confer human approval for video");
    assert.deepEqual(paths, ["assets/models/" + model.sha256 + ".glb", "assets/audio/" + model.sha256 + ".ogg"]);
    const install = (items = assets, validateProjectWrite = async () => {}) =>
      materializeReviewedAssets(async () => ({ model: bytes, feedback: "private notes" }),
        { workspace, projectId, gitWorktree: { gitDirectory, gitCommonDirectory }, assets: items, validateProjectWrite });
    const submit = commitSha => custody.seal({ ...attempt, reviewedAssets: assets, repositoryChanges: { mode: "commit", commitSha } });
    await assert.rejects(install([{ ...assets[0], projectPath: "assets/../other.glb" }]), /BINDING_INVALID/);
    await assert.rejects(install(assets, async () => { throw new Error("revoked"); }), /revoked/);
    await assert.rejects(lstat(join(workspace, "assets")), { code: "ENOENT" });
    await Promise.all([install(), install()]);
    const file = join(workspace, paths[0]);
    assert.deepEqual(await readFile(file), bytes);
    assert.equal((await lstat(file)).nlink, 1);
    assert.equal(await readFile(join(workspace, reviewedAssetDirectory(assets[0]), "feedback.json"), "utf8"), "private notes");
    assert.equal(git(workspace, ["ls-files", "--", "inputs", "assets"]), "", "Orchestra does not add or commit files");
    assert.equal(git(workspace, ["rev-parse", "HEAD"]), binding.initialCommit);
    await assert.rejects(submit(binding.initialCommit), /PROJECT_GIT_ASSET_MISSING/);

    await writeFile(file, "local edit");
    await assert.rejects(install(), /REVIEWED_ASSET_INPUT_CONFLICT/);
    assert.equal(await readFile(file, "utf8"), "local edit");
    git(workspace, ["add", "--", ...paths]);
    git(workspace, ["commit", "-q", "-m", "wrong bytes", "--", ...paths]);
    const wrong = git(workspace, ["rev-parse", "HEAD"]);
    await writeFile(file, bytes);
    await assert.rejects(submit(wrong), /PROJECT_GIT_ASSET_CHANGED/, "correct working bytes cannot satisfy a different commit");
    git(workspace, ["commit", "-q", "-m", "restore exact model", "--", paths[0]]);
    await assert.rejects(submit(wrong), /PROJECT_GIT_ASSET_CHANGED/, "the selected ancestor is checked even after a repair");
    const good = await submit(git(workspace, ["rev-parse", "HEAD"]));
    assert.deepEqual(good.changedPaths, paths.slice().sort());
    assert.equal((await custody.readProject(projectId)).currentCommit, binding.initialCommit, "sealing never publishes");

    // A full mixed-media delivery must survive the normal local merge and a fresh checkout.
    const batch = Array.from({ length: 27 }, (_, index) => {
      const payload = Buffer.from("asset\0" + index);
      const format = index < 11 ? undefined : index < 18 ? "png" : "wav";
      const pin = { ...model, assetId: "aca0664e-7d1c-47d7-9ea2-" + String(index).padStart(12, "0"),
        oneShot: true, format, sha256: createHash("sha256").update(payload).digest("hex") };
      return { payload, binding: { ...pin, projectPath: reviewedProjectPath(pin) } };
    });
    const all = batch.map(item => item.binding);
    const stage = await custody.allocate({ projectId, workItemId: "task:pond", agentId: "builder",
      attemptId: "pond-run", fence: 1, git: contract });
    await custody.activateAttempt(stage, async () => {});
    await materializeReviewedAssets(async (_project, pin) => ({ model: batch.find(item => item.binding === pin).payload, feedback: "{}" }),
      { workspace: stage.workspace, projectId, gitWorktree: stage, assets: all, validateProjectWrite: async () => {} });
    git(stage.workspace, ["add", "--", "assets"]);
    git(stage.workspace, ["commit", "-q", "-m", "Use the selected assets"]);
    const saved = await custody.seal({ ...stage, reviewedAssets: all, repositoryChanges: {
      mode: "commit", commitSha: git(stage.workspace, ["rev-parse", "HEAD"]) } });
    assert.equal(saved.changedPaths.length, batch.length);
    const receipt = await custody.mergeCandidate({ operationId: "merge:pond", projectId, candidateId: saved.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: saved.commitSha, targetRef: binding.integrationRef,
      expectedTargetCommit: binding.currentCommit, requestedAt: NOW }, async () => {});
    assert.equal(receipt.status, "applied");
    const nextTask = await custody.allocate({ projectId, workItemId: "task:play", agentId: "player",
      attemptId: "play-run", fence: 1, git: { ...contract, baseCommit: (await custody.readProject(projectId)).currentCommit } });
    await custody.activateAttempt(nextTask, async () => {});
    assert.equal(git(nextTask.workspace, ["ls-files", "--", "inputs"]), "");
    for (const item of batch) assert.deepEqual(await readFile(join(nextTask.workspace, item.binding.projectPath)), item.payload);

    const texture = { ...model, format: "png" };
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, join(workspace, "assets", "textures"), "junction");
    await assert.rejects(install([{ ...texture, projectPath: reviewedProjectPath(texture) }]), /REVIEWED_ASSET_INPUT_CONFLICT/);
    await assert.rejects(lstat(join(outside, texture.sha256 + ".png")), { code: "ENOENT" });
    await link(file, join(root, "alias"));
    await assert.rejects(install(), /REVIEWED_ASSET_INPUT_CONFLICT/);
  } finally {
    const suffix = relative(await realpath(tmpdir()), await realpath(root));
    assert.ok(!isAbsolute(suffix) && /^orchestra-asset-pins-[^\\/]+$/u.test(suffix));
    await rm(root, { recursive: true, force: true });
  }
}

/** Verify knowledge against the actual Task checkout, including changes made after assignment. */
export async function verifyTaskSourceKnowledge() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-source-map-")));
  try {
    let ordinal = 0;
    const projectId = "project-1";
    const custody = new LocalProjectGitWorkspace({ stateRoot: join(root, "git"), workspaceRoot: join(root, "projects"),
      now: () => NOW, createId: () => "map-" + ++ordinal });
    const binding = await custody.prepareProject({ projectId, repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const pool = new LocalCodingAgentWorkspacePool({ projectGit: custody, executionRoot: join(root, "runtime"), now: () => NOW });
    const allocation = { projectId, workItemId: "task:bounded-outcome", workKind: "implementation", agentId: "one",
      displayName: "One", assignedRole: "Builder", responsibility: "consultant", lineageId: "one", executorId: "one",
      action: "work", artifactPolicy: "workspaceChanges", git: { repositoryId: binding.repositoryId, repositoryGeneration: 1,
        operation: "work", baseCommit: binding.initialCommit } };
    const lease = await pool.allocate(allocation);
    await pool.prepareExecution(lease, async () => {});
    const { task, resolved } = taskInstructionFixture();
    task.executionContract.git = allocation.git;
    const entry = join(lease.path, "index.ts");
    const module = join(lease.path, "checkout.ts");
    await writeFile(entry, 'import { calculateTotal } from "./checkout.js";\nexport function pay() {}\n');
    const original = "export function calculateTotal() {\n  // FIXME: NEVER_COPY_THIS_COMMENT\n  return 1;\n}\n";
    await writeFile(module, original);
    await writeFile(join(lease.path, "secrets.js"), "export function password() {}");
    await writeFile(join(lease.path, "untracked.ts"), "export function neverShared() {}");
    git(lease.path, ["add", "--", "index.ts", "checkout.ts", "secrets.js"]);
    const read = () => pool.sourceKnowledge(lease, task);
    const first = await read();
    assert.deepEqual(first.modules.map(file => file.path), ["index.ts", "checkout.ts"]);
    assert.deepEqual(first.modules[0].imports, [{ line: 1, target: "checkout.ts" }]);
    assert.deepEqual(first.modules[1].featureSymbols, [{ line: 1, name: "calculateTotal" }]);
    assert.deepEqual(first.modules[1].limitations, [{ line: 2, marker: "FIXME", afterSymbol: "calculateTotal" }]);
    assert.equal(first.modules[1].digest, "sha256:" + createHash("sha256").update(original).digest("hex"));
    assert.doesNotMatch(JSON.stringify(first), /NEVER_COPY|password|neverShared/u);
    assert.deepEqual(first, await read(), "same source has the same coordinates");
    const inventory = () => readFile(join(root, "runtime", ".source-inventory-git.json"), "utf8");
    assert.doesNotMatch(await inventory(), /NEVER_COPY|password|neverShared|return 1/u);
    task.projectBaseline = { sourceKnowledge: first, projectMemorySelection: {}, projectMemory: [] };
    const brief = taskBootstrapContext(task, resolved);
    assert.deepEqual(brief.sourceKnowledge, first);
    const { sourceKnowledge, ...essential } = brief;
    const budget = Buffer.byteLength(JSON.stringify(JSON.stringify(essential)));
    assert.deepEqual(taskBootstrapContext(task, resolved, budget), essential, "the optional hints yield to the actual assignment");
    // When only the entry fits, do not lose the location or retain a dangling dependency.
    const { imports, ...entryOnly } = first.modules[0];
    assert.equal(imports[0].target, "checkout.ts");
    const partial = { ...first, modules: [entryOnly] };
    const size = value => Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
    const smaller = { ...essential, sourceKnowledge: partial };
    assert.deepEqual(taskBootstrapContext(task, resolved, size(smaller)), smaller);
    assert.deepEqual(taskBootstrapContext(task, resolved, size(smaller) - 1), essential);
    const followup = { ...taskReplyContinuity(task), sourceKnowledge: partial };
    assert.deepEqual(taskReplyContinuity(task, size(followup)), followup);
    // A predecessor can reorder only files admitted to the current checkout.
    const linkedTaskHandoff = { items: [{ workItemId: "prior", relation: "projectHistory",
      reportedFiles: [{ path: "checkout.ts" }, { path: "untracked.ts" }, { path: "secrets.js" }] }],
      omittedTasks: 0, detailsTool: "get_related_work" };
    const inherited = await pool.sourceKnowledge(lease, { ...task, projectBaseline: { ...task.projectBaseline, linkedTaskHandoff } });
    assert.deepEqual(inherited.modules.map(file => file.path), ["checkout.ts", "index.ts"]);
    await writeFile(module, "export function totalWithTax() {}\n");
    const edited = await read();
    assert.notEqual(edited.modules[1].digest, sourceKnowledge.modules[1].digest);
    assert.deepEqual(edited.modules[1].featureSymbols, [{ line: 1, name: "totalWithTax" }]);
    assert.equal(edited.modules[1].limitations, undefined);
    git(lease.path, ["mv", "checkout.ts", "payment.ts"]);
    const renamed = await read();
    assert.deepEqual(renamed.modules.map(file => file.path), ["index.ts", "payment.ts"]);
    assert.equal(renamed.modules[0].imports, undefined, "a dangling link is not a verified edge");
    await rm(join(lease.path, "payment.ts"));
    assert.deepEqual((await read()).modules.map(file => file.path), ["index.ts"]);
    assert.equal(await pool.sourceKnowledge(lease, { ...task, workItemId: "other" }), undefined);
    assert.equal(await pool.sourceKnowledge(lease, { ...task, findingsSources: [{ commitSha: "a".repeat(40) }] }), undefined);
    assert.equal(await pool.sourceKnowledge(lease, { ...task, executionContract: { remoteExecution: {} } }), undefined);
    await rm(entry);
    assert.equal(await read(), undefined, "an unavailable checkout never supplies a cached map");
    assert.deepEqual(JSON.parse(await inventory()).modules, [], "the private inventory retires unreadable source");
    task.projectBaseline = { projectMemorySelection: {}, projectMemory: [] };
    assert.equal(taskReplyContinuity(task).sourceKnowledge, null);
  } finally {
    const suffix = relative(await realpath(tmpdir()), await realpath(root));
    assert.ok(!isAbsolute(suffix) && /^orchestra-source-map-[^\\/]+$/u.test(suffix));
    await rm(root, { recursive: true, force: true });
  }
}

/** Exercise feature settlement with real commits, the durable merge ledger and configured project checks. */
async function verifyFeatureMerge(custody, root) {
  const projectId = "shared-feature";
  const sourceRoot = join(root, "feature-source");
  await mkdir(sourceRoot);
  await writeFile(join(sourceRoot, "api.txt"), "baseline");
  const binding = await custody.prepareProject({ projectId, repositoryId: "feature-repo", repositoryGeneration: 1, sourceRoot, sourceKind: "files" });
  const sharedCheckout = "feature-" + "a".repeat(32);
  const allocate = async name => {
    const contract = { repositoryId: binding.repositoryId, repositoryGeneration: 1, operation: "work",
      baseCommit: binding.initialCommit, sharedCheckout, ownedPaths: [name + ".txt"] };
    const attempt = await custody.allocate({ projectId, workItemId: "task:" + name, agentId: name, attemptId: "run-" + name, fence: 1, git: contract });
    await custody.activateAttempt(attempt, async () => {});
    const state = { projectId, tenantId: "tenant", kind: "implementation", id: attempt.workItemId, version: 1,
      lifecycle: "IN_PROGRESS", waitKind: "NONE", links: [], submissions: [],
      executionContract: { action: "work", artifactPolicy: "workspaceChanges", git: contract } };
    return { state, attempt, submit: async () => {
      const file = name + ".txt";
      await writeFile(join(attempt.workspace, file), name);
      git(attempt.workspace, ["add", "--", file]);
      git(attempt.workspace, ["commit", "-q", "-m", name, "--", file]);
      const sealed = await custody.seal({ ...attempt, repositoryChanges: { mode: "commit", paths: [file] } });
      state.lifecycle = "VERIFYING";
      state.version++;
      state.submissions = [{ artifactRefs: ["artifact:git-candidate:" + sealed.candidateId] }];
      return sealed;
    } };
  };
  const ui = await allocate("ui"), api = await allocate("api");
  assert.equal(ui.attempt.workspace, api.attempt.workspace);
  let count = 0;
  const runs = [], launches = [];
  // Stub only the process owner. Use real check folders and scoped file evidence.
  const runner = new LocalProjectCheckRunner({
    folders: custody, parentEnvironment: {}, receiptRoot: join(root, "feature-receipts"),
    launcher: async () => ({ command, cwd }) => {
      const child = new EventEmitter();
      readFile(join(cwd, command + ".txt"), "utf8").then(content => {
        launches.push(content);
        child.emit("exit", 0);
      }, () => child.emit("exit", 1));
      return { child, stop: async () => {} };
    },
  });
  const common = { tenantId: "tenant", events: new FakeEventStore(), now: () => NOW, createId: () => "entry-" + ++count,
    digest: input => createHash("sha256").update(input).digest("hex") };
  const candidate = custody.readCandidate.bind(custody);
  const checks = new ProjectCheckService({ ...common, runner, candidate, settled: () => {} });
  await checks.update(projectId, { actor: { kind: "human", id: "owner" }, correlationId: "configure", idempotencyKey: "checks:feature",
    expectedVersion: 0, settings: { holdMerge: true, commands: ["ui", "api"].map(name =>
      ({ name, command: name, fileScope: { feature: name, inputs: [name + ".txt"] } })) } });
  const merges = new CandidateMergeService({ ...common, actor: { kind: "service", id: "orchestra-sidecar" },
    context: async (project, id) => ({ projectRevision: 1, candidate: await candidate(project, id), ...await custody.observeCandidateMerge(project, id) }),
    merge: async (operation, validate) => { runs.push(operation); return custody.mergeCandidate(operation, validate); } });
  const states = [ui.state, api.state], automatic = new Set(states.map(task => task.id));
  const service = new TaskResultMergeService({ candidate, checks, merges, featureWork: async () => ({ states, automatic }),
    combinedTip: custody.combinedCandidateTip.bind(custody), prospectiveChanges: custody.prospectiveChanges.bind(custody),
    preview: custody.previewCandidateMerge.bind(custody) });
  const settle = task => service.merge(task.state, { retryBlocked: false });
  const first = await ui.submit();
  await service.prepare(ui.state);
  await checks.idle();
  assert.deepEqual(launches, ["ui", "baseline"], "an early result gets its checks while its peer works");
  assert.equal((await settle(ui)).status, "waiting");
  assert.equal(runs.length, 0);
  const last = await api.submit();
  await assert.rejects(custody.combinedCandidateTip(projectId, [
    { candidateId: first.candidateId, workItemId: api.state.id },
    { candidateId: last.candidateId, workItemId: ui.state.id },
  ]), /PROJECT_GIT_SOURCE_CANDIDATE_MISMATCH/u, "a feature label never substitutes for candidate ownership");
  await service.prepare(api.state);
  await checks.idle();
  assert.deepEqual(launches, ["ui", "baseline", "api"], "the final tree reuses only independently verified inputs");
  assert.equal((await checks.detail(projectId, last.candidateId)).results[0].reasonCode, "PROJECT_CHECKS_INPUTS_UNCHANGED");
  automatic.delete(api.state.id);
  assert.equal((await settle(ui)).status, "waiting", "a pending review cannot be adopted by a sibling");
  automatic.add(api.state.id);
  const [covered, final] = await Promise.all([settle(ui), settle(api)]);
  assert.equal(covered.status, "merged", JSON.stringify(covered));
  assert.equal(final.status, "merged", JSON.stringify(final));
  assert.equal(covered.candidateId, first.candidateId);
  assert.equal(final.candidateId, last.candidateId);
  assert.equal(runs.length, 1, "one target update across the whole feature");
  assert.equal(runs[0].expectedTreeSha, last.treeSha);
  assert.equal(launches.length, 3, "no redundant verification during target update or receipt recording");
  for (const { candidateId } of [first, last]) assert.equal((await custody.observeCandidateMerge(projectId, candidateId)).containsCandidate, true);

  // Both the covered member and the final tip can still be undone independently.
  const undo = (...members) => ({ operationId: "undo:feature", projectId, repositoryId: binding.repositoryId, repositoryGeneration: 1,
    expectedTargetCommit: final.targetCommit, targetRef: final.targetRef, title: "Feature", requestedAt: NOW,
    candidates: members.map(({ candidateId, commitSha }) => ({ candidateId, commitSha })) });
  assert.deepEqual(await custody.previewRevertMerges(undo(first)), ["ui.txt"]);
  assert.deepEqual(await custody.previewRevertMerges(undo(last)), ["api.txt"]);
  assert.deepEqual(await custody.previewRevertMerges(undo(first, last)), ["api.txt", "ui.txt"]);
  const undone = await custody.revertMerges(undo(last), async () => {});
  assert.equal(undone.status, "applied");
  assert.equal(await readFile(join(binding.workspaceRoot, "api.txt"), "utf8"), "baseline");
  assert.equal(await readFile(join(binding.workspaceRoot, "ui.txt"), "utf8"), "ui");
}

/** Exercise assignment, output sealing, retained-checkout handoff and native Git delivery through the production pool. */
export async function verifyProjectGitPoolContract() {
  await verifyTaskSourceKnowledge();
  await verifySharedOutputSelection();
  await verifyProjectAssetBindings();
const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-git-pool-smoke-")));
const outcomes = [];
let ordinal = 0;
try {
  // P10GITPATH-01: reproduce installed path depth to exercise the Windows launcher limit.
  assert.ok(root.length < 104);
  const data = join(root, "d".repeat(105 - root.length - 1));
  assert.equal(data.length, 105);
  const custody = new LocalProjectGitWorkspace({ stateRoot: join(data, "project-git"), workspaceRoot: join(data, "project-workspaces"),
    now: () => NOW, createId: () => "fixture-" + ++ordinal });
  await verifyFeatureMerge(custody, root);
  const binding = await custody.prepareProject({ projectId: "project", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
  const recoveryRecords = new Map();
  const recoveryStore = { /** Return a detached recovery record from the in-memory store. */
  async read(id) { return structuredClone(recoveryRecords.get(id)); },
    /** Persist a cloned recovery record under its Task ID. */
    async write(record) { recoveryRecords.set(record.workItemId, structuredClone(record)); } };
  const pool = new LocalCodingAgentWorkspacePool({ recoveryStore, projectGit: custody, executionRoot: join(root, "runtime"), now: () => NOW,

    /** Require allocations to use the repository prepared for this project. */
    async validateGitContract(projectId, contract) {
      assert.equal(projectId, binding.projectId);
      assert.equal(contract.repositoryId, binding.repositoryId);
    } });
  const first = await exercise("work", "workspaceChanges");
  const output = await exercise("output", "projectOutput");
  await exercise("evidence", "evidenceOnly");
  const rewritten = await exercise("rewrite", "workspaceChanges");
  assert.equal(rewritten.candidate.git.historyPolicy, "rewrite");
  const integration = await exercise("integration", "workspaceChanges", first.candidate);
  assert.equal(git(integration.lease.path, ["show", first.candidate.commitSha + ":work.txt"]), "work committed");
  assert.equal((await custody.readProject("project")).currentCommit, binding.initialCommit, "smoke does not publish or accept work");
  outcomes.push({ check: "selected source-candidate objects visible in integration attempt", passed: true });
  // ADR-287: a chain step continues in its dependency's retained checkout, on its own branch.
  await writeFile(join(first.lease.path, "build-cache.txt"), "warm build output\n");
  const donorBranch = git(first.lease.path, ["branch", "--show-current"]);
  const chainGit = { repositoryId: binding.repositoryId, repositoryGeneration: 1, operation: "work",
    baseCommit: first.candidate.commitSha, baseCandidate: { candidateId: first.candidate.candidateId, workItemVersion: 4 } };
  const chainAttempt = await custody.allocate({ projectId: "project", workItemId: "task:chain-next", agentId: "chain-owner",
    attemptId: "chain-attempt-1", fence: 1, git: chainGit });
  assert.notEqual(chainAttempt.workspace, first.lease.path, "the checkout moves to the dependent Task's own location");
  await assert.rejects(lstat(first.lease.path), { code: "ENOENT" }, "the dependency no longer owns that checkout");
  assert.equal(await readFile(join(chainAttempt.workspace, "build-cache.txt"), "utf8"), "warm build output\n", "build outputs carry over");
  assert.equal(git(chainAttempt.workspace, ["rev-parse", "HEAD"]), first.candidate.commitSha);
  assert.notEqual(git(chainAttempt.workspace, ["branch", "--show-current"]), donorBranch, "the dependent Task works on its own branch");
  assert.equal(git(chainAttempt.workspace, ["show", "HEAD:work.txt"]), "work committed");
  await custody.activateAttempt(chainAttempt, async () => {});
  const inherited = await custody.seal({ ...chainAttempt, reviewedAssets: first.reviewedAssets });
  assert.deepEqual(inherited.changedPaths, [], "an exact inherited asset requires no new commit");
  assert.equal(git(chainAttempt.workspace, ["show", "HEAD:" + first.reviewedAssets[0].projectPath]), "fixture GLB");
  const reopened = await custody.allocate({ projectId: "project", workItemId: "task:work", agentId: "reopen-owner",
    attemptId: "reopen-attempt-1", fence: 99, git: chainGit, retainedWorkspace: first.lease.gitAttempt });
  assert.equal(reopened.workspace, first.lease.path, "a reopened dependency gets a fresh checkout at its own location");
  assert.equal(git(reopened.workspace, ["rev-parse", "HEAD"]), first.candidate.commitSha);
  await assert.rejects(lstat(join(reopened.workspace, "build-cache.txt")), { code: "ENOENT" }, "it does not see the dependent Task's files");
  outcomes.push({ check: "chain step continues in its dependency's checkout", passed: true });
  // ADR-290: a request's writing Tasks share one checkout and branch.
  const sharedGit = (extra = {}) => ({ repositoryId: binding.repositoryId, repositoryGeneration: 1, operation: "work",
    baseCommit: binding.initialCommit, sharedCheckout: "request-shared-1", ...extra });
  const member = async (workItemId, git) => {
    const input = { projectId: "project", workItemId, agentId: `${workItemId}-owner`, attemptId: `${workItemId}-attempt`, fence: 1, git };
    const attempt = await custody.allocate(input);
    await custody.activateAttempt(attempt, async () => {});
    return { input, attempt, seal: () => custody.seal({ ...input, workspace: attempt.workspace }) };
  };
  // Two independent owners see one installation and test configuration. Matching
  // package coordinates do not authorize another Task's edits or substitute for its tests.
  const sharedCheckout = "feature-" + "9".repeat(32);
  const owner = await member("task:feature-install", sharedGit({ sharedCheckout, ownedPaths: ["package.json", "package-lock.json"] }));
  const featureRoot = owner.attempt.workspace;
  const dependencies = { fixture: "1.2.3" };
  const packages = { "node_modules/fixture": { version: "1.2.3", integrity: "sha512-fixture" } };
  const pkg = { dependencies, scripts: { build: "untrusted text", test: "do not run" } };
  await writeFile(join(featureRoot, "package.json"), JSON.stringify(pkg));
  await writeFile(join(featureRoot, "package-lock.json"), JSON.stringify({ packages: { "": { dependencies }, ...packages } }));
  await mkdir(join(featureRoot, "node_modules", "fixture"), { recursive: true });
  await writeFile(join(featureRoot, "node_modules", ".package-lock.json"), JSON.stringify({ packages }));
  await writeFile(join(featureRoot, "node_modules", "fixture", "index.js"), "installation retained");
  const peer = await member("task:feature-test", sharedGit({ sharedCheckout, ownedPaths: ["tests/"] }));
  assert.equal(peer.attempt.workspace, featureRoot);
  assert.equal(await readFile(join(peer.attempt.workspace, "node_modules", "fixture", "index.js"), "utf8"), "installation retained");
  const inspect = () => featureBuildHint(peer.attempt.workspace, sharedCheckout);
  const ready = await inspect();
  assert.match(ready, /Reuse node_modules.*build, test/u);
  assert.doesNotMatch(ready, /untrusted text|do not run/u);
  assert.equal(await featureBuildHint(featureRoot, "request-legacy"), undefined);
  await writeFile(join(featureRoot, "package.json"), JSON.stringify({ ...pkg, dependencies: { fixture: "2.0.0" } }));
  assert.doesNotMatch(await inspect(), /Reuse node_modules/u);
  await writeFile(join(featureRoot, "package.json"), JSON.stringify(pkg));
  await writeFile(join(featureRoot, "node_modules", ".package-lock.json"), JSON.stringify({ packages: {} }));
  assert.doesNotMatch(await inspect(), /Reuse node_modules/u);
  await writeFile(join(featureRoot, "node_modules", ".package-lock.json"), "{");
  assert.equal(await inspect(), undefined);
  const sharedA = await member("task:shared-a", sharedGit({ ownedPaths: ["a/"] }));
  const sharedB = await member("task:shared-b", sharedGit({ ownedPaths: ["b/"] }));
  assert.equal(sharedB.attempt.workspace, sharedA.attempt.workspace, "parallel writers share one checkout");
  assert.equal(sharedB.attempt.branch, sharedA.attempt.branch, "and one branch");
  for (const [task, folder] of [[sharedA, "a"], [sharedB, "b"]]) {
    await mkdir(join(task.attempt.workspace, folder), { recursive: true });
    await writeFile(join(task.attempt.workspace, folder, "part.txt"), `${folder} part\n`);
  }
  git(sharedA.attempt.workspace, ["add", "--", "a/part.txt"]);
  git(sharedA.attempt.workspace, ["commit", "-q", "-m", "a part", "--", "a/part.txt"]);
  const sealedA = await sharedA.seal();
  assert.deepEqual(sealedA.changedPaths, ["a/part.txt"], "the uncommitted sibling file is not part of this result");
  git(sharedB.attempt.workspace, ["add", "--", "b/part.txt"]);
  git(sharedB.attempt.workspace, ["commit", "-q", "-m", "b part", "--", "b/part.txt"]);
  const sealedB = await sharedB.seal();
  assert.equal(git(sharedB.attempt.workspace, ["rev-parse", `${sealedB.commitSha}~1`]), sealedA.commitSha, "one linear branch, no merge");
  // A Task depending on both joins the same checkout with both results already present; nothing needs merging.
  const combined = await member("task:shared-combined", sharedGit({ sourceCandidates: [
    { candidateId: sealedA.candidateId, commitSha: sealedA.commitSha }, { candidateId: sealedB.candidateId, commitSha: sealedB.commitSha }] }));
  assert.equal(combined.attempt.workspace, sharedA.attempt.workspace);
  assert.equal(combined.attempt.baseCommit, sealedB.commitSha, "work is measured from the head the Task joined");
  const sealedCombined = await combined.seal();
  assert.equal(sealedCombined.commitSha, sealedB.commitSha);
  // P10TASKRECOVERYCUSTODY-01: an explicitly retried, never-launched member has
  // no Task writer, but joins the request's retained checkout without resetting work.
  const lateTask = { projectId: "project", workItemId: "task:shared-never-launched", workKind: "implementation", agentId: "late-owner",
    displayName: "Builder", assignedRole: "Builder", responsibility: "consultant", lineageId: "late", executorId: "late",
    action: "work", artifactPolicy: "workspaceChanges", git: sharedGit({ ownedPaths: ["late/"] }) };
  assert.equal(await custody.readRetainedAttempt({ projectId: lateTask.projectId, workItemId: lateTask.workItemId,
    agentId: lateTask.agentId, git: lateTask.git }), undefined, "a sibling's writer is not this Task's predecessor");
  await writeFile(join(sharedA.attempt.workspace, "pending-index.txt"), "preserve staged work\n");
  await writeFile(join(sharedA.attempt.workspace, "pending-untracked.txt"), "preserve untracked work\n");
  git(sharedA.attempt.workspace, ["add", "--", "pending-index.txt"]);
  const indexBeforeJoin = git(sharedA.attempt.workspace, ["diff", "--cached", "--name-only"]);
  const lateLease = await pool.allocate(lateTask);
  await pool.prepareExecution(lateLease, async () => {});
  assert.equal(lateLease.path, sharedA.attempt.workspace);
  assert.equal(git(lateLease.path, ["branch", "--show-current"]), sharedA.attempt.branch);
  assert.equal(git(lateLease.path, ["rev-parse", "HEAD"]), sealedB.commitSha);
  assert.equal(git(lateLease.path, ["diff", "--cached", "--name-only"]), indexBeforeJoin);
  assert.equal(await readFile(join(lateLease.path, "pending-index.txt"), "utf8"), "preserve staged work\n");
  assert.equal(await readFile(join(lateLease.path, "pending-untracked.txt"), "utf8"), "preserve untracked work\n");
  // A Task whose base is not in the shared history keeps its own checkout.
  const outside = await member("task:shared-outside", sharedGit({ baseCommit: rewritten.candidate.commitSha }));
  assert.notEqual(outside.attempt.workspace, sharedA.attempt.workspace);
  // A later ordinary chain step never takes the shared checkout away from the request.
  const afterShared = await custody.allocate({ projectId: "project", workItemId: "task:after-shared", agentId: "after-owner",
    attemptId: "after-shared-1", fence: 1, git: { repositoryId: binding.repositoryId, repositoryGeneration: 1, operation: "work",
      baseCommit: sealedB.commitSha, baseCandidate: { candidateId: sealedB.candidateId, workItemVersion: 3 } } });
  assert.notEqual(afterShared.workspace, sharedA.attempt.workspace);
  assert.equal(git(sharedA.attempt.workspace, ["rev-parse", "HEAD"]), sealedB.commitSha, "the shared checkout stays in place");
  outcomes.push({ check: "a request's Tasks share one checkout", passed: true });
  outcomes.push({ check: "ordinary checkout output and exact target seal accepted", passed: output.outputRoot !== undefined });
  assert.equal(outcomes.length, 9);
  assert.ok(outcomes.every((outcome) => outcome.passed));
  const unchanged = await exercise("unchanged", "workspaceChanges");
  assert.deepEqual(unchanged.candidate.changedPaths, [], "native Git verification completes without a fabricated diff");
  assert.equal(unchanged.candidate.commitSha, binding.initialCommit);
  // P10LOCALGITSIZE-01: neither committed binaries nor local screenshots are
  // source-export payloads when the production Task finishes.
  const localEvidence = await exercise("local-evidence", "workspaceChanges");
  assert.ok(localEvidence.candidate.changedPaths.includes("docs/analysis/older-capture-2.bin"));
  assert.equal(localEvidence.candidate.commitSha, git(localEvidence.lease.path, ["rev-parse", "HEAD"]));
  assert.equal(git(localEvidence.lease.path, ["ls-files", "--", "docs/analysis/review/*.png"]), "", "review screenshots stay out of Git");
  assert.match(await readFile(join(localEvidence.lease.path, "local-evidence.txt"), "utf8"), /docs\/analysis\/review\/capture-145[.]png/u);
  assert.equal((await lstat(join(localEvidence.lease.path, "docs", "analysis", "review", "capture-145.png"))).size, 1024,
    "completion preserves local screenshot files");

  // Reported root files must survive sealing and a publication follow-up after restart.
  const deliveryBinding = await custody.prepareProject({ projectId: "delivery-project", repositoryId: "delivery-repo", repositoryGeneration: 1, sourceKind: "empty" });
  const deliveryRoot = join(root, "delivery-runtime");
  const deliveryPool = new LocalCodingAgentWorkspacePool({ projectGit: custody, executionRoot: deliveryRoot, now: () => NOW });
  const deliveryInput = { projectId: "delivery-project", workItemId: "deliver-game", workKind: "implementation", agentId: "delivery-owner",
    displayName: "Builder", assignedRole: "Builder", responsibility: "consultant", lineageId: "delivery", executorId: "delivery",
    action: "work", artifactPolicy: "projectOutput", git: { repositoryId: deliveryBinding.repositoryId, repositoryGeneration: 1,
      operation: "work", baseCommit: deliveryBinding.initialCommit } };
  const delivery = await deliveryPool.allocate(deliveryInput);
  await deliveryPool.prepareExecution(delivery, async () => {});
  const gameFiles = [{ path: "index.html", bytes: "<script src='game.js'></script>" },
    { path: "game.js", bytes: "document.title = 'Eight Queens';" }, { path: "styles.css", bytes: "body { color: navy; }" }];
  const reportedFiles = gameFiles.map(file => ({ path: file.path, digest: "sha256:" + createHash("sha256").update(file.bytes).digest("hex") }));
  for (const file of gameFiles) await writeFile(join(delivery.path, file.path), file.bytes);
  await writeFile(join(delivery.path, "game.test.js"), "test-only source");
  await writeFile(join(delivery.path, "output", "static-server.js"), "test helper");
  await assert.rejects(deliveryPool.sealOutput(delivery.assignment.attemptId, { reportedFiles: [{ ...reportedFiles[0], digest: "sha256:" + "0".repeat(64) }] }), /REPORTED_FILE_CHANGED/);
  await assert.rejects(deliveryPool.sealOutput(delivery.assignment.attemptId, { reportedFiles: [{ ...reportedFiles[0], path: "../index.html" }] }), /PATH_OUTSIDE_WORKSPACE/);
  const deliveredOutput = await deliveryPool.sealOutput(delivery.assignment.attemptId, { reportedFiles });
  for (const file of gameFiles) assert.equal(await readFile(join(deliveredOutput.path, file.path), "utf8"), file.bytes);
  await assert.rejects(lstat(join(deliveredOutput.path, "game.test.js")), { code: "ENOENT" }, "only explicitly named results are copied");
  assert.match(git(delivery.path, ["status", "--short"]), /\?\? index.html/, "delivery does not invent a commit");
  assert.equal(git(delivery.path, ["rev-parse", "HEAD"]), deliveryBinding.initialCommit);
  const restarted = new LocalCodingAgentWorkspacePool({ projectGit: custody, executionRoot: deliveryRoot, now: () => NOW });
  const publication = await restarted.allocate({ ...deliveryInput, action: "publishPreview" });
  assert.equal(publication.path, delivery.path, "publication follow-up reuses the Task checkout even without a provider recovery packet");
  await restarted.prepareExecution(publication, async previous => assert.equal(previous, delivery.assignment.attemptId));
  for (const file of gameFiles) assert.equal(await readFile(join(publication.path, "output", file.path), "utf8"), file.bytes);
  const previewInput = await restarted.sealOutput(publication.assignment.attemptId, { forPreview: true });
  assert.equal(previewInput.revision, deliveredOutput.revision);
  await writeFile(join(publication.path, "output", "index.html"), "built entry point");
  const finalOutput = await restarted.sealOutput(publication.assignment.attemptId, { reportedFiles });
  assert.equal(await readFile(join(finalOutput.path, "index.html"), "utf8"), "built entry point", "authored Output takes precedence over source");

  // Reassign the retained Task checkout only after the previous writer is confirmed stopped.
  const handoff = { projectId: "project", workItemId: "handoff-first", workKind: "implementation", agentId: "handoff-agent",
    displayName: "Owner", assignedRole: "Builder", responsibility: "consultant", lineageId: "handoff", executorId: "handoff",
    action: "work", artifactPolicy: "projectOutput", git: { repositoryId: binding.repositoryId, repositoryGeneration: 1,
      operation: "work", baseCommit: binding.initialCommit } };
  const originalLease = await pool.allocate(handoff);
  await assert.rejects(lstat(join(originalLease.path, "output")), { code: "ENOENT" }, "assignment reserves output without mounting it in the workspace");
  await pool.prepareExecution(originalLease, async () => { assert.fail("first writer"); });
  const originalOutput = await realpath(join(originalLease.path, "output"));
  await writeFile(join(originalOutput, "unfinished.txt"), "original unfinished output\n");
  git(originalLease.path, ["switch", "-c", "feature/retained-output"]);
  await writeFile(join(originalLease.path, "unfinished-source.txt"), "retained source\n");
  await pool.saveRecovery({ schemaVersion: "orchestra.task-runtime-recovery.v1", projectId: handoff.projectId,
    workItemId: handoff.workItemId, assignment: originalLease.assignment, workspace: originalLease,
    phase: "failed", updatedAt: NOW, input: handoff,
    prepared: { task: { workItemId: handoff.workItemId }, resolved: {}, prompt: "fixture", clientTurnId: originalLease.assignment.attemptId, wallClockMs: 1000 } });
  const unrelated = await pool.allocate({ ...handoff, workItemId: "independent-work" });
  assert.notEqual(unrelated.path, originalLease.path, "same agent cannot inherit unrelated dirty work");
  await assert.rejects(lstat(join(unrelated.path, "unfinished-source.txt")), { code: "ENOENT" });
  const queued = await pool.allocate({ ...handoff, agentId: "replacement-owner", lineageId: "replacement", executorId: "replacement" });
  assert.equal(queued.assignment.agentId, "replacement-owner");
  assert.ok(queued.assignment.fence > originalLease.assignment.fence);
  assert.equal(queued.path, originalLease.path);
  assert.equal(await realpath(join(queued.path, "output")), originalOutput);
  await assert.rejects(pool.prepareExecution(queued, async () => { throw new Error("ACP_PROCESS_STOP_UNCONFIRMED"); }), /STOP_UNCONFIRMED/u);
  assert.equal(await realpath(join(queued.path, "output")), originalOutput);
  await pool.prepareExecution(queued, async previous => { assert.equal(previous, originalLease.assignment.attemptId); });
  assert.equal(await realpath(join(queued.path, "output")), originalOutput, "handoff preserves the ordinary checkout directory");
  assert.equal(await readFile(join(queued.path, "output", "unfinished.txt"), "utf8"), "original unfinished output\n", "handoff carries unfinished Output to the new writer");
  assert.equal(await readFile(join(queued.path, "unfinished-source.txt"), "utf8"), "retained source\n");
  assert.equal(git(queued.path, ["branch", "--show-current"]), "feature/retained-output");
  for (const directory of [".agents", ".claude", ".codex"]) {
    const guide = await readFile(join(queued.path, directory, "skills", "orchestra-git-workflow", "SKILL.md"), "utf8");
    assert.match(guide, /For recovery, redo or a reply continuing existing work/u);
    assert.match(guide, /Routine technical repair needs no repeated human approval/u);
    assert.match(guide, /same Task and subagent in its retained checkout/u);
    assert.match(guide, /Target containment is checked when Orchestra integrates the submitted source before closure, not as a prerequisite to admission/u);
  }
  // Deliver to a local bare remote while preserving distinct staged and working-copy human edits.
  const remote = join(root, "existing-origin.git");
  git(root, ["init", "--bare", remote]);
  git(binding.workspaceRoot, ["remote", "add", "origin", remote]);
  await writeFile(join(binding.workspaceRoot, "human.txt"), "staged human work\n");
  git(binding.workspaceRoot, ["add", "human.txt"]);
  await writeFile(join(binding.workspaceRoot, "human.txt"), "unstaged human work\n");
  const delivered = await exercise("native", "workspaceChanges");
  assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), delivered.candidate.commitSha);
  assert.equal(git(remote, ["rev-parse", binding.integrationRef]), delivered.candidate.commitSha);
  assert.equal(git(binding.workspaceRoot, ["show", ":human.txt"]), "staged human work");
  assert.equal(await readFile(join(binding.workspaceRoot, "human.txt"), "utf8"), "unstaged human work\n");
  const noChangeInput = { ...handoff, workItemId: "already-applied", agentId: "no-change",
    artifactPolicy: "workspaceChanges", git: { ...handoff.git, baseCommit: delivered.candidate.commitSha } };
  const noChangeLease = await pool.allocate(noChangeInput);
  await pool.prepareExecution(noChangeLease, async () => {});
  const noChange = await custody.seal({ projectId: "project", workItemId: noChangeInput.workItemId,
    agentId: noChangeLease.assignment.agentId, attemptId: noChangeLease.assignment.attemptId,
    fence: noChangeLease.assignment.fence, git: noChangeInput.git, workspace: noChangeLease.path });
  assert.equal(noChange.commitSha, delivered.candidate.commitSha);
  assert.deepEqual(noChange.changedPaths, []);
  // ADR-208: publication is independent of source-change result policy.
  await writeFile(join(noChangeLease.path, "index.html"), "<h1>Git Task preview</h1>");
  const firstPreview = await pool.sealOutput(noChangeLease.assignment.attemptId, { forPreview: true });
  assert.equal(await readFile(join(firstPreview.path, "index.html"), "utf8"), "<h1>Git Task preview</h1>");
  await writeFile(join(noChangeLease.path, "index.html"), "<h1>Git Task repaired</h1>");
  const repairedPreview = await pool.sealOutput(noChangeLease.assignment.attemptId, { forPreview: true });
  assert.notEqual(repairedPreview.revision, firstPreview.revision);
  assert.equal(await readFile(join(firstPreview.path, "index.html"), "utf8"), "<h1>Git Task preview</h1>");
  assert.equal(await pool.sealOutputIfPresent(noChangeLease.assignment.attemptId), null, "Preview does not change source-only completion policy");
  await mkdir(join(noChangeLease.path, "output"));
  await writeFile(join(noChangeLease.path, "output", "index.html"), "<h1>Existing Output directory</h1>");
  const existingOutput = await pool.sealOutput(noChangeLease.assignment.attemptId, { forPreview: true });
  assert.equal(await readFile(join(existingOutput.path, "index.html"), "utf8"), "<h1>Existing Output directory</h1>");

  /** Run one artifact-policy or Git-history case through assignment, fake execution, evidence capture and sealing. */
  async function exercise(name, artifactPolicy, source) {
    let openConfig, manifest, initialConfig, captured, evidence, executionResult;
    const attachmentBytes = Buffer.from("user brief must stay outside submitted changes");
    const attachmentId = "attachment:" + "a".repeat(64);
    const attachment = { attachmentId, versionId: attachmentId + ":v1", safeName: "brief.txt",
      detectedMediaType: "text/plain", byteLength: attachmentBytes.length,
      contentDigest: "sha256:" + createHash("sha256").update(attachmentBytes).digest("hex") };
    const approvedModel = Buffer.from("fixture GLB");
    const reviewedAsset = { assetId: "aca0664e-7d1c-47d7-9ea2-54e43340be78", revision: 2, reviewVersion: 9,
      purpose: "implementation", sha256: createHash("sha256").update(approvedModel).digest("hex") };
    reviewedAsset.projectPath = reviewedProjectPath(reviewedAsset);
    const workItemId = "task:" + name;
    const managerTask = { assignedByAgentId: "manager", kind: "implementation", action: "work", artifactPolicy,
      summary: "Perform the exact provider-free smoke fixture", acceptanceCriteria: ["Fixture commit is captured"],
      evidenceRequirements: ["Real Git commit and exact workspace"], stopCondition: "Return after fixture capture",
      ...(name === "work" ? { inputAttachments: [attachment], reviewedAssets: [reviewedAsset] } : {}),
      git: { repositoryId: binding.repositoryId, repositoryGeneration: 1, baseCommit: binding.initialCommit,
        ...(name === "rewrite" ? { historyPolicy: "rewrite" } : {}),
        operation: source ? "integration" : "work",
        ...(source ? { targetRef: binding.integrationRef, expectedTargetCommit: binding.initialCommit,
          sourceCandidates: [{ candidateId: source.candidateId, commitSha: source.commitSha }] } : {}) } };
    const input = { tenantId: "local", projectId: "project", journeyId: "journey", workKind: "implementation", workItemId,
      managerTask, planVersion: { id: "plan", ordinal: 1, contentHash: "sha256:plan",
        requirementSetBinding: { tenantId: "local", projectId: "project", requirementSetId: "requirements",
          requirementSetVersionId: "requirements-v1", requirementSetOrdinal: 1, requirementSetContentHash: "sha256:requirements" },
        content: { objectiveRef: "message:objective", templateKind: "softwareDelivery", templateVersion: "software-delivery-v1",
          milestones: [], features: [], tasks: [{ taskId: workItemId, taskKey: "TASK-1", taskHash: "sha256:task",
            milestoneId: "milestone", featureId: "feature", kind: "implementation", titleRef: "title:Fixture",
            descriptionRef: "description:Fixture", requirementKeys: [], acceptanceCriterionKeys: [] }],
          assumptions: [], openQuestions: [] } } };
    const taskContext = { workItemId, workItemKey: "TASK-1", lifecycle: "IN_PROGRESS", workItemVersion: 4,
      outcomeRef: "description:Fixture", scope: { tenantId: "local", projectId: "project", journeyId: "journey",
        planVersionId: "plan", taskId: workItemId, workKind: "implementation" }, requirementRefs: [], acceptanceCriteriaRefs: [],
      dependencyWorkItemIds: [], decisionAndSourceRefs: ["FR-GIT-001"], expectedArtifactKinds: ["result"], requiredCheckKeys: [],
      constraints: ["authority:work-item-ledger"], escalationRef: "manager", managerTask };
    const capabilities = await new FakeAgentBackend().capabilities();
    capabilities[0].runtime.runtimeId = "codex";
    const backend = new FakeAgentBackend({ backendId: "fixture", capabilities: capabilities.map((capability) => ({ ...capability, backendId: "fixture" })) });
    const start = backend.start.bind(backend);
    backend.start = async (request) => {
      manifest = request.manifest;
      assert.equal(manifest.workspace.branch, lease.gitAttempt.branch);
      assert.equal(manifest.workspace.baseSha, binding.initialCommit);
      assert.equal(manifest.workspace.historyPolicy, name === "rewrite" ? "rewrite" : undefined);
      assert.equal(manifest.workspace.initialHead, binding.initialCommit);
      assert.equal(manifest.workspace.repository, binding.repositoryId);
      assert.equal(manifest.workspace.fence, lease.assignment.fence);
      assert.equal(manifest.workspace.worktreePath, lease.path);
      const repositoryLine = request.instruction.split("\n").find(line => line.startsWith("PROJECT_REPOSITORY_JSON="));
      assert.ok(repositoryLine, "every artifact policy receives the authoritative selected repository");
      assert.match(request.instruction, /For current work Tasks, submit source first; settlement or acceptance integrates it into root's target before closure/u,
        "the provisioned repository rules admit source before settlement integrates it");
      assert.match(request.instruction, /targetRef alone does not require an independent root merge/u);
      assert.match(request.instruction, /For an explicitly assigned native merge/u);
      assert.doesNotMatch(request.instruction, /Completion validates the taskWorkspace candidate first, then separately verifies that exact candidate is contained in root's target ref/u);
      assert.deepEqual(JSON.parse(repositoryLine.slice("PROJECT_REPOSITORY_JSON=".length)), {
        root: (await custody.nativeRepository("project")).root, targetRef: binding.integrationRef,
        taskWorkspace: lease.path, access: "readWrite",
      });
      assert.ok(manifest.workspace.writePaths.includes(binding.workspaceRoot),
        "the local writable owner can deliver directly to the existing project repository");
      assert.equal(git(lease.path, ["symbolic-ref", "--short", "HEAD"]), lease.gitAttempt.branch);
      assert.deepEqual(await readFile(join(lease.gitAttempt.gitCommonDirectory, "config")), initialConfig, "bridge must not alter fenced Git config");
      assert.equal(git(lease.path, ["status", "--porcelain=v2", "--untracked-files=all"]),
        name === "work" ? "? " + reviewedAsset.projectPath : "", "only project assets are visible to Git");
      if (name === "work") {
        assert.ok(join(lease.path, reviewedAssetDirectory(reviewedAsset), "feedback.json").length < 260);
        assert.deepEqual(await readFile(join(lease.path, reviewedAssetDirectory(reviewedAsset), "model.glb")), approvedModel);
        assert.deepEqual(await readFile(join(lease.path, reviewedAsset.projectPath)), approvedModel);
        git(lease.path, ["add", "--", reviewedAsset.projectPath]);
        // ADR-076: each input copy has an ID-derived name that keeps its extension.
        assert.deepEqual(await readFile(join(lease.path, "inputs", encodeURIComponent(attachmentId), `brief-${"a".repeat(64)}.txt`)), attachmentBytes);
        assert.match(await readFile(join(lease.gitAttempt.gitCommonDirectory, "info", "exclude"), "utf8"), /^\/inputs\/$/mu);
      }
      const packet = JSON.parse(await readFile(join(lease.path, ".orchestra", "TASK.json"), "utf8"));
      assert.deepEqual(packet.task.managerTask.git, managerTask.git);
      assert.deepEqual(packet.task.managerTask.reviewedAssets, managerTask.reviewedAssets);
      if (name === "work" && process.platform === "win32") {
        // Run the provisioned launcher's offline help path at the installed directory depth.
        const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          !["path", "orchestra_agent_bridge_url", "orchestra_agent_bridge_token"].includes(key.toLowerCase())));
        environment.PATH = [join(lease.path, ".orchestra"), dirname(process.execPath), process.env.PATH ?? process.env.Path ?? ""].join(delimiter);
        const help = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
          '$ErrorActionPreference = "Stop"; orchestra-agent --help; exit $LASTEXITCODE'],
        { cwd: lease.path, env: environment, windowsHide: true, shell: false, encoding: "utf8", timeout: 15_000 });
        assert.equal(help.status, 0, "production-depth bare launcher help failed: " + (help.error?.code ?? help.stderr));
        assert.match(help.stdout, /orchestra-agent/u);

        const metrics = (await readFile(join(lease.path, ".orchestra", "COMMAND_METRICS.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
        assert.deepEqual(metrics.map(({ category, exitCode }) => ({ category, exitCode })), [{ category: "HELP", exitCode: 0 }]);
      }
      assert.equal(lease.path.length, 198);
      assert.equal(join(lease.path, ".orchestra", "orchestra-agent.cmd").length, 229);
      if (source) git(lease.path, ["merge", "--ff-only", source.commitSha]);
      if (name !== "unchanged") {
        await writeFile(join(lease.path, name + ".txt"), name + " committed\n");
        git(lease.path, ["add", "--", name + ".txt"]);
      }
      if (name === "local-evidence") {
        await mkdir(join(lease.path, "docs", "analysis", "review"), { recursive: true });
        // Incompressible data makes the former full binary diff exceed both
        // the 64 MiB snapshot allowance and the process-output buffer.
        const pattern = Buffer.alloc(1024 * 1024);
        let seed = 0x12345678;
        for (let index = 0; index < pattern.length; index += 1) {
          seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
          pattern[index] = seed & 255;
        }
        const binaries = Array.from({ length: 3 }, (_, index) => `docs/analysis/older-capture-${index}.bin`);
        for (const path of binaries) {
          const binary = await open(join(lease.path, ...path.split("/")), "wx");
          try {
            for (let index = 0; index < 24; index += 1) await binary.write(pattern);
          } finally { await binary.close(); }
        }
        const paths = Array.from({ length: 146 }, (_, index) => `docs/analysis/review/capture-${index}.png`);
        await writeFile(join(lease.path, name + ".txt"), `Retained checkout: ${lease.path}\nP0: ${paths[0]}\nP1: ${paths[1]}\n${paths.join("\n")}\n`);
        git(lease.path, ["add", "--", name + ".txt", ...binaries]);
        await Promise.all(paths.map(path => writeFile(join(lease.path, ...path.split("/")), Buffer.alloc(1024, 7))));
      }
      if (name === "work") {
        await copyFile(process.platform === "win32" ? join(process.env.SYSTEMROOT, "System32", "where.exe") : "/usr/bin/false", join(lease.path, "git.exe"));
        git(lease.path, ["add", "--", "git.exe"]);
      }
      if (name !== "unchanged") git(lease.path, ["commit", "--quiet", "-m", "bounded pool smoke"]);
      if (name === "native") {
        const target = await custody.nativeRepository("project");
        assert.equal(target.root, binding.workspaceRoot);
        git(target.root, ["merge", "--ff-only", "--no-overwrite-ignore", lease.gitAttempt.branch]);
        git(target.root, ["push", "origin", target.targetRef], "local");
      }
      if (name === "rewrite") {
        const alternate = git(lease.path, ["commit-tree", `${binding.initialCommit}^{tree}`, "-m", "separate upstream"]);
        git(lease.path, ["rebase", "--onto", alternate, binding.initialCommit, lease.gitAttempt.branch]);
        await assert.rejects(captureTaskGitEvidence({ ...manifest, workspace: { ...manifest.workspace, historyPolicy: "preserve" } }), /TASK_GIT_EVIDENCE_CAPTURE_FAILED/u);
      }
      if (artifactPolicy === "projectOutput") await writeFile(join(lease.path, "output", "artifact.txt"), "fixture artifact\n");
      evidence = await captureTaskGitEvidence(manifest);
      assert.equal(evidence.commitSha, git(lease.path, ["rev-parse", "HEAD"]));
      assert.equal(manifest.expectedEvidence.gitScope, "committedHead");
      assert.equal(evidence.workspace.observation, "committedHead");
      assert.equal(evidence.patch, null, "a conversational turn does not export local files or Output");
      return start(request);
    };
    backend.enqueueStartEvents([{ type: "MessageDelta", text: "Fixture completed", provisional: true },
      { type: "TaskCompleted", summaryCode: "completed", result: {} }]);
    const factory = new AgentBackendPersistentSessionFactory({ backendId: "fixture", backend });
    let authorityCurrent = name !== "work";
    const executor = new LocalCodingAgentWorkExecutor({ agentId: "agent:" + name, lineageId: "lineage:" + name,
      executorId: "executor:" + name, workspace: pool, now: () => NOW, parentEnvironment: {}, executionBackendId: "fixture",
      async readReviewedAsset(projectId, selected) {
        assert.equal(name, "work");
        assert.equal(projectId, "project");
        assert.equal(authorityCurrent, true);
        assert.deepEqual(selected, reviewedAsset);
        return { model: approvedModel, feedback: "[]" };
      },
      projectInputAttachments: { /** Return only the fixture attachment requested by its admitted ID. */
      async readBytes(request) { assert.equal(request.attachmentId, attachmentId); return attachmentBytes; } },
      profile: { runtimeKind: "codex-cli", program: "unused-no-provider",
        target: { runtimeKind: "codex-cli", packageOrBinaryVersion: "fixture", configurationDigest: "fixture", configuredModel: "fake-model" },

        /** Provide a fixed prompt for the fake persistent backend; no provider executable runs. */
        buildTaskPrompt() { return "provider-free fixture"; }, },
      agentBridgeEndpoint: () => "http://127.0.0.1:1",
      agentBridge: { /** Issue fixture bridge credentials without opening an HTTP listener. */
      async provision() { return { subjectId: "fixture", bearerToken: "fixture-only" }; },
        /** Simulate a revoked queued assignment until the case restores its current authority. */
        async validateTaskAuthority(packet) {
          assert.equal(packet.task.workItemId, workItemId);
          if (!authorityCurrent) throw new Error("CONSULTANT_TASK_BINDING_STALE");
        },

        /** Supply the typed completion that settles the fake backend turn. */
        latestUpdate() { return { kind: "submission", summary: "Fixture completed", artifactRefs: [], checkRefs: [], evidenceRefs: [], risks: [] }; },

        /** Accept fixture credential revocation; no external credential was issued. */
        async revoke() {} },
      persistentSessionFactory: { /** Capture session options and omit the checkpoint fetch because this fixture has no bridge HTTP server. */
      open(config) {
        openConfig = config;

        const { workingSetCheckpointStatus: _, ...withoutStatusFetch } = config;
        return factory.open(withoutStatusFetch);
      } },
    });
    let lease;
    try {
      const assignment = await executor.assign(input);
      lease = pool.load(workItemId, assignment);
      initialConfig = await readFile(join(lease.gitAttempt.gitCommonDirectory, "config"));
      assert.equal((await lstat(join(lease.path, ".git"))).isFile(), true);
      if (!authorityCurrent) {
        await assert.rejects(executor.execute({ ...input, assignment, taskContext }), /CONSULTANT_TASK_BINDING_STALE/u);
        await assert.rejects(lstat(join(lease.path, ".orchestra", "TASK.json")), { code: "ENOENT" });
        await assert.rejects(lstat(join(lease.path, "output")), { code: "ENOENT" });
        assert.deepEqual(await readFile(join(lease.gitAttempt.gitCommonDirectory, "config")), initialConfig);
        await assert.rejects(lstat(join(lease.path, reviewedAssetDirectory(reviewedAsset))), { code: "ENOENT" });
        await assert.rejects(lstat(join(lease.path, reviewedAsset.projectPath)), { code: "ENOENT" });
        assert.equal(manifest, undefined, "revoked queued Task cannot launch a provider");
        authorityCurrent = true;
      }
      try {
        executionResult = await executor.execute({ ...input, assignment, taskContext });
      } catch (error) {
        // Preserve fixture assertion details through the session's sanitized error wrapper.
        throw new Error(`Git pool ${name}: ${(error.cause ?? error).stack}`, { cause: error });
      }
      assert.deepEqual(openConfig.gitWorkspace, { repositoryId: binding.repositoryId, branch: lease.gitAttempt.branch,
        gitDirectory: lease.gitAttempt.gitDirectory, gitCommonDirectory: lease.gitAttempt.gitCommonDirectory,
        baseCommit: binding.initialCommit, fence: assignment.fence,
        ...(name === "rewrite" ? { historyPolicy: "rewrite" } : {}) });
      assert.ok(openConfig.additionalWritableDirectories.includes(binding.workspaceRoot));
      assert.ok(openConfig.additionalWritableDirectories.includes(lease.gitAttempt.gitCommonDirectory));
      assert.equal(manifest.workspace.gitCommonDirectory, lease.gitAttempt.gitCommonDirectory);
      assert.equal(manifest.workspace.gitDirectory, lease.gitAttempt.gitDirectory);
      captured = await pool.capture(lease);
      assert.equal(captured.head, evidence.commitSha);
      assert.equal(captured.observation, "committedHead");
      assert.equal(captured.patch.length, 0, "native Git source is not exported as a binary patch");
      assert.equal(executionResult.artifactRefs.some(ref => ref.startsWith("artifact:workspace-diff:")), false,
        "completion does not claim that a source patch was stored");
      assert.match(executionResult.contentHash, /^sha256:[a-f0-9]{64}$/u);
      await assert.rejects(pool.capture({ ...lease, gitAttempt: { ...lease.gitAttempt, gitCommonDirectory: root } }),
        /PROJECT_GIT_WORKTREE_BINDING_CHANGED/u, "metadata-only completion still validates its exact source binding");
      const outputRoot = await pool.workingOutputRoot(assignment.attemptId);
      const candidate = await custody.seal({ projectId: "project", workItemId, agentId: assignment.agentId,
        attemptId: assignment.attemptId, fence: assignment.fence, git: managerTask.git, workspace: lease.path,
        reviewedAssets: managerTask.reviewedAssets, ...(outputRoot === undefined ? {} : { allowedOutputRoot: outputRoot }) });
      assert.equal(candidate.commitSha, evidence.commitSha);
      if (outputRoot !== undefined) assert.equal(await realpath(join(lease.path, "output")), await realpath(outputRoot));
      outcomes.push({ check: name + ": production assign/provision/manifest/commit/evidence/capture/seal", passed: true,
        repositoryId: manifest.workspace.repository, branch: manifest.workspace.branch,
        base: manifest.workspace.baseSha, head: captured.head, artifactPolicy });
      return { lease, candidate, outputRoot, reviewedAssets: managerTask.reviewedAssets };
    } finally { await executor.dispose(); }
  }
} finally {
  const actual = await realpath(root);
  const suffix = relative(await realpath(tmpdir()), actual);
  assert.ok(!isAbsolute(suffix) && /^orchestra-git-pool-smoke-[^\\/]+$/u.test(suffix));
  await rm(actual, { recursive: true, force: true });
}

}

/** Run hardened Git in a temporary repository with fixed author metadata and explicit transport allowance. */
function git(workspace, args, transport = "none") {
  const result = spawnSync("git", hardenedGitArguments(["-C", workspace, ...args], transport), { cwd: dirname(process.execPath), windowsHide: true, shell: false, encoding: "utf8",
    env: { ...hardenedGitEnvironment(process.env), GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@orchestra.invalid",
      GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@orchestra.invalid", GIT_AUTHOR_DATE: NOW, GIT_COMMITTER_DATE: NOW } });
  assert.equal(result.status, 0, "fixture Git " + args[0] + " failed: " + result.stderr);
  return result.stdout.trim();
}
