// Verifies local Git workspace custody, history, publication, and path safety.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { fork, spawn, spawnSync } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { existsSync, renameSync, symlinkSync } from "node:fs";
import { chmod, copyFile, mkdtemp, mkdir, open, readFile, writeFile, lstat, realpath, readdir, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, isAbsolute, resolve, toNamespacedPath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { LocalProjectGitWorkspace, ProjectGitWorkspaceError, readWhileFolderSettles, observeOwnedGitCommand, linkImmutableGitObject } from "../../../../dist/infrastructure/runtime/local-project-git-workspace.js";
import { FakeGitProcess } from "../../../../../testkit/src/index.mjs";
import { parseProjectGitMergeConflict, PROJECT_GIT_MERGE_CONFLICT_BYTES } from "../../../../dist/ports/index.js";
import { LocalProjectCheckRunner, checkEnvironment } from "../../../../dist/infrastructure/runtime/local-project-check-runner.js";
import { startManagedCommand } from "../../../../../app/src-tauri/scripts/managed-command-process.mjs";
import { prepareNativeCommandTestSupervisor } from "../../../../../app/src-tauri/test-support/native-command-fixture.mjs";
import { verifyNativeTaskScratchEnvironment } from "../../../../../app/src-tauri/test-support/native-task-scratch-fixture.mjs";
import { hardenedGitArguments, hardenedGitEnvironment } from "../../../../dist/infrastructure/runtime/hardened-git.js";
import { captureTaskGitEvidence } from "../../../../dist/infrastructure/runtime/task-git-evidence.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const NOW = "2026-09-08T12:00:00.000Z";

/** Verify relocation inside the existing custody scenario, with a focused entry point for repair validation. */
export async function verifyDataRootRelocationContract() {
  await assertContractCase("ADR-329/FR-GIT-001/FR-RUNTIME-008: relocation resolves private custody while preserving external folders, unfinished work and immutable identity", () => relocationFixture(async ({ root, previousRoot, currentRoot, custody, relocated }) => {
    const selected = join(root, "selected"); await mkdir(selected);
    git(selected, ["init", "--quiet", "--initial-branch", "main"]);
    await commit(selected, "baseline.md", "existing selected repository\n");
    const binding = await custody.prepareProject({ projectId: "selected", repositoryId: "repo:selected", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: selected, workspaceRoot: selected });
    const managed = await custody.prepareProject({ projectId: "managed", repositoryId: "repo:managed", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "relocated", "builder"), attempt = await custody.allocateForExecution(input);
    await writeFile(join(attempt.workspace, "unfinished.txt"), "preserve unfinished work\n");
    await writeFile(join(attempt.workspace, "staged.txt"), "preserve the index\n");
    git(attempt.workspace, ["add", "--", "staged.txt"]);
    const originalIndex = git(attempt.workspace, ["diff", "--cached", "--name-only"]);
    const projectDirectory = join(previousRoot, "private", createHash("sha256").update(binding.projectId).digest("hex"));
    const originalBinding = await readFile(join(projectDirectory, "binding.json"));
    await rename(previousRoot, currentRoot);
    await assert.rejects(relocated(false).readProject(binding.projectId), /PROJECT_GIT_BINDING_INVALID/u);
    const restarted = relocated(), observed = await restarted.readProject(binding.projectId);
    assert.equal(observed.workspaceRoot, binding.workspaceRoot, "an external selected folder is never remapped");
    assert.equal(observed.repositoryPath, binding.repositoryPath.replace(previousRoot, currentRoot));
    assert.equal(observed.currentCommit, binding.currentCommit);
    const managedObserved = await restarted.readProject(managed.projectId);
    assert.equal(managedObserved.workspaceRoot, managed.workspaceRoot.replace(previousRoot, currentRoot));
    await restarted.restoreAttempt(attempt);
    const retained = await restarted.readRetainedAttempt({ projectId: binding.projectId, workItemId: input.workItemId,
      agentId: input.agentId, git: input.git });
    assert.equal(retained.workspace, attempt.workspace);
    assert.equal(git(attempt.workspace, ["diff", "--cached", "--name-only"]), originalIndex);
    assert.equal(await readFile(join(attempt.workspace, "unfinished.txt"), "utf8"), "preserve unfinished work\n");
    const relocatedBindingPath = join(currentRoot, "private", createHash("sha256").update(binding.projectId).digest("hex"), "binding.json");
    assert.deepEqual(await readFile(relocatedBindingPath), originalBinding, "the original requestDigest and record bytes are preserved");
    const foreign = JSON.parse(originalBinding); foreign.repositoryPath = join(previousRoot, "private", "foreign", "repository.git");
    await writeFile(relocatedBindingPath, JSON.stringify(foreign));
    await assert.rejects(relocated().readProject(binding.projectId), /PROJECT_GIT_BINDING_INVALID/u,
      "relocation cannot turn another repository into this project's custody");
  }));
  await assertContractCase("ADR-329/FR-GIT-001/NFR-REL-001: a pending publication keeps its original receipt and completes once across relocation", () => relocationFixture(async ({ previousRoot, currentRoot, custody, relocated }) => {
    const binding = await custody.prepareProject({ projectId: "publication", repositoryId: "repo:publication", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "publication-source", "builder"), attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "delivered.txt", "preserved publication\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    const operation = { operationId: "publication:relocation", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit, requestedAt: NOW };
    let validations = 0;
    await assert.rejects(custody.mergeCandidate(operation, async () => {
      if (++validations === 2) throw new Error("FIXTURE_STOP_BEFORE_EFFECTS");
    }), /FIXTURE_STOP_BEFORE_EFFECTS/u);
    const receiptSuffix = join("private", createHash("sha256").update(binding.projectId).digest("hex"), "workspace-publications",
      createHash("sha256").update(operation.operationId).digest("hex") + ".json");
    const originalReceipt = await readFile(join(previousRoot, receiptSuffix));
    await rename(previousRoot, currentRoot);
    const result = await relocated().mergeCandidate(operation, async () => {});
    assert.equal(result.status, "applied");
    assert.equal(await readFile(join(binding.workspaceRoot.replace(previousRoot, currentRoot), "delivered.txt"), "utf8"), "preserved publication\n");
    assert.equal((await relocated().mergeCandidate(operation, async () => {})).status, "alreadyApplied");
    assert.deepEqual(await readFile(join(currentRoot, receiptSuffix)), originalReceipt, "receipt tokens and original coordinates are not rewritten");
  }));
}

/** P10LOCALGITSIZE-01: native Git owns local history; only explicit copied snapshots have a total byte budget. */
export async function verifyNativeGitSizeBoundaryContract() {
  await assertContractCase("P10LOCALGITSIZE-01/FR-GIT-001/004/PM-125: old tracked evidence never blocks a small local report, later Task or recovery", () => fixture(async ({ root, custody, restart, onCreateId }) => {
    const mebibyte = 1024 * 1024, source = join(root, "local-review");
    await mkdir(join(source, "docs", "analysis"), { recursive: true });
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    // Total is just below the snapshot 64 MiB bound, including an inherited file above the content-read bound.
    for (const [name, size, fill] of [["old-native.png", 31 * mebibyte, 3], ["old-browser.png", 29 * mebibyte, 5],
      ["old-review.png", 4 * mebibyte - 1024, 7]]) {
      await commit(source, "docs/analysis/" + name, Buffer.alloc(size, fill));
    }
    const binding = await custody.prepareProject({ projectId: "local-review", repositoryId: "repo", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: source });
    assert.equal(binding.mode, "selected");
    const input = task(binding, "local-review", "reviewer"), attempt = await custody.allocateForExecution(input);
    const imageDirectory = join(attempt.workspace, "docs", "review-captures"), image = Buffer.alloc(512 * 1024, 11);
    await mkdir(imageDirectory, { recursive: true });
    const imageNames = Array.from({ length: 146 }, (_, index) => "route-" + index.toString().padStart(3, "0") + ".png");
    for (const name of imageNames) await writeFile(join(imageDirectory, name), image);
    const reportPath = "docs/analysis/review.md";
    const report = "# Review\n\nScreenshot evidence is local at " + imageDirectory + "\n" + "Finding details.\n".repeat(150);
    await commit(attempt.workspace, reportPath, report);
    const submit = { ...input, workspace: attempt.workspace, repositoryChanges: { mode: "commit", paths: [reportPath] } };
    const candidate = await custody.seal(submit);
    assert.deepEqual(candidate.changedPaths, [reportPath], "146 local screenshots are not part of the Git submission");
    assert.deepEqual(await restart().readCandidate(binding.projectId, candidate.candidateId), candidate);
    assert.deepEqual(await restart().seal(submit), candidate, "the immutable receipt replays above the snapshot budget");
    assert.equal((await custody.readCandidateChanges(binding.projectId, candidate.candidateId)).filesChanged, 1);
    assert.equal(Buffer.from(await custody.readFile(binding.projectId, candidate.commitSha, reportPath)).toString(), report);
    const operation = { operationId: "merge:local-review", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit, requestedAt: NOW };
    const merged = await custody.mergeCandidate(operation, async () => {});
    assert.equal(merged.status, "applied");
    assert.equal((await restart().mergeCandidate(operation, async () => {})).status, "alreadyApplied");
    const refreshed = await restart().refreshUpstream({ projectId: binding.projectId, receiptId: "refresh:local-review",
      sourceRef: binding.integrationRef, expectedSourceCommit: merged.commitSha, sourceVersion: 1 });
    assert.equal(refreshed.commitSha, merged.commitSha, "refresh does not rescan the inherited 31 MiB image or apply the snapshot 64 MiB budget");
    // A later native Task still starts, including recovery after checkout copying completed but before the workspace receipt.
    const next = task(await custody.readProject(binding.projectId), "later-review", "builder");
    let interruptedWorkspace;
    const interrupt = () => {
      const workspaces = git(binding.workspaceRoot, ["worktree", "list", "--porcelain"]).split("\n")
        .filter(line => line.startsWith("worktree ")).map(line => resolve(line.slice(9)));
      const created = workspaces.find(path => path !== resolve(binding.workspaceRoot) && path !== resolve(attempt.workspace));
      if (created !== undefined && existsSync(gitPath(created, "index"))) {
        interruptedWorkspace = created;
        throw new Error("fixture stopped before large-workspace receipt");
      }
      onCreateId(interrupt);
    };
    onCreateId(interrupt);
    await assert.rejects(custody.allocate(next), /fixture stopped/u);
    assert.ok(interruptedWorkspace);
    await writeFile(join(interruptedWorkspace, "unfinished.txt"), "preserve recovery notes\n");
    const inheritedPath = join(interruptedWorkspace, "docs", "analysis", "old-native.png");
    const changeTail = async (value) => {
      const handle = await open(inheritedPath, "r+");
      try { await handle.write(Buffer.from([value]), 0, 1, 31 * mebibyte - 1); } finally { await handle.close(); }
    };
    await changeTail(9);
    await assert.rejects(restart().allocate(next), /PROJECT_GIT_WORKSPACE_CHANGED_DURING_CREATION/u,
      "recovery compares every byte, including the tail of a large inherited file, and preserves a divergent copy");
    assert.equal((await readFile(inheritedPath)).at(-1), 9);
    await changeTail(3);
    const recovered = await restart().allocateForExecution(next);
    assert.equal(recovered.workspace, interruptedWorkspace);
    assert.equal(await readFile(join(recovered.workspace, "unfinished.txt"), "utf8"), "preserve recovery notes\n");
    await commit(recovered.workspace, "follow-up.md", "The next Task runs normally.\n");
    const later = await restart().seal({ ...next, workspace: recovered.workspace });
    assert.deepEqual(later.changedPaths, ["follow-up.md"]);
    for (const name of imageNames) assert.deepEqual(await readFile(join(imageDirectory, name)), image, "all local screenshots stay untouched");
    assert.equal(git(binding.workspaceRoot, ["ls-tree", "-r", "--name-only", "HEAD"]).includes("review-captures/"), false);
    assert.equal(existsSync(join(binding.workspaceRoot, "docs", "review-captures")), false, "local captures were not copied into the project target");
    // Newly introduced credentials and links still fail upstream admission, even above the former aggregate cap.
    await commit(source, "config.ini", "access_token = " + "t".repeat(24) + "\n");
    const secret = { projectId: binding.projectId, receiptId: "refresh:secret", sourceRef: binding.integrationRef,
      expectedSourceCommit: git(source, ["rev-parse", "HEAD"]), sourceVersion: 2 };
    await assert.rejects(custody.refreshUpstream(secret), /PROJECT_GIT_CHANGES_NEED_REPAIR/u);
    git(source, ["reset", "--quiet", "--hard", "HEAD~1"]);
    const linkBlob = git(source, ["hash-object", "-w", "--stdin"], "../../outside\n");
    git(source, ["update-index", "--add", "--cacheinfo", "120000," + linkBlob + ",link.txt"]);
    git(source, ["commit", "--quiet", "-m", "fixture link"]);
    await assert.rejects(custody.refreshUpstream({ ...secret, receiptId: "refresh:link", expectedSourceCommit: git(source, ["rev-parse", "HEAD"]) }),
      /PROJECT_GIT_CHANGES_NEED_REPAIR/u);
  }));
  await assertContractCase("P10LOCALGITSIZE-01/FR-GIT-001/004: native managed-root Task deltas over 64 MiB submit and merge while a real folder import remains bounded", () => fixture(async ({ root, custody, restart }) => {
    const mebibyte = 1024 * 1024;
    const binding = await custody.prepareProject({ projectId: "large-delta", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    assert.equal(binding.mode, "managed");
    const input = task(binding, "large-delta", "builder"), attempt = await custody.allocateForExecution(input);
    const paths = ["asset-a.bin", "asset-b.bin", "asset-c.bin"];
    for (const [index, path] of paths.entries()) await commit(attempt.workspace, path, Buffer.alloc(23 * mebibyte, index + 1));
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    assert.deepEqual(candidate.changedPaths, paths);
    assert.deepEqual(await restart().readCandidate(binding.projectId, candidate.candidateId), candidate);
    assert.equal((await custody.mergeCandidate({ operationId: "merge:large-delta", projectId: binding.projectId,
      candidateId: candidate.candidateId, repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit, requestedAt: NOW }, async () => {})).status, "applied");
    const next = await restart().allocateForExecution(task(await custody.readProject(binding.projectId), "next-large-delta", "builder"));
    assert.equal((await lstat(join(next.workspace, paths[2]))).size, 23 * mebibyte);
    const plain = join(root, "copied-folder"); await mkdir(plain);
    for (const [index, path] of paths.entries()) await writeFile(join(plain, path), Buffer.alloc(23 * mebibyte, index + 1));
    await assert.rejects(custody.prepareProject({ projectId: "copied-folder", repositoryId: "copied-folder", repositoryGeneration: 1,
      sourceKind: "files", sourceRoot: plain }), /PROJECT_GIT_TREE_LIMIT/u, "an actual byte-copy import retains the 64 MiB snapshot bound");
    assert.equal(await custody.readProject("copied-folder"), undefined);
    for (const path of paths) assert.equal((await lstat(join(plain, path))).size, 23 * mebibyte);
  }));
}

/** P10LOCALGITTREE-01: committed native trees are source identity, not fresh folder captures. */
export async function verifyNativeTreeAdmissionContract() {
  await assertContractCase("P10LOCALGITTREE-01/FR-GIT-001/002/004/PM-125: a 20,818-entry local import submits, publishes and supports later work while a real folder capture stays bounded", () => fixture(async ({ custody, options, restart }) => {
    const binding = await custody.prepareProject({ projectId: "native-large-tree", repositoryId: "repo:tree", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "import-property-designs", "builder"), attempt = await custody.allocateForExecution(input);
    const content = "local source fixture\n", blob = git(attempt.workspace, ["hash-object", "-w", "--stdin"], content);
    const questions = Array.from({ length: 15_743 }, (_, index) => `public/questions/question-${String(index).padStart(5, "0")}.json`);
    const oldQuestions = Array.from({ length: 4_918 }, (_, index) => `public/questions-old/question-${String(index).padStart(5, "0")}.json`);
    const other = ["README.md", "source-note.txt", ...Array.from({ length: 155 }, (_, index) => `src/imported/source-${String(index).padStart(3, "0")}.txt`)];
    const paths = [...questions, ...oldQuestions, ...other].sort();
    assert.equal(paths.length, 20_818);
    // Git plumbing creates one independent upstream tree efficiently, without 20,818 filesystem writes or commits.
    git(attempt.workspace, ["read-tree", "--empty"]);
    git(attempt.workspace, ["update-index", "-z", "--index-info"], paths.map(path => `100644 ${blob}\t${path}\0`).join(""));
    const tree = git(attempt.workspace, ["write-tree"]);
    // The imported history is independently larger than the copy budget while its current tree remains small.
    // Keep only one 28 MiB random buffer at a time; the archived blobs are absent from the upstream's final tree.
    let historicalTip;
    for (let index = 0; index < 10; index++) {
      const archived = git(attempt.workspace, ["hash-object", "-w", "--stdin"], randomBytes(28 * 1024 * 1024));
      const archivedTree = git(attempt.workspace, ["mktree"], `100644 blob ${archived}\thistorical.bin\n`);
      historicalTip = git(attempt.workspace, ["commit-tree", archivedTree,
        ...(historicalTip === undefined ? [] : ["-p", historicalTip]), "-m", `upstream history ${index}`]);
    }
    const upstream = git(attempt.workspace, ["commit-tree", tree, "-p", historicalTip, "-m", "independent upstream import"]);
    const imported = git(attempt.workspace, ["commit-tree", tree, "-p", input.git.baseCommit, "-p", upstream, "-m", "merge local upstream tree"]);
    git(attempt.workspace, ["update-ref", "refs/heads/imported-upstream", upstream]);
    git(attempt.workspace, ["update-ref", `refs/heads/${attempt.branch}`, imported, input.git.baseCommit]);
    git(attempt.workspace, ["-c", "pack.window=0", "-c", "pack.threads=1", "-c", "core.compression=0", "repack", "-a", "-d", "--quiet"]);
    const packDirectory = join(attempt.gitCommonDirectory, "objects", "pack");
    const packs = (await readdir(packDirectory)).filter(name => name.endsWith(".pack"));
    assert.equal(packs.length, 1);
    assert.ok((await lstat(join(packDirectory, packs[0]))).size > 256 * 1024 * 1024,
      "the independent imported source graph really exceeds the old pack-copy limit before its first admission");
    git(attempt.workspace, ["update-server-info"]);
    git(attempt.workspace, ["multi-pack-index", "write"]);
    assert.ok(existsSync(join(attempt.gitCommonDirectory, "objects", "info", "packs")));
    assert.ok(existsSync(join(packDirectory, "multi-pack-index")), "the source has Git-generated mutable acceleration metadata");
    assert.equal(git(attempt.workspace, ["show", "--no-patch", "--format=%P", imported]), `${input.git.baseCommit} ${upstream}`);
    assert.equal(git(attempt.workspace, ["rev-parse", `${upstream}^{tree}`]), git(attempt.workspace, ["rev-parse", `${imported}^{tree}`]));
    // Only the declared report path needs a working copy before admission. The source is the committed tree;
    // unrelated missing working files neither become an implicit capture nor change that exact source identity.
    await writeFile(join(attempt.workspace, "README.md"), content);
    const sourceIndex = await readFile(gitPath(attempt.workspace, "index"));
    const pending = join(attempt.workspace, "local-review-notes.txt");
    await writeFile(pending, "untracked review notes stay local\n");
    const explicit = { ...input, workspace: attempt.workspace, repositoryChanges: { mode: "commit", paths: ["README.md"], commitSha: imported } };
    const candidate = await custody.seal(explicit);
    assert.deepEqual(candidate.changedPaths, paths);
    assert.equal(candidate.commitSha, imported); assert.equal(candidate.treeSha, tree);
    assert.equal(existsSync(join(binding.repositoryPath, "objects", "info", "packs")), false,
      "native object retention never copies source mutable object metadata");
    assert.equal(existsSync(join(binding.repositoryPath, "objects", "pack", "multi-pack-index")), false);
    assert.deepEqual(await restart().readCandidate(binding.projectId, candidate.candidateId), candidate);
    assert.deepEqual(await restart().seal(explicit), candidate, "explicit source admission replays exactly above the folder capture count");
    assert.deepEqual(await restart().seal({ ...input, workspace: attempt.workspace,
      repositoryChanges: { mode: "commit", paths: ["README.md"] } }), candidate, "declared-path admission retains the full committed native result");
    assert.deepEqual(await readFile(gitPath(attempt.workspace, "index")), sourceIndex, "both admission paths preserve the source index");
    assert.equal(await readFile(pending, "utf8"), "untracked review notes stay local\n");
    const targetNote = join(binding.workspaceRoot, "human-untracked.txt");
    await writeFile(targetNote, "preserve user work\n");
    const operation = { operationId: "merge:native-large-tree", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit, requestedAt: NOW };
    const merged = await custody.mergeCandidate(operation, async () => {});
    assert.equal(merged.status, "applied");
    assert.equal((await restart().mergeCandidate(operation, async () => {})).status, "alreadyApplied");
    assert.deepEqual(git(binding.workspaceRoot, ["ls-files"]).split("\n"), paths, "publication keeps all 20,818 tracked paths");
    assert.equal((await readdir(join(binding.workspaceRoot, "public", "questions"))).length, 15_743);
    assert.equal((await readdir(join(binding.workspaceRoot, "public", "questions-old"))).length, 4_918);
    assert.equal((await readdir(join(binding.workspaceRoot, "src", "imported"))).length, 155);
    assert.equal(await readFile(join(binding.workspaceRoot, oldQuestions.at(-1)), "utf8"), content);
    assert.equal(await readFile(targetNote, "utf8"), "preserve user work\n");
    // A native Task starts from this inherited tree without applying a folder-capture count to its baseline.
    const edited = join(binding.workspaceRoot, "source-note.txt"); await writeFile(edited, "existing human edits\n");
    const laterInput = task(await restart().readProject(binding.projectId), "follow-up-property-designs", "same-builder");
    const checkoutCommands = [];
    const nextCustody = new ExecutingGitCustody({ ...options, spawnGit: (executable, args, spawnOptions) => {
      if (args.includes("checkout-index") && spawnOptions.env.GIT_INDEX_FILE !== undefined) checkoutCommands.push(args);
      return spawn(executable, args, spawnOptions);
    } });
    const laterAttempt = await nextCustody.allocateForExecution(laterInput);
    assert.ok(checkoutCommands.length > 1, "the inherited tree materializes under separate Git deadlines");
    assert.ok(checkoutCommands.every(args => args.includes("--stdin") && args.includes("-z") && !args.includes("--all")),
      "each passive checkout receives its own NUL-delimited batch");
    assert.deepEqual(git(laterAttempt.workspace, ["ls-files"]).split("\n"), paths);
    assert.equal(await readFile(join(laterAttempt.workspace, questions.at(-1)), "utf8"), content);
    await commit(laterAttempt.workspace, "follow-up.md", "one small follow-up in the inherited source tree\n");
    const later = await restart().seal({ ...laterInput, workspace: laterAttempt.workspace,
      repositoryChanges: { mode: "commit", paths: ["follow-up.md"] } });
    assert.deepEqual(later.changedPaths, ["follow-up.md"], "an inherited large tree is not the small Task's evidence inventory");
    assert.deepEqual(await restart().readCandidate(binding.projectId, later.candidateId), later);
    assert.equal((await restart().mergeCandidate({ ...operation, operationId: "merge:native-large-tree-follow-up",
      candidateId: later.candidateId, commitSha: later.commitSha, expectedTargetCommit: merged.commitSha }, async () => {})).status, "applied");
    assert.deepEqual(git(binding.workspaceRoot, ["ls-files"]).split("\n"), [...paths, "follow-up.md"].sort());
    assert.equal(await readFile(edited, "utf8"), "existing human edits\n");
    assert.equal(await readFile(targetNote, "utf8"), "preserve user work\n");
    assert.equal(await readFile(pending, "utf8"), "untracked review notes stay local\n");
    // The native checkout already materialized the files: reuse it to test an actual copied-folder import.
    await assert.rejects(custody.prepareProject({ projectId: "captured-large-tree", repositoryId: "repo:captured-tree", repositoryGeneration: 1,
      sourceKind: "files", sourceRoot: laterAttempt.workspace }), /PROJECT_GIT_TREE_LIMIT/u,
      "a real folder capture retains the default 10,000-file budget");
    assert.equal(await custody.readProject("captured-large-tree"), undefined);
    assert.deepEqual(git(laterAttempt.workspace, ["ls-files"]).split("\n"), [...paths, "follow-up.md"].sort());
  }));
}

/** P10LOCALGITTREE-01: native retention still requires stopped-process proof and strict source-object validation. */
export async function verifyNativeRetentionFailureContract() {
  await assertContractCase("P10LOCALGITTREE-01/FR-GIT-001/004/NFR-REL-001: concurrent immutable-object arrivals accept identical bytes and preserve a conflicting winner", () => fixture(async ({ root }) => {
    const left = join(root, "left-object"), right = join(root, "right-object");
    await writeFile(left, "immutable left object\n"); await writeFile(right, "different immutable right object\n");
    const same = join(root, "same-object");
    assert.deepEqual(await Promise.all([linkImmutableGitObject(left, same, true), linkImmutableGitObject(left, same, true)]), [true, true]);
    assert.equal(await readFile(same, "utf8"), "immutable left object\n");
    const destination = join(root, "contended-object");
    const results = await Promise.allSettled([linkImmutableGitObject(left, destination, true), linkImmutableGitObject(right, destination, true)]);
    const winner = results.findIndex(result => result.status === "fulfilled");
    assert.ok(winner >= 0); assert.equal(results[winner].value, true);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const rejected = results.find(result => result.status === "rejected");
    assert.equal(rejected.reason.reasonCode, "PROJECT_GIT_OBJECT_CONFLICT");
    assert.equal(await readFile(destination, "utf8"), await readFile(winner === 0 ? left : right, "utf8"), "the losing arrival never overwrites retained bytes");
    assert.equal(await readFile(left, "utf8"), "immutable left object\n");
    assert.equal(await readFile(right, "utf8"), "different immutable right object\n");
  }));
  for (const mode of ["fsck-refused", "stop-unconfirmed"]) {
    await assertContractCase(`P10LOCALGITTREE-01/FR-GIT-001/004/NFR-REL-001: native retention cannot bypass ${mode}`, () => fixture(async ({ custody, options }) => {
      const binding = await custody.prepareProject({ projectId: "retention-" + mode, repositoryId: "repo:retention", repositoryGeneration: 1, sourceKind: "empty" });
      const input = task(binding, "retention-failure", "builder"), attempt = await custody.allocateForExecution(input);
      await commit(attempt.workspace, "report.md", "a small committed source result\n");
      await writeFile(join(attempt.workspace, "local-notes.txt"), "preserve local notes\n");
      const sourceHead = git(attempt.workspace, ["rev-parse", "HEAD"]), index = await readFile(gitPath(attempt.workspace, "index"));
      const timers = new Map(); let sequence = 0, packChild, packRepository, fsckCalls = 0, started;
      const packStarted = new Promise(resolve => { started = resolve; });
      const owner = new ExecutingGitCustody({ ...options,
        schedule: (callback, delay) => { const id = ++sequence; timers.set(id, { callback, delay }); return id; },
        unschedule: id => timers.delete(id),
        spawnGit: (executable, args, spawnOptions) => {
          if (args.includes("pack-objects")) {
            assert.equal(packChild, undefined, "the failed native pack is never replayed");
            packRepository = args[args.indexOf("-C") + 1];
            packChild = new FakeGitProcess();
            queueMicrotask(() => {
              // Reuse one small chunk: stderr crosses the budget without a 256 MiB fixture or buffered stdout.
              const chunk = Buffer.alloc(4 * 1024 * 1024);
              for (let index = 0; index < 65; index++) packChild.stderr.write(chunk);
              if (mode === "fsck-refused") packChild.close(1);
              started();
            });
            return packChild;
          }
          if (args.includes("fsck")) {
            fsckCalls++; assert.ok(args.includes("--full") && args.includes("--strict"));
            const child = new FakeGitProcess(); queueMicrotask(() => child.close(1)); return child;
          }
          return spawn(executable, args, spawnOptions);
        },
      });
      const operation = owner.seal({ ...input, workspace: attempt.workspace,
        repositoryChanges: { mode: "commit", paths: ["report.md"], commitSha: sourceHead } })
        .then(() => assert.fail("an unverified native result was admitted"), error => error);
      try {
        await packStarted;
        assert.equal(packChild.kills, 1, "the output bound requests a single stop");
        if (mode === "stop-unconfirmed") {
          assert.equal(timers.size, 1, "only the stop-confirmation deadline remains");
          const [id, timer] = timers.entries().next().value; timers.delete(id); timer.callback();
        }
        const error = await operation;
        assert.equal(error.reasonCode, mode === "fsck-refused" ? "PROJECT_GIT_OPERATION_FAILED" : "PROJECT_GIT_OPERATION_LIMIT");
        assert.equal(fsckCalls, mode === "fsck-refused" ? 1 : 0, "unconfirmed termination never enters source retention");
        if (mode === "stop-unconfirmed") {
          assert.equal(error.terminationConfirmed, false);
          assert.equal(existsSync(packRepository), true, "an unconfirmed Git child retains its owned scratch");
        }
        assert.deepEqual(await custody.listCandidates(binding.projectId), [], "no candidate receipt is recorded after failed validation");
        assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), binding.currentCommit);
        assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), sourceHead);
        assert.deepEqual(await readFile(gitPath(attempt.workspace, "index")), index);
        assert.equal(await readFile(join(attempt.workspace, "local-notes.txt"), "utf8"), "preserve local notes\n");
      } finally { packChild?.close(); }
    }));
  }
}

/** P10LOCALGITHISTORY-01: native inspection borrows admitted local history; new copied history keeps its budget. */
export async function verifyNativeHistoryInspectionContract() {
  await assertContractCase("P10LOCALGITHISTORY-01/FR-GIT-001/004/PM-125: old history above 256 MiB never blocks a small local result, but a fresh import remains bounded", () => fixture(async ({ root, custody, restart }) => {
    const mebibyte = 1024 * 1024, historyBudget = 256 * mebibyte;
    const source = join(root, "local-history"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "baseline.md", "small live tree\n");
    await commit(source, "user.txt", "saved user text\n");
    const initial = await custody.prepareProject({ projectId: "local-history", repositoryId: "repo:history", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: source });
    // Ten unrelated random objects are genuinely larger than the history budget on disk. Each admitted increment stays
    // below it, and deleting the file before refresh keeps the selected tree and its content checks small.
    for (let index = 0; index < 10; index++) {
      await commit(source, "historical.bin", randomBytes(28 * mebibyte));
      git(source, ["rm", "--quiet", "--", "historical.bin"]);
      git(source, ["commit", "--quiet", "-m", "retain historical object " + index]);
      const head = git(source, ["rev-parse", "HEAD"]);
      const refreshed = await custody.refreshUpstream({ projectId: initial.projectId, receiptId: "history:" + index,
        sourceRef: initial.integrationRef, expectedSourceCommit: head, sourceVersion: index + 1 });
      assert.equal(refreshed.commitSha, head, "an incremental copy admits only the new below-budget history");
    }
    const binding = await custody.readProject(initial.projectId);
    const head = git(source, ["rev-parse", "HEAD"]);
    assert.equal(binding.currentCommit, head);
    assert.deepEqual(git(source, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n"), ["baseline.md", "user.txt"]);
    // One already-admitted pack is itself above the budget. Passive inspection must not read the complete pack into a
    // duplicate comparison buffer or charge its immutable bytes as a new transfer. Disable deltas/compression explicitly.
    for (const repository of [source, binding.repositoryPath]) {
      git(repository, ["-c", "pack.window=0", "-c", "pack.threads=1", "-c", "core.compression=0", "repack", "-a", "-d", "--quiet"]);
      const objects = join(repository === source ? join(source, ".git") : repository, "objects", "pack");
      const packs = (await readdir(objects)).filter(name => name.endsWith(".pack"));
      assert.equal(packs.length, 1, "fixture compacts its admitted graph into one actual pack");
      assert.ok((await lstat(join(objects, packs[0]))).size > historyBudget, "random historical bytes really cross the on-disk history budget");
    }
    const rootIndex = await readFile(gitPath(source, "index"));
    const localImage = randomBytes(1024);
    await writeFile(join(source, "local-screenshot.png"), localImage);
    await writeFile(join(source, "user.txt"), "unsaved user text\n");
    const before = git(source, ["status", "--porcelain", "--untracked-files=all"]);
    assert.equal((await restart().inspectWorkspace(source, true)).git, "dirty", "large history does not hide the local folder's actual state");
    assert.equal(git(source, ["rev-parse", "HEAD"]), head);
    assert.deepEqual(await readFile(gitPath(source, "index")), rootIndex, "passive inspection leaves the source index alone");
    const input = task(binding, "history-report", "reviewer"), attempt = await custody.allocateForExecution(input);
    const reportPath = "review.md", report = "# Review\n\nScreenshot evidence stays in the local folder.\n";
    await commit(attempt.workspace, reportPath, report);
    const commitSha = git(attempt.workspace, ["rev-parse", "HEAD"]);
    await writeFile(join(attempt.workspace, "unrelated-staged.txt"), "unfinished other work\n");
    git(attempt.workspace, ["add", "--", "unrelated-staged.txt"]);
    await writeFile(join(attempt.workspace, "local-evidence.png"), localImage);
    const taskIndex = await readFile(gitPath(attempt.workspace, "index"));
    const taskStatus = git(attempt.workspace, ["status", "--porcelain", "--untracked-files=all"]);
    const explicit = { ...input, workspace: attempt.workspace,
      repositoryChanges: { mode: "commit", paths: [reportPath], commitSha } };
    const candidate = await custody.seal(explicit);
    const legacy = { ...input, workspace: attempt.workspace, repositoryChanges: { mode: "commit", paths: [reportPath] } };
    assert.deepEqual(await restart().seal(legacy), candidate, "declared-path status checking also borrows large history without a whole-store copy");
    assert.deepEqual(await restart().readCandidate(binding.projectId, candidate.candidateId), candidate);
    assert.deepEqual(candidate.changedPaths, [reportPath]);
    assert.equal((await custody.readCandidateChanges(binding.projectId, candidate.candidateId)).filesChanged, 1);
    assert.equal(Buffer.from(await custody.readFile(binding.projectId, candidate.commitSha, reportPath)).toString(), report);
    assert.equal(git(source, ["rev-parse", "HEAD"]), head, "submission never integrates or resets the user's source folder");
    assert.deepEqual(await readFile(gitPath(source, "index")), rootIndex);
    assert.equal(git(source, ["status", "--porcelain", "--untracked-files=all"]), before);
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), commitSha);
    assert.deepEqual(await readFile(gitPath(attempt.workspace, "index")), taskIndex);
    assert.equal(git(attempt.workspace, ["status", "--porcelain", "--untracked-files=all"]), taskStatus);
    const operation = { operationId: "merge:local-history", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: head, requestedAt: NOW };
    const merged = await custody.mergeCandidate(operation, async () => {});
    assert.equal(merged.status, "applied", "publication of a small result does not repack all the old history");
    assert.equal((await restart().mergeCandidate(operation, async () => {})).status, "alreadyApplied");
    assert.equal(git(source, ["rev-parse", "HEAD"]), merged.commitSha);
    assert.equal(await readFile(join(source, reportPath), "utf8"), report);
    assert.equal(await readFile(join(source, "user.txt"), "utf8"), "unsaved user text\n");
    assert.deepEqual(await readFile(join(source, "local-screenshot.png")), localImage);
    assert.deepEqual(await readFile(gitPath(attempt.workspace, "index")), taskIndex, "publication does not rewrite a Task's separate staged work");
    assert.equal(git(attempt.workspace, ["status", "--porcelain", "--untracked-files=all"]), taskStatus);
    assert.deepEqual(await readFile(join(attempt.workspace, "local-evidence.png")), localImage);
    const next = await restart().allocateForExecution(task(await custody.readProject(binding.projectId), "after-history", "builder"));
    assert.equal(await readFile(join(next.workspace, reportPath), "utf8"), report, "a later Task starts from the retained result with the same large history");
    const finalHead = git(source, ["rev-parse", "HEAD"]), finalIndex = await readFile(gitPath(source, "index"));
    const finalStatus = git(source, ["status", "--porcelain", "--untracked-files=all"]);
    await assert.rejects(custody.prepareProject({ projectId: "new-history-import", repositoryId: "repo:new-history", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: source }), /PROJECT_GIT_HISTORY_LIMIT/u,
    "a fresh real object copy retains the configured history transfer budget");
    assert.equal(await custody.readProject("new-history-import"), undefined);
    assert.equal(git(source, ["rev-parse", "HEAD"]), finalHead);
    assert.deepEqual(await readFile(gitPath(source, "index")), finalIndex);
    assert.equal(git(source, ["status", "--porcelain", "--untracked-files=all"]), finalStatus);
    assert.deepEqual(await readFile(join(source, "local-screenshot.png")), localImage, "a refused import never edits local evidence");
  }));
}

/** P10LOCALGITHISTORY-01: a retained commit alone is not proof that its descendant objects are present. */
export async function verifyRetainedGitGraphContract() {
  /** Remove only a regular file inside this case's verified temporary fixture; never follow an object link. */
  const removeFixtureFile = async (root, path) => {
    const metadata = await lstat(path);
    assert.ok(metadata.isFile() && !metadata.isSymbolicLink());
    const canonical = await realpath(path), ownedRoot = await realpath(root), suffix = relative(ownedRoot, canonical);
    assert.ok(suffix.length > 0 && !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith("../") && !suffix.startsWith("..\\"));
    await rm(canonical);
  };
  /** Put a tiny owned fixture graph into loose form before deleting exactly one selected descendant object. */
  const loosenFixtureObjects = async (root, repository) => {
    const directory = join(repository, "objects", "pack");
    for (const name of (await readdir(directory)).filter(value => /^pack-[a-f0-9]+\.pack$/u.test(value))) {
      const path = join(directory, name), bytes = await readFile(path);
      await removeFixtureFile(root, path);
      await removeFixtureFile(root, join(directory, name.slice(0, -5) + ".idx"));
      git(repository, ["unpack-objects", "-r"], bytes);
    }
  };
  const removeFixtureObject = async (root, repository, objectId) => {
    assert.match(objectId, /^[a-f0-9]{40}$/u);
    await removeFixtureFile(root, join(repository, "objects", objectId.slice(0, 2), objectId.slice(2)));
  };
  const completeGraph = (repository, commitSha) => git(repository, ["rev-list", "--objects", "--no-object-names", "--missing=error", commitSha]);
  await assertContractCase("P10LOCALGITHISTORY-01/FR-GIT-001/NFR-REL-001: an existing private commit with a missing blob is repaired before a new upstream receipt", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "missing-private-object"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    const content = "source object retained for the admitted commit\n";
    await commit(source, "baseline.txt", content);
    const binding = await custody.prepareProject({ projectId: "missing-private", repositoryId: "repo:missing-private", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: source });
    const head = git(source, ["rev-parse", "HEAD"]), rootIndex = await readFile(gitPath(source, "index"));
    const blob = git(source, ["rev-parse", "HEAD:baseline.txt"]);
    await loosenFixtureObjects(root, binding.repositoryPath);
    completeGraph(binding.repositoryPath, head);
    await removeFixtureObject(root, binding.repositoryPath, blob);
    assert.equal(git(binding.repositoryPath, ["cat-file", "-t", head]), "commit", "the held commit object itself is still present");
    assert.ok(git(binding.repositoryPath, ["rev-list", "--objects", "--missing=print", head]).split("\n").includes("?" + blob));
    const receipt = await custody.refreshUpstream({ projectId: binding.projectId, receiptId: "repair:missing-private",
      sourceRef: binding.integrationRef, expectedSourceCommit: head, sourceVersion: 1 });
    completeGraph(binding.repositoryPath, head);
    assert.equal(Buffer.from(await custody.readFile(binding.projectId, head, "baseline.txt")).toString(), content);
    assert.deepEqual(await restart().readUpstreamReceipt(binding.projectId, receipt.receiptId), receipt);
    assert.equal(git(source, ["rev-parse", "HEAD"]), head);
    assert.deepEqual(await readFile(gitPath(source, "index")), rootIndex);
    assert.equal(git(source, ["status", "--porcelain"]), "", "repairing private custody never changes source files or the index");
  }));
  await assertContractCase("P10LOCALGITHISTORY-01/FR-GIT-001/004: publication restores a missing descendant instead of excluding its retained Task commit", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "missing-publication-object"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "baseline.txt", "baseline\n");
    const binding = await custody.prepareProject({ projectId: "missing-publication", repositoryId: "repo:missing-publication", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: source });
    const input = task(binding, "missing-publication-task", "builder"), attempt = await custody.allocateForExecution(input);
    const report = "reviewed result whose blob must reach the target\n";
    await commit(attempt.workspace, "result.md", report);
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    const blob = git(source, ["rev-parse", candidate.commitSha + ":result.md"]);
    completeGraph(binding.repositoryPath, candidate.commitSha);
    const head = git(source, ["rev-parse", "HEAD"]), index = await readFile(gitPath(source, "index"));
    await removeFixtureObject(root, join(source, ".git"), blob);
    assert.equal(git(source, ["cat-file", "-t", candidate.commitSha]), "commit", "the root still holds the Task commit and branch ref");
    assert.ok(git(source, ["rev-list", "--objects", "--missing=print", candidate.commitSha]).split("\n").includes("?" + blob));
    assert.equal(git(source, ["rev-parse", "HEAD"]), head);
    assert.deepEqual(await readFile(gitPath(source, "index")), index);
    const operation = { operationId: "merge:missing-publication", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: head, requestedAt: NOW };
    const merged = await custody.mergeCandidate(operation, async () => {});
    assert.equal(merged.status, "applied");
    completeGraph(source, candidate.commitSha);
    completeGraph(source, merged.commitSha);
    assert.equal(await readFile(join(source, "result.md"), "utf8"), report);
    assert.equal(git(source, ["rev-parse", "HEAD"]), merged.commitSha);
    assert.equal(git(source, ["status", "--porcelain"]), "");
    assert.equal((await restart().mergeCandidate(operation, async () => {})).status, "alreadyApplied");
    assert.deepEqual(await restart().readCandidate(binding.projectId, candidate.candidateId), candidate);
  }));
}

/** P10MERGEREPAIR-01/FR-GIT-001/PM-134: exact conflict observations let the same owner repair and resubmit. */
export async function verifyMergeConflictContextContract() {
  await assertContractCase("P10MERGEREPAIR-01/FR-GIT-001/PM-134: package conflicts carry exact target and NUL-safe paths without changing the checkout", () => fixture(async ({ custody, restart }) => {
    const initial = await custody.prepareProject({ projectId: "conflict-context", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const paths = ["package.json", "package-lock.json", "notes caf\u00e9.txt"];
    for (const path of paths) await commit(initial.workspaceRoot, path, "baseline\n");
    const binding = await custody.readProject(initial.projectId), input = task(binding, "conflicting-source", "builder");
    const attempt = await custody.allocateForExecution(input);
    for (const path of paths) await commit(attempt.workspace, path, "candidate\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    for (const path of paths) await commit(binding.workspaceRoot, path, "project target\n");
    const targetCommit = git(binding.workspaceRoot, ["rev-parse", "HEAD"]), index = await readFile(gitPath(binding.workspaceRoot, "index"));
    const operation = { operationId: "merge:context", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: targetCommit, requestedAt: NOW };
    const inspect = (error) => {
      assert.equal(error.reasonCode, "PROJECT_GIT_MERGE_CONFLICT"); assert.equal(error.message, "PROJECT_GIT_MERGE_CONFLICT");
      assert.deepEqual(error.mergeConflict, { targetRef: binding.integrationRef, targetCommit, candidateCommit: candidate.commitSha,
        conflictingPaths: [...paths].sort() });
      assert.doesNotMatch(error.message, /package|candidate|target conflict|caf/u); return true;
    };
    await assert.rejects(custody.mergeCandidate(operation, async () => {}), inspect);
    await assert.rejects(restart().mergeCandidate(operation, async () => {}), inspect);
    assert.deepEqual(await readFile(gitPath(binding.workspaceRoot, "index")), index);
    assert.equal(git(binding.workspaceRoot, ["status", "--porcelain"]), "");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), targetCommit);
    assert.equal(existsSync(gitPath(binding.workspaceRoot, "MERGE_HEAD")), false);
    // The existing owner resolves in its own retained branch; no independent root write is needed.
    const merge = spawnSync("git", hardenedGitArguments(["-C", attempt.workspace, "-c", "user.name=Test", "-c", "user.email=test@orchestra.invalid",
      "merge", "--no-ff", "--no-edit", targetCommit]), { cwd: dirname(process.execPath), windowsHide: true, shell: false,
      env: hardenedGitEnvironment(process.env), encoding: "utf8" });
    assert.equal(merge.status, 1, "the fixture reaches Git's ordinary conflict resolution in the Task checkout");
    for (const path of paths) { await writeFile(join(attempt.workspace, path), "resolved candidate and target\n"); git(attempt.workspace, ["add", "--", path]); }
    git(attempt.workspace, ["commit", "--quiet", "-m", "resolve retained source"]);
    const corrected = await custody.seal({ ...input, workspace: attempt.workspace });
    assert.equal((await custody.mergeCandidate({ ...operation, operationId: "merge:corrected", candidateId: corrected.candidateId,
      commitSha: corrected.commitSha }, async () => {})).status, "applied");
    for (const path of paths) assert.equal(await readFile(join(binding.workspaceRoot, path), "utf8"), "resolved candidate and target\n");
  }));
  await assertContractCase("P10MERGEREPAIR-01/FR-GIT-001/NFR-REL-001: conflict metadata truncates at its receipt envelope and ignores malformed or prose output", () => fixture(async ({ custody, options }) => {
    const binding = await custody.prepareProject({ projectId: "conflict-machine", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "machine-source", "builder"), attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "feature.txt", "source\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    const operation = { operationId: "merge:machine", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit, requestedAt: NOW };
    const observe = async (output) => {
      const owner = new ExecutingGitCustody({ ...options, spawnGit: (executable, args, spawnOptions) => {
        if (!args.includes("merge-tree")) return spawn(executable, args, spawnOptions);
        assert.ok(args.includes("-z") && args.includes("--name-only"));
        const child = new FakeGitProcess(); queueMicrotask(() => { child.stdout.write(output); child.close(1); }); return child;
      } });
      return owner.mergeCandidate(operation, async () => {}).then(() => assert.fail("conflict unexpectedly merged"), (error) => {
        assert.equal(error.reasonCode, "PROJECT_GIT_MERGE_CONFLICT"); assert.equal(error.message, "PROJECT_GIT_MERGE_CONFLICT"); return error.mergeConflict;
      });
    };
    const machine = (paths) => Buffer.from([candidate.treeSha, ...paths, "", "2", "not-a-conflicting-path", "another-path", "CONFLICT", "private diagnostic prose", ""].join("\0"));
    const paths = ["space file.txt", "caf\u00e9/\u65e5\u672c\u8a9e.txt"];
    assert.deepEqual((await observe(machine(paths))).conflictingPaths, paths, "NUL sections preserve spaces/unicode and exclude conflict diagnostics");
    assert.deepEqual((await observe(Buffer.concat([Buffer.from([candidate.treeSha, ...paths, "", ""].join("\0")), Buffer.from([0xff])]))).conflictingPaths,
      paths, "human-readable diagnostics are never decoded as the machine path section");
    const many = Array.from({ length: 1000 }, (_, index) => `folder/file-${String(index).padStart(4, "0")}-${"x".repeat(70)}.txt`);
    const context = await observe(machine(many));
    assert.equal(context.pathsTruncated, true); assert.ok(context.conflictingPaths.length > 1 && context.conflictingPaths.length < many.length);
    assert.deepEqual(context.conflictingPaths, many.slice(0, context.conflictingPaths.length));
    assert.ok(Buffer.byteLength(JSON.stringify(context)) <= PROJECT_GIT_MERGE_CONFLICT_BYTES);
    for (const output of [machine(["../escape"]), machine(["C:/absolute.txt"]), machine(["folder\\escape.txt"]),
      Buffer.from(candidate.treeSha + "\npackage.json\nCONFLICT: prose\n"),
      Buffer.concat([Buffer.from(candidate.treeSha + "\0"), Buffer.from([0xff]), Buffer.from("\0\0")])]) {
      assert.equal(await observe(output), undefined, "malformed optional observations preserve the typed conflict without unsafe context");
    }
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), binding.currentCommit);
    assert.equal(git(binding.workspaceRoot, ["status", "--porcelain"]), "");
  }));
  await assertContractCase("P10MERGEREPAIR-01/FR-GIT-001: merge conflict boundary copies only bounded exact refs, commits and relative paths", async () => {
    const value = { targetRef: "refs/heads/main", targetCommit: "a".repeat(40), candidateCommit: "b".repeat(40), conflictingPaths: ["package.json"] };
    const parsed = parseProjectGitMergeConflict(value); assert.deepEqual(parsed, value); assert.notEqual(parsed, value); assert.notEqual(parsed.conflictingPaths, value.conflictingPaths);
    for (const malformed of [null, [], { ...value, targetRef: "refs/remotes/origin/main" }, { ...value, targetRef: "refs/heads/" + "a".repeat(247) }, { ...value, targetCommit: "a".repeat(8) },
      { ...value, candidateCommit: "b".repeat(64) }, { ...value, pathsTruncated: "yes" }, { ...value, stdout: "private prose" },
      ...["/absolute", "../outside", "a/../b", "a\\b", "a\0b", "bad\nname", "bad\ud800name", "a//b", "a/.", "NUL.txt", "a. "].map((path) => ({ ...value, conflictingPaths: [path] })),
      { ...value, conflictingPaths: ["same", "same"] }, { ...value, conflictingPaths: Array.from({ length: 2000 }, (_, index) => `file-${index}-${"x".repeat(50)}`) }]) {
      assert.equal(parseProjectGitMergeConflict(malformed), undefined);
    }
    value.conflictingPaths.push("later.txt"); assert.deepEqual(parsed.conflictingPaths, ["package.json"]);
    assert.deepEqual(parseProjectGitMergeConflict({ ...value, targetCommit: "a".repeat(64), candidateCommit: "b".repeat(64), pathsTruncated: true }).pathsTruncated, true);
  });
}

/** FR-GIT-004/PM-125: capture the exact authored commit without duplicating Git's file inventory. */
export async function verifyCommitSubmissionContract() {
  await assertContractCase("FR-GIT-004/PM-125: commit-only completion preserves dirty work and replays through a large candidate history", () => fixture(async ({ custody, restart, onCreateId }) => {
    const binding = await custody.prepareProject({ projectId: "commit-report", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "commit-report", "builder");
    const attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "source.txt", "tested source\n");
    const commitSha = git(attempt.workspace, ["rev-parse", "HEAD"]);
    const branch = git(attempt.workspace, ["branch", "--show-current"]);
    git(attempt.workspace, ["switch", "-c", "unrelated-result"]);
    await commit(attempt.workspace, "other.txt", "not this result\n");
    const unrelated = git(attempt.workspace, ["rev-parse", "HEAD"]);
    git(attempt.workspace, ["switch", branch]);
    const submit = (owner = custody, selected = commitSha) => owner.seal({
      ...input, workspace: attempt.workspace, repositoryChanges: { mode: "commit", commitSha: selected },
    });
    await assert.rejects(submit(custody, unrelated), /PROJECT_GIT_SUBMISSION_COMMIT_NOT_IN_BRANCH/u);
    await assert.rejects(submit(custody, git(attempt.workspace, ["rev-parse", "HEAD^{tree}"])), /PROJECT_GIT_COMMIT_INVALID/u);
    assert.equal((await custody.listCandidates(binding.projectId)).length, 0);
    await commit(attempt.workspace, "later.txt", "a later shared-checkout result\n");
    const latest = git(attempt.workspace, ["rev-parse", "HEAD"]);
    await writeFile(join(attempt.workspace, "source.txt"), "unfinished follow-up\n");
    await writeFile(join(attempt.workspace, "draft.txt"), "unrelated staged work\n");
    git(attempt.workspace, ["add", "draft.txt"]);
    const before = git(attempt.workspace, ["status", "--porcelain"]);
    let concurrentHead;
    onCreateId(() => {
      // Advance after source observation but before capture completes, keeping the worktree and index untouched.
      concurrentHead = git(attempt.workspace, ["commit-tree", `${latest}^{tree}`, "-p", latest, "-m", "Concurrent shared result"]);
      git(attempt.workspace, ["update-ref", `refs/heads/${branch}`, concurrentHead, latest]);
    });
    const candidate = await submit();
    assert.equal(candidate.commitSha, commitSha);
    assert.deepEqual(candidate.changedPaths, ["source.txt"], "Git supplies only the submitted commit's changes");
    assert.ok(concurrentHead);
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), concurrentHead, "sealing never moves the shared branch");
    assert.equal(git(attempt.workspace, ["status", "--porcelain"]), before);
    assert.equal(await readFile(join(attempt.workspace, "source.txt"), "utf8"), "unfinished follow-up\n");
    assert.deepEqual(await submit(restart()), candidate, "the same commit recovers the same immutable candidate");
    const result = await custody.mergeCandidate({ operationId: "merge-commit-report", projectId: binding.projectId,
      candidateId: candidate.candidateId, repositoryId: binding.repositoryId, repositoryGeneration: 1,
      commitSha, targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit, requestedAt: NOW }, async () => {});
    assert.equal(result.status, "applied");
    assert.equal(await readFile(join(binding.workspaceRoot, "source.txt"), "utf8"), "tested source\n");
    assert.equal(existsSync(join(binding.workspaceRoot, "later.txt")), false);
    assert.equal(existsSync(join(binding.workspaceRoot, "draft.txt")), false);

    // Seed independent, exact historical records with one ref transaction. Each
    // record retains its own identity even when it refers to the same commit.
    const candidateDirectory = join(dirname(binding.repositoryPath), "candidates");
    const historical = Array.from({ length: 1_000 }, (_, index) => {
      const attemptId = `historical-attempt-${index}`;
      const candidateId = `git-candidate:${createHash("sha256").update(`${candidate.projectId}\0${attemptId}\0${candidate.fence}\0${candidate.commitSha}`).digest("hex")}`;
      return { ...candidate, candidateId, attemptId, workItemId: `historical-task-${index}` };
    });
    const candidateKey = ({ candidateId }) => createHash("sha256").update(candidateId).digest("hex");
    const candidateRef = entry => `refs/orchestra/candidates/${candidateKey(entry)}`;
    git(binding.repositoryPath, ["update-ref", "--stdin"], historical.map(entry => `create ${candidateRef(entry)} ${entry.commitSha}\n`).join(""));
    for (let index = 0; index < historical.length; index += 32) {
      await Promise.all(historical.slice(index, index + 32).map(entry =>
        writeFile(join(candidateDirectory, `${candidateKey(entry)}.json`), JSON.stringify(entry))));
    }
    await writeFile(join(candidateDirectory, `${candidateKey(candidate)}.json.${"a".repeat(64)}.pending`), "unpublished");
    const otherInput = task(await custody.readProject(binding.projectId), "other-result", "other-builder");
    assert.deepEqual(await restart().listCandidates(binding.projectId, {
      workItemId: otherInput.workItemId, attemptId: otherInput.attemptId, fence: otherInput.fence,
    }), [], "preparation for a new submission ignores the size of retained history");
    const other = await custody.allocateForExecution(otherInput);
    await commit(other.workspace, "other-result.txt", "independent result\n");
    const otherCandidate = await custody.seal({ ...otherInput, workspace: other.workspace });
    assert.deepEqual(await custody.seal({ ...otherInput, workspace: other.workspace,
      repositoryChanges: { mode: "commit", paths: ["other-result.txt"] } }), otherCandidate,
      "legacy committed-path reports retain checkout normalization and immutable identity");

    assert.equal((await restart().listCandidates(binding.projectId)).length, 1_002);
    assert.deepEqual(await restart().listCandidates(binding.projectId, {
      workItemId: otherInput.workItemId, attemptId: otherInput.attemptId, fence: otherInput.fence,
    }), [otherCandidate], "the new candidate is retained and readable after restart");
    git(binding.repositoryPath, ["update-ref", "-d", candidateRef(otherCandidate)]);
    assert.deepEqual(await custody.listCandidates(binding.projectId, {
      workItemId: input.workItemId, attemptId: input.attemptId, fence: input.fence,
    }), [candidate], "retry preparation checks only candidates for the exact attempt and fence");
    await assert.rejects(custody.listCandidates(binding.projectId, { candidateIds: [otherCandidate.candidateId] }),
      /PROJECT_GIT_CANDIDATE_DRIFT/u, "a selected candidate still needs its exact immutable Git ref");
    await writeFile(join(candidateDirectory, `${"b".repeat(64)}.json`), "invalid unrelated metadata");
    assert.deepEqual(await custody.listCandidates(binding.projectId, {
      candidateIds: [candidate.candidateId, candidate.candidateId, "git-candidate:missing"],
    }), [candidate], "named dependencies read only their exact records and ignore missing or duplicate IDs");
    await mkdir(join(attempt.workspace, "evidence"));
    await assert.rejects(custody.seal({ ...input, workspace: attempt.workspace,
      repositoryChanges: { mode: "commit", paths: ["evidence"] } }), error =>
      error.reasonCode === "PROJECT_GIT_CHANGES_NEED_REPAIR" && error.repairs[0].path === "evidence" &&
      error.repairs[0].rule === "directory", "legacy directory mistakes name their repair before copying Git objects");
  }));
}

// Owning isolated-workspace scenario registers this contract; no added test count.
/** Focused lifecycle entry point, also retained in the owning custody scenario. */
export async function verifyGitCommandShutdownContract() {
  await assertContractCase("FR-GIT-001/NFR-REL-001: aborted Git commands wait for close and an unconfirmed stop preserves owned scratch", async () => {
    const clock = () => {
      const pending = new Map(); let sequence = 0;
      return { pending, schedule: (callback, delay) => { const id = ++sequence; pending.set(id, { callback, delay }); return id; },
        unschedule: id => pending.delete(id), fire: () => { const [id, timer] = pending.entries().next().value; pending.delete(id); timer.callback(); } };
    };
    for (const mode of ["timeout", "limit", "error"]) {
      const child = new FakeGitProcess(), timers = clock(); let closed = false, released = false, unconfirmed = false;
      const operation = observeOwnedGitCommand({ child, maximum: 3, timeoutMs: 100, stopTimeoutMs: 50,
        schedule: timers.schedule, unschedule: timers.unschedule,
        onClose: () => { closed = true; }, onUnconfirmed: () => { unconfirmed = true; } });
      const completed = operation.then(() => assert.fail("aborted Git succeeded"), error => error).finally(() => { released = true; });
      if (mode === "timeout") timers.fire();
      else if (mode === "limit") { child.stdout.write(Buffer.from("ok")); child.stderr.write(Buffer.from("no")); }
      else child.emit("error", new Error("fixture spawn error"));
      for (const _ of [1, 2, 3, 4]) await Promise.resolve();
      assert.equal(released, false, "a caller's finally/cleanup cannot run before the owned close event");
      assert.equal(closed, false); assert.equal(unconfirmed, false);
      assert.equal(child.kills, mode === "error" ? 0 : 1);
      child.stdout.write(Buffer.alloc(64)); child.stderr.write(Buffer.alloc(64));
      assert.equal(child.kills, mode === "error" ? 0 : 1, "late output cannot repeat termination or replace the first failure");
      child.close();
      const error = await completed;
      assert.equal(error.reasonCode, mode === "timeout" ? "PROJECT_GIT_OPERATION_TIMEOUT" : mode === "limit" ? "PROJECT_GIT_OPERATION_LIMIT" : "PROJECT_GIT_UNAVAILABLE");
      assert.equal(error.terminationConfirmed, true); assert.equal(closed, true); assert.equal(timers.pending.size, 0);
    }
    const root = await mkdtemp(join(tmpdir(), "orchestra-git-close-"));
    const child = new FakeGitProcess(), timers = clock(); let launched;
    const starting = new Promise(resolve => { launched = resolve; });
    try {
      const custody = new LocalProjectGitWorkspace({ stateRoot: join(root, "private"), workspaceRoot: join(root, "workspaces"),
        now: () => NOW, createId: () => "one", schedule: timers.schedule, unschedule: timers.unschedule,
        spawnGit: (_executable, args) => { launched(args[args.indexOf("-C") + 1]); return child; } });
      const operation = custody.prepareProject({ projectId: "close", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" })
        .then(() => assert.fail("unconfirmed Git succeeded"), error => error);
      const scratch = await starting;
      timers.fire(); // operation timeout requests termination
      assert.equal(child.kills, 1);
      timers.fire(); // bounded stop confirmation expires without close
      const error = await operation;
      assert.equal(error.reasonCode, "PROJECT_GIT_OPERATION_TIMEOUT", "the original failure stays actionable");
      assert.equal(error.terminationConfirmed, false);
      assert.equal(existsSync(scratch), true, "scratch remains while the process could still hold or mutate it");
      assert.equal(timers.pending.size, 0, "unconfirmed termination still returns within its injected bound");
      child.close();
      assert.equal(existsSync(scratch), true, "late close does not replay the failed operation or erase retained evidence");
    } finally {
      child.close();
      const actual = await realpath(root), parent = await realpath(tmpdir());
      assert.equal(dirname(actual), parent); assert.ok(basename(actual).startsWith("orchestra-git-close-"));
      await rm(actual, { recursive: true, force: true });
    }
    // Forward every ordinary command to hardened native Git and hold exactly
    // one selected command with the same controllable child/clock as above.
    const controlled = (options, select) => {
      const child = new FakeGitProcess(), timers = clock(); let launch, held = false;
      const started = new Promise(resolve => { launch = resolve; });
      const owner = new ExecutingGitCustody({ ...options, schedule: timers.schedule, unschedule: timers.unschedule,
        spawnGit: (executable, args, spawnOptions) => {
          const repository = args[args.indexOf("-C") + 1];
          if (!held && select({ repository, args, spawnOptions })) {
            held = true; launch({ repository, args, index: spawnOptions.env.GIT_INDEX_FILE }); return child;
          }
          return spawn(executable, args, spawnOptions);
        } });
      return { owner, child, timers, started, expire: () => { timers.fire(); timers.fire(); } };
    };
    const failure = operation => operation.then(() => assert.fail("held Git operation succeeded"), error => error);
    const stopped = error => {
      assert.equal(error.reasonCode, "PROJECT_GIT_OPERATION_TIMEOUT"); assert.equal(error.terminationConfirmed, false);
    };
    await fixture(async ({ root, custody }) => {
      const binding = await custody.prepareProject({ projectId: "source", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
      const facts = await custody.describeProjectRepository(binding.projectId), digest = "d".repeat(64);
      for (const phase of ["scratch", "repository"]) {
        const stateRoot = join(root, "arrival-" + phase, "private"), projectState = join(stateRoot, hash("arriving"));
        const run = controlled({ stateRoot, workspaceRoot: join(root, "arrival-" + phase, "workspaces"), now: () => NOW,
          createId: (() => { let n = 0; return () => "arrival-" + ++n; })() }, ({ repository, args }) =>
          args.includes("init") && repository.startsWith(projectState) &&
          (phase === "repository" ? basename(repository) === "repository.git" : dirname(repository).endsWith("staging")));
        try {
          const request = { projectId: "arriving", sourceRoot: binding.workspaceRoot, facts, restoreDigest: digest };
          const operation = failure(run.owner.adoptProjectRepository(request));
          const { repository } = await run.started, marker = join(repository, "owned-child-marker");
          await writeFile(marker, "do not delete\n"); run.expire(); stopped(await operation);
          assert.equal(await readFile(marker, "utf8"), "do not delete\n", "adoption's outer cleanup preserves its live child, including through a parent directory");
          await assert.rejects(run.owner.discardRestoredProject("arriving", digest), error =>
            error.reasonCode === "PROJECT_GIT_STOP_UNCONFIRMED" && error.terminationConfirmed === false);
          assert.equal(existsSync(marker), true, "rollback cannot delete the retained active scope");
          const unrelated = join(stateRoot, hash("unrelated")); await mkdir(unrelated, { recursive: true });
          await run.owner.discardRestoredProject("unrelated", digest);
          assert.equal(existsSync(unrelated), false, "another project's safe cleanup is not refused");
          run.child.close(); assert.equal(existsSync(marker), true, "late close does not replay failed cleanup");
          await run.owner.discardRestoredProject("arriving", digest);
          assert.equal(existsSync(projectState), false, "explicit rollback can reclaim custody after confirmed close");
          assert.equal((await run.owner.adoptProjectRepository(request)).currentCommit, facts.currentCommit);
        } finally { run.child.close(); }
      }
    });
    await fixture(async ({ custody, options }) => {
      const binding = await custody.prepareProject({ projectId: "materialization", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
      const run = controlled(options, ({ args, spawnOptions }) => spawnOptions.env.GIT_INDEX_FILE !== undefined && args.includes("read-tree"));
      try {
        const input = task(binding, "materialization", "builder"), operation = failure(run.owner.allocateForExecution(input));
        const { index } = await run.started, scratch = dirname(index), marker = join(scratch, "owned-child-marker");
        await writeFile(marker, "private index remains\n"); run.expire(); stopped(await operation);
        assert.equal(existsSync(marker), true, "an alternate index protects scratch even when -C points at another repository");
        run.child.close(); assert.equal(existsSync(marker), true);
        assert.ok((await run.owner.allocateForExecution(input)).workspace, "retained creation intent recovers after close without replaying cleanup");
        for (const path of ["--work-tree", "--git-dir", "--work-tree=foo"]) {
          const receipt = await run.owner.writeFolderFile(binding.projectId, { path, expectedSha256: null, content: "legal filename\n" });
          assert.equal(Buffer.from(await run.owner.readCurrentFolderFile(binding.projectId, path)).toString(), "legal filename\n");
          await run.owner.deleteFolderFile(binding.projectId, { path, expectedSha256: receipt.sha256 });
        }
      } finally { run.child.close(); }
    });
    await fixture(async ({ custody, options }) => {
      const binding = await custody.prepareProject({ projectId: "publication", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
      const candidate = await sealedResult(custody, binding, "publication", "result.txt", "delivered\n");
      const run = controlled(options, ({ repository, args }) => args.includes("--work-tree") && args.includes(binding.workspaceRoot) &&
        args.includes("read-tree") && args.includes("-u") && !args.includes("-n"));
      try {
        const request = { operationId: "publication:stop", projectId: binding.projectId, candidateId: candidate.candidateId,
          repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
          targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit, requestedAt: NOW };
        const beforeIndex = await readFile(gitPath(binding.workspaceRoot, "index"));
        const operation = failure(run.owner.mergeCandidate(request, async () => {}));
        const { repository: scratch } = await run.started;
        const locks = ["HEAD.lock", "index.lock", binding.integrationRef + ".lock"].map(path => gitPath(binding.workspaceRoot, path));
        const bytes = await Promise.all(locks.map(path => readFile(path)));
        run.expire(); stopped(await operation);
        for (let index = 0; index < locks.length; index++) assert.deepEqual(await readFile(locks[index]), bytes[index], "all owned publication fences survive an unconfirmed applying child");
        assert.equal(existsSync(scratch), true); assert.deepEqual(await readFile(gitPath(binding.workspaceRoot, "index")), beforeIndex);
        assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), binding.currentCommit);
        run.child.close(); assert.equal(existsSync(scratch), true);
        for (const path of locks) assert.equal(existsSync(path), true, "late close never removes a receipt's fences asynchronously");
        assert.equal((await run.owner.mergeCandidate(request, async () => {})).status, "applied", "the existing receipt reclaims only its own fences after close");
        for (const path of locks) assert.equal(existsSync(path), false);
        assert.equal(await readFile(join(binding.workspaceRoot, "result.txt"), "utf8"), "delivered\n");
      } finally { run.child.close(); }
    });
    await fixture(async ({ custody, options }) => {
      const binding = await custody.prepareProject({ projectId: "checks", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
      const candidate = await sealedResult(custody, binding, "checks", "checked.txt", "checked\n");
      const folder = join(binding.workspaceRoot, ".orchestra", "checks", "repository");
      const request = { projectId: binding.projectId, repositoryId: binding.repositoryId, repositoryGeneration: 1,
        candidateId: candidate.candidateId, commitSha: candidate.commitSha };
      const run = controlled(options, ({ repository, args }) => repository === folder && args.includes("clean"));
      try {
        const operation = failure(run.owner.withCheckFolder(request, async () => assert.fail("held check was run")));
        await run.started; run.expire(); stopped(await operation);
        await rm(join(folder, ".git")); await writeFile(join(folder, "owned-child-marker"), "retain\n");
        await assert.rejects(run.owner.withCheckFolder(request, async () => {}), /PROJECT_GIT_STOP_UNCONFIRMED/u);
        assert.equal(existsSync(join(folder, "owned-child-marker")), true, "an invalid check folder cannot be rebuilt over a live child");
        run.child.close();
        await run.owner.withCheckFolder(request, async root => assert.equal(await readFile(join(root, "checked.txt"), "utf8"), "checked\n"));
        assert.equal(existsSync(join(folder, "owned-child-marker")), false, "normal rebuild recovers once close is confirmed");
      } finally { run.child.close(); }
    });
  });
}

/** Check both sides separately and together without putting the combined files into either real checkout. */
export async function verifyCombinedBranchChecksContract() {
  await assertContractCase("a target edit reruns only affected native checks and still blocks a failing combined tree", () => fixture(async ({ root, custody }) => {
    const binding = await custody.prepareProject({ projectId: "check-select", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const candidate = await sealedResult(custody, binding, "draft", "boat.txt", "ok\n");
    const { projectId, repositoryId, repositoryGeneration } = binding;
    const { candidateId, commitSha } = candidate;
    const supervisorExecutable = prepareNativeCommandTestSupervisor();
    const runner = new LocalProjectCheckRunner({ folders: custody, receiptRoot: join(root, "receipts"), parentEnvironment: process.env,
      launcher: async () => options => startManagedCommand({ ...options, supervisorExecutable }) });
    const commands = ["boat", "pier", "lights", "audio"].map(name => ({
      name, fileScope: { feature: name, inputs: [name + ".txt"] },
      command: process.platform === "win32"
        ? `if ((Get-Content -Raw ${name}.txt).Trim() -eq 'bad') { exit 2 }`
        : `if test "$(cat ${name}.txt)" = bad; then exit 2; fi`,
    }));
    const target = task(await custody.readProject(projectId), "target", "builder");
    const attempt = await custody.allocateForExecution(target);
    for (const name of ["pier", "lights", "audio"]) await commit(attempt.workspace, name + ".txt", "ok\n");
    const initial = await custody.seal({ ...target, workspace: attempt.workspace });
    const base = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    await custody.mergeCandidate({ operationId: "merge:initial", projectId, candidateId: initial.candidateId, repositoryId,
      repositoryGeneration, commitSha: initial.commitSha, targetRef: binding.integrationRef, expectedTargetCommit: base,
      requestedAt: NOW }, async () => {});
    async function check(runId, suite = commands) {
      const { targetRef, targetCommit } = await custody.observeCandidateMerge(projectId, candidateId);
      const treeSha = await custody.previewCandidateMerge(projectId, candidateId, targetRef, targetCommit);
      return runner.run({ runId, projectId, repositoryId, repositoryGeneration, candidateId, commitSha,
        merge: { targetRef, targetCommit, treeSha }, commands: suite, timeoutMs: 60_000 });
    }
    const baseline = await check("baseline");
    assert.ok(baseline.every(row => row.status === "passed" && row.exitCode === 0));
    await mergedResult(custody, binding, "audio-edited", "audio.txt", "quiet\n");
    const selected = await check("selected");
    assert.deepEqual(selected.map(row => row.exitCode), [undefined, undefined, undefined, 0]);
    assert.ok(selected.slice(0, 3).every(row => row.reasonCode === "PROJECT_CHECKS_INPUTS_UNCHANGED"));
    await mergedResult(custody, binding, "audio-regressed", "audio.txt", "bad\n");
    const changed = await check("selected-failure");
    const full = await check("full-failure", commands.map(({ fileScope, ...command }) => command));
    assert.deepEqual(changed.map(row => row.status), ["passed", "passed", "passed", "failed"]);
    assert.deepEqual(changed.map(row => row.status), full.map(row => row.status));
    assert.equal(changed[3].exitCode, 2);
  }));

  await assertContractCase("P10CHECKS-01/FR-GIT-001: a check that passes on each branch fails on their combined files, before publication", () => fixture(async ({ root, custody }) => {
    const binding = await custody.prepareProject({ projectId: "check-combined", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "check-combined", "builder"), attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "candidate.txt", "candidate\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    const target = await mergedResult(custody, binding, "check-target", "target.txt", "target\n");
    const { projectId, repositoryId, repositoryGeneration } = binding;
    const { candidateId, commitSha } = candidate;
    const { targetRef, targetCommit } = await custody.observeCandidateMerge(projectId, candidateId);
    const treeSha = await custody.previewCandidateMerge(projectId, candidateId, targetRef, targetCommit);
    assert.notEqual(treeSha, candidate.treeSha);
    const merge = { targetRef, targetCommit, treeSha };
    const request = { projectId, repositoryId, repositoryGeneration, candidateId, commitSha };
    const supervisorExecutable = prepareNativeCommandTestSupervisor();
    const runner = new LocalProjectCheckRunner({ folders: custody, receiptRoot: join(root, "receipts"), parentEnvironment: process.env,
      launcher: async () => options => startManagedCommand({ ...options, supervisorExecutable }) });
    const commands = [{ name: "No duplicate configuration", command: process.platform === "win32"
      ? "if ((Test-Path candidate.txt) -and (Test-Path target.txt)) { exit 2 }"
      : "if test -f candidate.txt && test -f target.txt; then exit 2; fi" }];
    const run = (id, fields) => runner.run({ ...request, runId: "project-check-run:" + id, commands, timeoutMs: 60_000, ...fields });
    assert.equal((await run("alone", {}))[0].status, "passed");
    assert.equal((await run("target", { candidateId: target.candidateId, commitSha: target.commitSha }))[0].status, "passed");
    assert.equal((await run("together", { merge }))[0].exitCode, 2);
    await custody.withCheckFolder({ ...request, merge }, async (folder, inventory) => {
      assert.deepEqual((await inventory.files()).map(file => file.path), ["candidate.txt", "target.txt"],
        "selection sees both sides of the frozen merge");
      assert.equal(await inventory.unchanged(), true);
      await writeFile(join(folder, "target.txt"), "dirty\n");
      assert.equal(await inventory.unchanged(), false, "a mutating check cannot establish reusable evidence");
      git(folder, ["add", "--", "target.txt"]);
      await writeFile(join(folder, "target.txt"), "target\n");
      assert.equal(await inventory.unchanged(), false, "working-copy bytes do not hide a staged edit");
      git(folder, ["restore", "--staged", "--worktree", "--", "target.txt"]);
      assert.equal(await inventory.unchanged(), true);
      await writeFile(join(folder, "new-config.js"), "export default {};\n");
      assert.equal(await inventory.unchanged(), false, "new untracked inputs invalidate reuse");
      assert.equal(git(folder, ["rev-parse", "HEAD^{tree}"]), treeSha);
      assert.equal(git(folder, ["show", "-s", "--format=%P"]), targetCommit + " " + commitSha);
    });
    await assert.rejects(custody.withCheckFolder({ ...request, merge: { ...merge, treeSha: candidate.treeSha } },
      async () => assert.fail("wrong tree ran")), /PROJECT_CHECKS_CONTRACT_CHANGED/u);
    const operation = { ...request, operationId: "merge:stale", targetRef, expectedTargetCommit: targetCommit,
      expectedTreeSha: candidate.treeSha, requestedAt: NOW };
    await assert.rejects(custody.mergeCandidate(operation, async () => {}), /PROJECT_GIT_MERGE_TREE_CHANGED/u);
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), targetCommit);
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), commitSha);
    assert.equal(existsSync(join(binding.workspaceRoot, "candidate.txt")), false);
    assert.equal(existsSync(join(attempt.workspace, "target.txt")), false);
    assert.equal(git(binding.workspaceRoot, ["status", "--porcelain"]), "");
    assert.equal((await custody.mergeCandidate({ ...operation, operationId: "merge:checked", expectedTreeSha: treeSha },
      async () => {})).status, "applied", "the Git adapter accepts only a matching tree fence");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD^{tree}"]), treeSha);
  }));
}

/** Focused native command gate, retained unchanged in the owning custody scenario. */
export async function verifyProjectCheckCommandsContract() {
  await verifyCombinedBranchChecksContract();
  await verifyNativeTaskScratchContract();
  await assertContractCase("P10CHECKS-01/FR-RUNTIME-004/NFR-SEC-001: native command fixtures own their isolated setup without changing explicit owners or portable groups", () => {
    const noBuild = () => { throw new Error("Unexpected native fixture build"); };
    assert.equal(prepareNativeCommandTestSupervisor({ platform: "linux", environment: {}, run: noBuild }), undefined);
    assert.equal(prepareNativeCommandTestSupervisor({ platform: "win32", environment: { ORCHESTRA_ACP_PROCESS_SUPERVISOR: process.execPath }, run: noBuild }), process.execPath);
    assert.throws(() => prepareNativeCommandTestSupervisor({ platform: "win32", environment: { ORCHESTRA_ACP_PROCESS_SUPERVISOR: "relative-owner.exe" }, run: noBuild }), /NATIVE_COMMAND_TEST_SUPERVISOR_INVALID/u);
    const calls = [];
    const environment = { CARGO_NET_OFFLINE: "true" };
    const executable = prepareNativeCommandTestSupervisor({ platform: "win32", environment,
      inspect: () => ({ isFile: () => true }), run: (program, args, options) => { calls.push({ program, args, options }); return { status: 0 }; } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].program, "cargo");
    assert.deepEqual(calls[0].args.slice(0, 3), ["build", "--locked", "--manifest-path"]);
    assert.equal(calls[0].args.includes("--offline"), false, "clean CI may fetch the pinned crates; explicit offline mode is honored through Cargo's environment");
    assert.ok(calls[0].args[3].endsWith(join("test-support", "native-command-supervisor", "Cargo.toml")));
    assert.equal(resolve(calls[0].options.cwd), resolve(fileURLToPath(new URL("../../../../../", import.meta.url))), "native test builds remain inside this repository");
    assert.equal(calls[0].options.env, environment);
    assert.equal(calls[0].options.timeout, 120_000);
    assert.ok(executable.endsWith(join("target", "test-native-supervisor", "debug", "orchestra-test-command-supervisor.exe")), "test setup never builds or overwrites the GUI or installed service");
    assert.throws(() => prepareNativeCommandTestSupervisor({ platform: "win32", environment: {}, run: () => ({ status: 1 }) }), /NATIVE_COMMAND_TEST_SUPERVISOR_BUILD_FAILED/u);
  });
  await assertContractCase("P10CHECKS-01/ADR-344/NFR-SEC-001: checks run in order in the check folder, stop at the first failure, time out with their process tree and keep the end of their output", () => fixture(async ({ root, custody }) => {
    const binding = await custody.prepareProject({ projectId: "check-runs", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const result = await sealedResult(custody, binding, "check-run", "value.txt", "42\n");
    const supervisorExecutable = prepareNativeCommandTestSupervisor();
    const timeouts = new Set();
    const runner = new LocalProjectCheckRunner({ folders: custody, receiptRoot: join(root, "receipts"),
      parentEnvironment: { ...process.env, ORCHESTRA_SESSION_TOKEN: "secret-session", OPENAI_API_KEY: "secret-key" },
      launcher: async () => options => startManagedCommand({ ...options,
        supervisorExecutable }),
      // A command named in `timeouts` reaches its timeout at once; no real waiting.
      schedule: (callback, delay) => { if (timeouts.has(delay)) queueMicrotask(callback); return delay; }, unschedule: () => {} });
    const request = (commands, timeoutMs = 60_000) => ({ runId: "project-check-run:" + commands.length + ":" + timeoutMs, projectId: binding.projectId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, candidateId: result.candidateId, commitSha: result.commitSha, commands, timeoutMs });
    const command = (portable, windows) => process.platform === "win32" ? windows : portable;
    const passed = await runner.run(request([
      { name: "Reads the result", command: command("cat value.txt", "[Console]::Write([IO.File]::ReadAllText('value.txt'))") },
      { name: "Environment", command: command("env | sort", "[Environment]::GetEnvironmentVariables().GetEnumerator() | Sort-Object Key | ForEach-Object { [Console]::WriteLine('{0}={1}', $_.Key, $_.Value) }") },
    ]));
    assert.deepEqual(passed.map(({ name, status, exitCode }) => [name, status, exitCode]), [["Reads the result", "passed", 0], ["Environment", "passed", 0]]);
    assert.equal(passed[0].output, "42\n", "commands run in the check folder at the result's commit");
    assert.match(passed[1].output, /^CI=true$/mu);
    assert.equal(/ORCHESTRA_|OPENAI_API_KEY|secret-/u.test(passed[1].output), false, "Orchestra's and providers' credentials never reach a check");
    assert.deepEqual(checkEnvironment({ Path: "/bin", ORCHESTRA_X: "1", GITHUB_TOKEN: "t" }), { PATH: "/bin", CI: "true" });
    const failed = await runner.run(request([
      { name: "Lint", command: command("printf 'line one\\n\\033[31mred\\033[0m\\nprogress 1\\rprogress 2\\n'; exit 3",
        '[Console]::Write("line one"+[char]10+[char]27+"[31mred"+[char]27+"[0m"+[char]10+"progress 1"+[char]13+"progress 2"+[char]10); exit 3') },
      { name: "Tests", command: "echo never" },
    ]));
    assert.deepEqual(failed.map(({ status, exitCode }) => [status, exitCode]), [["failed", 3], ["skipped", undefined]]);
    assert.equal(failed[0].output, "line one\nred\nprogress 2\n", "terminal colours and overwritten progress lines are left out");
    const loud = await runner.run(request([{ name: "Loud", command: command("i=0; while [ $i -lt 3000 ]; do echo \"line $i of the build output\"; i=$((i+1)); done",
      'for ($i=0; $i -lt 3000; $i++) { [Console]::WriteLine("line {0} of the build output", $i) }') }]));
    assert.equal(loud[0].status, "passed");
    assert.equal(loud[0].outputTruncated, true);
    assert.ok(Buffer.byteLength(loud[0].output) <= 16_384);
    assert.match(loud[0].output, /line 2999 of the build output\n$/u, "the end of the output is kept");
    timeouts.add(1_234);
    const slow = await runner.run(request([{ name: "Hangs", command: command("sleep 30", "Start-Sleep -Seconds 30") }, { name: "After", command: "echo after" }], 1_234));
    assert.deepEqual(slow.map(({ status }) => status), ["timedOut", "skipped"]);
    const unavailable = new LocalProjectCheckRunner({ folders: custody, receiptRoot: join(root, "receipts"), parentEnvironment: process.env,
      launcher: async () => { throw new Error("COMMAND_PROCESS_OWNERSHIP_UNAVAILABLE"); } });
    assert.deepEqual((await unavailable.run(request([{ name: "Any", command: "true" }])))
      .map(({ status, reasonCode }) => [status, reasonCode]), [["error", "PROJECT_CHECKS_COMMAND_OWNER_UNAVAILABLE"]]);
  }));
}

/** ADR-440: retries preserve the first shared join; legacy poisoned attempts repair from private allocation evidence. */
export async function verifySharedCheckoutBaselineContract() {
  await assertContractCase("Feature checkout follows its own merge across requests without resetting files", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "reuse", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const sharedCheckout = "feature-" + "b".repeat(32);
    const request = (id, baseCommit = binding.currentCommit) => {
      const input = task(binding, id, "builder");
      return { ...input, git: { ...input.git, baseCommit, sharedCheckout, ownedPaths: id === "first" ? [".gitignore", "first.txt"] : [id + ".txt"] } };
    };
    const input = request("first"), first = await custody.allocateForExecution(input);
    await assert.rejects(custody.seal({ ...input, workspace: first.workspace,
      repositoryChanges: { mode: "commit", paths: ["other.txt"] } }),
      error => error.reasonCode === "PROJECT_GIT_CHANGES_NEED_REPAIR" && error.repairs[0].rule === "unowned");
    await commit(first.workspace, ".gitignore", "node_modules/\noutput/\n");
    await commit(first.workspace, "first.txt", "first\n");
    const candidate = await custody.seal({ ...input, workspace: first.workspace });
    await custody.mergeCandidate({ operationId: "feature-merge", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit, requestedAt: NOW }, async () => {});
    const merged = (await custody.readProject(binding.projectId)).currentCommit;
    await mkdir(join(first.workspace, "output"));
    const unsealed = join(first.workspace, "output", "draft.txt");
    await writeFile(unsealed, "scratch\n");
    const dirty = await restart().allocateForExecution(request("dirty", merged));
    assert.notEqual(dirty.workspace, first.workspace, "even ignored Output forces isolation");
    assert.equal(await readFile(unsealed, "utf8"), "scratch\n");
    await rm(unsealed);
    await rm(join(first.workspace, "output"), { recursive: true });
    await mkdir(join(first.workspace, "node_modules"));
    await writeFile(join(first.workspace, "node_modules", "retained.txt"), "scratch\n");
    const next = await restart().allocateForExecution(request("next", merged));
    assert.equal(next.workspace, first.workspace);
    assert.equal(next.baseCommit, merged);
    assert.equal(git(next.workspace, ["rev-parse", "HEAD"]), merged);
    assert.equal(await readFile(join(next.workspace, "node_modules", "retained.txt"), "utf8"), "scratch\n");
    const unrelated = task({ ...binding, currentCommit: merged }, "other", "peer");
    const other = await custody.allocateForExecution(unrelated);
    await commit(other.workspace, "other.txt", "independent\n");
    const separate = await custody.seal({ ...unrelated, workspace: other.workspace });
    await custody.mergeCandidate({ operationId: "other-merge", projectId: binding.projectId, candidateId: separate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: separate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: merged, requestedAt: NOW }, async () => {});
    const head = (await custody.readProject(binding.projectId)).currentCommit;
    const isolated = await restart().allocateForExecution(request("later", head));
    assert.notEqual(isolated.workspace, first.workspace, "a different tree cannot move the shared branch under a peer");
    assert.equal(git(first.workspace, ["rev-parse", "HEAD"]), merged);
  }));
  await assertContractCase("FR-GIT-001: checkout preparation visits each directory once, preserves isolation and refuses a swapped parent", () => fixture(async ({ root, custody }) => {
    const source = join(root, "source");
    await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    for (let index = 0; index < 40; index++) {
      const directory = join(source, "bank", "practice", String(index));
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "item.txt"), "original");
    }
    git(source, ["add", "--", "bank"]);
    git(source, ["commit", "--quiet", "-m", "nested fixture"]);
    const binding = await custody.prepareProject({ projectId: "nested", repositoryId: "repo", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: source });
    let counters;
    const first = await custody.allocate(task(binding, "first", "one"), (stage, outcome, _ms, counts) => {
      if (stage === "gitPrepareDirectories" && outcome === "succeeded") counters = counts;
    });
    assert.deepEqual(counters, { directories: 42, levels: 3, directoriesCreated: 42 });
    const relativeFile = join("bank", "practice", "2", "item.txt");
    await writeFile(join(first.workspace, relativeFile), "saved change");
    const second = await custody.allocate(task(binding, "other", "two"));
    assert.notEqual(first.workspace, second.workspace);
    assert.equal(await readFile(join(second.workspace, relativeFile), "utf8"), "original");
    assert.equal(await readFile(join(first.workspace, relativeFile), "utf8"), "saved change");
    const external = join(root, "external");
    await mkdir(external);
    let swapped = false;
    await assert.rejects(custody.allocate(task(binding, "third", "three"), (stage, outcome) => {
      if (stage !== "gitMaterializeFiles" || outcome !== "started") return;
      const checkout = git(source, ["worktree", "list", "--porcelain"]).split("\n")
        .filter(line => line.startsWith("worktree ")).map(line => resolve(line.slice(9)))
        .find(path => ![source, first.workspace, second.workspace].some(known => relative(known, path) === ""));
      const leaf = join(checkout, "bank", "practice", "2");
      renameSync(leaf, leaf + "-old");
      symlinkSync(external, leaf, "junction");
      swapped = true;
    }), /PROJECT_GIT_DIRECTORY_LINK_FORBIDDEN/);
    assert.ok(swapped);
    assert.deepEqual(await readdir(external), []);
  }));
  await assertContractCase("P10MANAGERLATENCY-01/FR-RUNTIME-008: checkout preparation times only reached stages for fresh, reused and failed work", () => fixture(async ({ root, options }) => {
    const source = join(root, "source");
    await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "sensitive-filename.txt", "private file contents\n");
    let tick = Date.parse(NOW);
    const custody = new LocalProjectGitWorkspace({ ...options, now: () => new Date(tick++).toISOString() });
    const binding = await custody.prepareProject({ projectId: "timed", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "git", sourceRoot: source });
    const input = task(binding, "first", "builder");
    input.git.sharedCheckout = "request:timed";
    const events = [];
    const observe = (stage, outcome, durationMs, counters) => {
      events.push({ stage, outcome, durationMs, counters });
      if (outcome === "succeeded") throw new Error("broken observer");
      return Promise.reject(new Error("asynchronous observer failure"));
    };
    const first = await custody.allocate(input, observe);
    const starts = () => events.filter(event => event.outcome === "started").map(event => event.stage);
    const finished = events.filter(event => event.outcome === "succeeded");
    assert.deepEqual(starts(), finished.map(event => event.stage));
    for (const step of ["gitTaskLock", "gitSharedLock", "gitRegisterWorktree", "gitListFiles", "gitReadTree",
      "gitPrepareDirectories", "gitMaterializeFiles", "gitInstallIndex", "gitCleanupScratch", "gitSaveAttempt"]) {
      assert.ok(starts().includes(step), step);
    }
    assert.ok(finished.every(event => Number.isInteger(event.durationMs) && event.durationMs > 0));
    const materialization = finished.find(event => event.stage === "gitMaterializeFiles");
    const { files, batches, checkoutIndexMs, copyFilesMs } = materialization.counters;
    assert.deepEqual({ files, batches }, { files: 1, batches: 1 });
    assert.ok(checkoutIndexMs > 0 && copyFilesMs > 0 && checkoutIndexMs + copyFilesMs <= materialization.durationMs);
    assert.ok(!JSON.stringify(events).includes("sensitive-filename"));

    events.length = 0;
    const sibling = await custody.allocate({ ...input, workItemId: "task:sibling", attemptId: "second" }, observe);
    assert.equal(sibling.workspace, first.workspace);
    assert.ok(starts().includes("gitJoinSharedCheckout"));
    assert.ok(starts().includes("gitVerifyRetainedCheckout"));
    assert.ok(!starts().includes("gitMaterializeFiles"));

    events.length = 0;
    await custody.recoverAttempt({ ...input, attemptId: "recovery", fence: 2, predecessor: first, excludeOutput: true }, observe);
    assert.ok(starts().includes("gitRecoverAttempt"));
    assert.ok(!starts().includes("gitRegisterWorktree"));

    events.length = 0;
    await assert.rejects(custody.allocate({ ...input, git: { ...input.git, repositoryId: "wrong" } }, observe),
      /PROJECT_GIT_REPOSITORY_MISMATCH/u);
    assert.equal(events.at(-1).stage, "gitReadBinding");
    assert.equal(events.at(-1).outcome, "failed");
    assert.ok(events.at(-1).durationMs > 0);
  }));
  await assertContractCase("P10GITRETRYBASE-01/FR-GIT-001/004/PM-125: shared retries retain unfinished commits and a same-tree split without promoting HEAD", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "shared-base", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const sharedGit = { ...task(binding, "seed", "seed").git, sharedCheckout: "request:bank",
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit };
    const seed = await custody.allocateForExecution({ ...task(binding, "seed", "seed"), git: sharedGit });
    await commit(seed.workspace, "earlier-sibling.txt", "already present at join\n");
    const joined = git(seed.workspace, ["rev-parse", "HEAD"]);
    const input = { ...task(binding, "bank", "builder"), git: sharedGit };
    const first = await custody.allocateForExecution(input);
    assert.equal(first.baseCommit, joined, "a new Task excludes earlier sibling work, rather than blindly using its authored base");
    await commit(first.workspace, "bank-one.txt", "part one\n");
    const retryInput = { ...input, attemptId: "bank-retry", fence: 2, retainedWorkspace: first };
    const retry = await restart().allocateForExecution(retryInput);
    assert.equal(retry.baseCommit, joined);
    await commit(retry.workspace, "bank-two.txt", "part two\n");
    const draft = git(retry.workspace, ["rev-parse", "HEAD"]);
    const handoffInput = { ...retryInput, attemptId: "bank-handoff", agentId: "replacement", fence: 3, retainedWorkspace: retry };
    const handoff = await restart().allocateForExecution(handoffInput);
    assert.equal(handoff.baseCommit, joined, "handover keeps the same Task's comparison baseline");
    await writeFile(join(first.workspace, "staged.txt"), "another owner's index\n");
    git(first.workspace, ["add", "--", "staged.txt"]);
    await writeFile(join(first.workspace, "untracked.txt"), "saved scratch\n");
    const tree = git(first.workspace, ["rev-parse", `${draft}^{tree}`]);
    const split = git(first.workspace, ["commit-tree", tree, "-p", joined, "-m", "Split the unsubmitted delivery"]);
    git(first.workspace, ["update-ref", `refs/heads/${handoff.branch}`, split, draft]);
    const before = await snapshot(first.workspace, [".git/HEAD", ".git/index", "staged.txt", "untracked.txt", "bank-one.txt", "bank-two.txt"]);
    await commit(binding.workspaceRoot, "new-main.txt", "independent main advance\n");
    const target = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    const submit = { ...handoffInput, workspace: handoff.workspace,
      repositoryChanges: { mode: "commit", paths: ["bank-one.txt", "bank-two.txt"], commitSha: split } };
    const result = await restart().seal(submit);
    assert.equal(result.baseCommit, joined);
    assert.equal(result.treeSha, tree);
    assert.deepEqual(result.changedPaths, ["bank-one.txt", "bank-two.txt"]);
    assert.deepEqual(await restart().seal(submit), result, "candidate replay remains immutable");
    assert.deepEqual(await snapshot(first.workspace, Object.keys(before)), before, "admission preserves source, staging and scratch");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), target, "submission does not publish or reset main");
    await assert.rejects(custody.seal({ ...input, workspace: first.workspace }), /WORKSPACE_WRITER_CHANGED/u);
    await assert.rejects(custody.seal({ ...retryInput, workspace: retry.workspace }), /WORKSPACE_WRITER_CHANGED/u);
    const orphan = git(first.workspace, ["commit-tree", tree, "-m", "Unrelated history"]);
    git(first.workspace, ["update-ref", `refs/heads/${handoff.branch}`, orphan, split]);
    await assert.rejects(custody.seal({ ...submit, repositoryChanges: { ...submit.repositoryChanges, commitSha: orphan } }), /BASE_NOT_ANCESTOR/u,
      "genuine baseline nonancestry still refuses the candidate");
    git(first.workspace, ["update-ref", `refs/heads/${handoff.branch}`, split, orphan]);
    const later = await custody.allocateForExecution({ ...task(binding, "later-sibling", "peer"), git: sharedGit });
    assert.equal(later.baseCommit, split, "a distinct Task joins the current shared HEAD once");
    const revised = { ...handoffInput, attemptId: "explicit-new-base", fence: 4, retainedWorkspace: handoff,
      git: { ...sharedGit, baseCommit: split, expectedTargetCommit: split } };
    const corrected = await custody.allocateForExecution(revised);
    assert.equal(corrected.baseCommit, split, "an explicit authored-base change starts a different comparison, never an inferred advance");
  }));
  await assertContractCase("P10GITRETRYBASE-01/FR-GIT-001/004/NFR-REL-001: an already drifted active attempt repairs on submission without rewriting old allocations or candidates", () => fixture(async ({ root, custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "legacy-shared-base", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const sharedGit = { ...task(binding, "seed", "seed").git, sharedCheckout: "request:legacy" };
    const seed = await custody.allocateForExecution({ ...task(binding, "seed", "seed"), git: sharedGit });
    await commit(seed.workspace, "earlier.txt", "earlier sibling\n");
    const joined = git(seed.workspace, ["rev-parse", "HEAD"]);
    const input = { ...task(binding, "legacy-bank", "builder"), git: sharedGit };
    const first = await custody.allocateForExecution(input);
    await commit(first.workspace, "bank-one.txt", "one\n");
    const draftOne = git(first.workspace, ["rev-parse", "HEAD"]);
    const nextInput = { ...input, attemptId: "legacy-retry", fence: 2, retainedWorkspace: first };
    const next = await custody.allocateForExecution(nextInput);
    await commit(next.workspace, "bank-two.txt", "two\n");
    const draftTwo = git(next.workspace, ["rev-parse", "HEAD"]);
    const old = await custody.seal({ ...nextInput, workspace: next.workspace });
    const key = value => createHash("sha256").update(value).digest("hex");
    const state = join(root, "private", key(binding.projectId));
    const oldPath = join(state, "candidates", key(old.candidateId) + ".json");
    // Model receipts emitted by the previous implementation: attempt2 adopted draft1.
    const oldReceipt = { ...old, baseCommit: draftOne, changedPaths: ["bank-two.txt"] };
    await writeFile(oldPath, JSON.stringify(oldReceipt));
    const attemptPath = join(state, "attempts", key(next.attemptId) + ".json");
    const legacyAttempt = { ...JSON.parse(await readFile(attemptPath, "utf8")), baseCommit: draftOne };
    await writeFile(attemptPath, JSON.stringify(legacyAttempt));
    for (const name of await readdir(join(state, "tasks"))) {
      if (!name.endsWith(".shared-base.json")) continue;
      const path = join(state, "tasks", name), record = JSON.parse(await readFile(path, "utf8"));
      if (record.selection.workItemId === input.workItemId) await rm(path);
    }
    const originalAttempt = await readFile(attemptPath), originalCandidate = await readFile(oldPath);
    await writeFile(join(state, "attempts", key("unrelated-malformed") + ".json"), "not JSON");
    await writeFile(join(state, "tasks", key("task:unrelated-malformed") + ".workspace.json"), "not JSON");
    const unrelatedShared = "shared-checkout\0request:unrelated-malformed";
    await writeFile(join(state, "tasks", key(unrelatedShared) + ".workspace.json"), JSON.stringify({
      projectId: binding.projectId, workItemId: unrelatedShared, workspace: join(root, "another-shared-checkout") }));
    const split = git(next.workspace, ["commit-tree", `${draftTwo}^{tree}`, "-p", joined, "-m", "Repackage the same result"]);
    git(next.workspace, ["update-ref", `refs/heads/${next.branch}`, split, draftTwo]);
    // Later conflicting queued allocations cannot change which earliest join won.
    for (const [id, baseCommit] of [["later-a", draftOne], ["later-b", draftTwo]]) {
      await writeFile(join(state, "attempts", key(id) + ".json"),
        JSON.stringify({ ...legacyAttempt, attemptId: id, fence: 9, baseCommit }));
    }
    const ambiguousPath = join(state, "attempts", key("ambiguous-first") + ".json");
    await writeFile(ambiguousPath, JSON.stringify({ ...legacyAttempt, attemptId: "ambiguous-first", fence: 1 }));
    const submission = { ...nextInput, workspace: next.workspace,
      repositoryChanges: { mode: "commit", paths: ["bank-one.txt", "bank-two.txt"], commitSha: split } };
    await assert.rejects(restart().seal(submission), /PROJECT_GIT_RECOVERY_BINDING_CHANGED/u,
      "conflicting witnesses at the actual earliest fence cannot manufacture a baseline");
    await rm(ambiguousPath);
    const result = await restart().seal(submission);
    assert.equal(result.baseCommit, joined, "legacy repair uses the earliest exact Task allocation, not the authored base or the latest draft");
    assert.deepEqual(result.changedPaths, ["bank-one.txt", "bank-two.txt"]);
    assert.deepEqual(await readFile(attemptPath), originalAttempt);
    assert.deepEqual(await readFile(oldPath), originalCandidate);
    assert.deepEqual(await restart().readCandidate(binding.projectId, old.candidateId), oldReceipt);
    const recovered = await restart().recoverAttempt({ ...nextInput, attemptId: "legacy-recovery", fence: 3,
      predecessor: legacyAttempt, excludeOutput: true });
    assert.equal(recovered.baseCommit, joined, "provider recovery also repairs a previously poisoned predecessor");
    const renamed = await custody.allocateForExecution({ ...nextInput, attemptId: "legacy-label", fence: 4,
      retainedWorkspace: legacyAttempt, git: { ...sharedGit, sharedCheckout: "request:renamed" } });
    assert.equal(renamed.baseCommit, joined, "renaming a label cannot promote the retained physical checkout's HEAD");
    assert.equal(git(renamed.workspace, ["rev-parse", "HEAD"]), split);
    const { sharedCheckout: _label, ...withoutLabel } = sharedGit;
    const noLabelInput = { ...nextInput, attemptId: "legacy-no-label", fence: 5, retainedWorkspace: renamed, git: withoutLabel };
    const noLabel = await custody.allocateForExecution(noLabelInput);
    assert.equal(noLabel.baseCommit, joined, "physical membership survives removing the label too");
    const noLabelCandidate = await custody.seal({ ...noLabelInput, workspace: noLabel.workspace });
    assert.equal(noLabelCandidate.baseCommit, joined);
    assert.deepEqual(noLabelCandidate.changedPaths, ["bank-one.txt", "bank-two.txt"]);
    assert.equal(noLabelCandidate.sharedCheckoutBase, true);
    assert.deepEqual(await restart().readCandidate(binding.projectId, noLabelCandidate.candidateId), noLabelCandidate);
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), binding.currentCommit);
  }));
}

/** ADR-170: real Git evidence requires the exact issued local history policy. */
export async function verifyGitHistoryPolicyContract() {
  await assertContractCase("P10GITHISTORYAUTHOR-01/FR-GIT-001/004: a same-owner policy reissue retains the dirty checkout and admits its exact rebased result", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "policy-retry", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const originalInput = task(binding, "policy-original", "same-owner");
    originalInput.git.historyPolicy = "preserve";
    const original = await custody.allocateForExecution(originalInput);
    await commit(original.workspace, "result.txt", "saved result\n");
    const alternate = git(original.workspace, ["commit-tree", `${binding.initialCommit}^{tree}`, "-m", "preserved alternative base"]);
    git(original.workspace, ["rebase", "--onto", alternate, binding.initialCommit, original.branch]);
    const head = git(original.workspace, ["rev-parse", "HEAD"]);
    await assert.rejects(custody.seal({ ...originalInput, workspace: original.workspace }), /PROJECT_GIT_BASE_NOT_ANCESTOR/u);
    await writeFile(join(original.workspace, "result.txt"), "staged saved work\n");
    git(original.workspace, ["add", "result.txt"]);
    await writeFile(join(original.workspace, "result.txt"), "unstaged saved work\n");
    await writeFile(join(original.workspace, "untracked.txt"), "saved scratch\n");
    const paths = [".git/HEAD", ".git/index", "result.txt", "untracked.txt"];
    const before = await snapshot(original.workspace, paths);
    const retryInput = { ...originalInput, attemptId: "policy-retry", fence: 2,
      git: { ...originalInput.git, historyPolicy: "rewrite" } };
    const retried = await custody.allocateForExecution({ ...retryInput, retainedWorkspace: original });
    assert.equal(retried.workItemId, original.workItemId);
    assert.equal(retried.agentId, original.agentId);
    assert.equal(retried.workspace, original.workspace);
    assert.equal(retried.branch, original.branch);
    assert.equal(retried.git.historyPolicy, "rewrite");
    assert.equal(original.git.historyPolicy, "preserve", "the old issued grant stays immutable");
    assert.equal(git(retried.workspace, ["rev-parse", "HEAD"]), head);
    assert.deepEqual(await snapshot(retried.workspace, paths), before);
    const candidate = await custody.seal({ ...retryInput, workspace: retried.workspace });
    assert.equal(candidate.commitSha, head);
    assert.equal(candidate.baseCommit, binding.initialCommit);
    assert.deepEqual(await snapshot(retried.workspace, paths), before, "submission preserves staged, unstaged and untracked work");
    assert.deepEqual(await restart().seal({ ...retryInput, workspace: retried.workspace }), candidate);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.currentCommit, "authoring does not publish");
  }));
  await assertContractCase("FR-GIT-001/004/PM-125: only explicit rewritten work submits rebased history; canonical integration still preserves both histories", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "rebase", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    assert.equal((await custody.readUpstream(binding.projectId)).status, "notApplicable");
    let candidate;
    for (const policy of [undefined, "preserve", "rewrite"]) {
      const original = task(binding, `work-${policy ?? "legacy"}`, `owner-${policy ?? "legacy"}`);
      const input = { ...original, git: { ...original.git, ...(policy === undefined ? {} : { historyPolicy: policy }) } };
      const attempt = await custody.allocateForExecution(input);
      await commit(attempt.workspace, "result.txt", "authorized source\n");
      const alternate = git(attempt.workspace, ["commit-tree", `${binding.initialCommit}^{tree}`, "-m", "separate upstream"]);
      git(attempt.workspace, ["rebase", "--onto", alternate, binding.initialCommit, attempt.branch]);
      const rebased = git(attempt.workspace, ["rev-parse", "HEAD"]);
      if (policy !== "rewrite") {
        await assert.rejects(custody.seal({ ...input, workspace: attempt.workspace }), /PROJECT_GIT_BASE_NOT_ANCESTOR/u);
        await assert.rejects(custody.seal({ ...input, git: { ...input.git, historyPolicy: "rewrite" }, workspace: attempt.workspace }), /PROJECT_GIT_ATTEMPT_FENCE_MISMATCH/u);
        continue;
      }
      await writeFile(join(attempt.workspace, "result.txt"), "dirty\n");
      candidate = await custody.seal({ ...input, workspace: attempt.workspace });
      assert.equal(candidate.commitSha, rebased); assert.equal(candidate.baseCommit, binding.initialCommit);
      assert.equal(Buffer.from(await custody.readFile(binding.projectId, candidate.commitSha, "result.txt")).toString(), "authorized source\n");
      assert.equal(await readFile(join(attempt.workspace, "result.txt"), "utf8"), "dirty\n");
      assert.deepEqual(candidate.changedPaths, ["result.txt"]);
      assert.deepEqual(await restart().seal({ ...input, workspace: attempt.workspace }), candidate);
      await assert.rejects(custody.seal({ ...input, fence: input.fence + 1, workspace: attempt.workspace }), /PROJECT_GIT_ATTEMPT_FENCE_MISMATCH/u);
    }
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.currentCommit, "work-result custody never moves Code");
    assert.equal((await custody.listCandidates(binding.projectId)).length, 1);
    const integrate = task(binding, "integrate", "chosen-integrator", candidate);
    const checkout = await custody.allocateForExecution(integrate);
    git(checkout.workspace, ["reset", "--hard", candidate.commitSha]);
    await assert.rejects(custody.seal({ ...integrate, workspace: checkout.workspace }), /PROJECT_GIT_BASE_NOT_ANCESTOR/u);
    git(checkout.workspace, ["reset", "--hard", binding.currentCommit]);
    git(checkout.workspace, ["merge", "--allow-unrelated-histories", "--no-edit", candidate.commitSha]);
    const merged = await custody.seal({ ...integrate, workspace: checkout.workspace });
    git(checkout.workspace, ["merge-base", "--is-ancestor", binding.currentCommit, merged.commitSha]);
    git(checkout.workspace, ["merge-base", "--is-ancestor", candidate.commitSha, merged.commitSha]);
    const publication = { projectId: binding.projectId, candidateId: merged.candidateId,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit };
    assert.equal((await custody.publish(publication)).status, "applied");
    assert.equal((await custody.publish(publication)).status, "alreadyApplied");
    const current = await custody.readProject(binding.projectId);
    const sameTreeInput = task(current, "same-tree", "same-tree-owner");
    sameTreeInput.git.historyPolicy = "rewrite";
    const sameTree = await custody.allocateForExecution(sameTreeInput);
    const rewritten = git(sameTree.workspace, ["commit-tree", `${current.currentCommit}^{tree}`, "-m", "same tree, rewritten history"]);
    git(sameTree.workspace, ["reset", "--hard", rewritten]);
    const emptyDiff = await custody.seal({ ...sameTreeInput, workspace: sameTree.workspace });
    assert.equal(emptyDiff.commitSha, rewritten); assert.deepEqual(emptyDiff.changedPaths, []);
    assert.equal((await custody.readCandidateChanges(binding.projectId, emptyDiff.candidateId)).filesChanged, 0);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, merged.commitSha);
  }));
}

export async function verifyFindingsAndUndoPreviewContract() {
  await assertContractCase("FR-GIT-001: a reader sees the sealed prerequisite and Undo previews the real shared merge", () => fixture(async ({ custody }) => {
    const binding = await custody.prepareProject({ projectId: "pinned", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const first = task(binding, "first", "a"), second = task(binding, "second", "b");
    first.git.sharedCheckout = second.git.sharedCheckout = "request:pair";
    first.git.ownedPaths = ["a.txt"]; second.git.ownedPaths = ["b.txt"];
    const writer = await custody.allocateForExecution(first), sibling = await custody.allocateForExecution(second);
    await commit(writer.workspace, "a.txt", "submitted\n");
    const a = await custody.seal({ ...first, workspace: writer.workspace });
    await commit(sibling.workspace, "b.txt", "other\n");
    const b = await custody.seal({ ...second, workspace: sibling.workspace });
    const pin = await custody.findingsRepository(binding.projectId, a);
    assert.equal(pin.targetRef, a.commitSha);
    assert.equal(git(pin.root, ["show", pin.targetRef + ":a.txt"]), "submitted");
    assert.equal(git(pin.root, ["ls-tree", "--name-only", pin.targetRef, "--", "b.txt"]), "");
    await assert.rejects(custody.findingsRepository(binding.projectId, { ...a, workItemId: b.workItemId }),
      { reasonCode: "PROJECT_GIT_DEPENDENCY_SOURCE_CHANGED" });
    assert.equal(existsSync(join(binding.workspaceRoot, "a.txt")), false);
    const merged = await custody.mergeCandidate({ operationId: "merge:second", projectId: binding.projectId, candidateId: b.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: b.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit, requestedAt: NOW }, async () => {});
    assert.equal(merged.status, "applied");
    const head = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    const operation = undoOperation(binding, "undo:second", [b], head, "Undo second");
    assert.deepEqual(await custody.previewRevertMerges(operation), ["a.txt", "b.txt"]);
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), head);
    assert.equal(await readFile(join(binding.workspaceRoot, "a.txt"), "utf8").then(text => text.trim()), "submitted");
    const applied = await custody.revertMerges(operation, async () => {});
    assert.equal(applied.status, "applied");
    assert.deepEqual(git(binding.workspaceRoot, ["diff", "--name-only", head, applied.commitSha]).split("\n"), ["a.txt", "b.txt"]);
  }));
}

export async function verifyContract() {
  await verifyFindingsAndUndoPreviewContract();
  await verifyTaskCheckoutMaintenanceContract();
  await verifySharedCheckoutBaselineContract();
  await verifyMergeConflictContextContract();
  await verifyNativeGitSizeBoundaryContract();
  await verifyNativeTreeAdmissionContract();
  await verifyNativeRetentionFailureContract();
  await verifyNativeHistoryInspectionContract();
  await verifyRetainedGitGraphContract();
  await verifyGitCommandShutdownContract();
  await verifyCommitSubmissionContract();
  await assertContractCase("FR-GIT-001/004/NFR-REL-001: dependency repair survives process death after files or HEAD before its completed receipt", async () => {
    for (const boundary of ["beforeIndex", "beforeReceipt"]) await fixture(async ({ root, custody, restart }) => {
      const { binding, input, attempt, target, previousCommit } = await dependencyRepairFixture(custody);
      const operation = { ...input, operationId: "repair:crash" };
      const child = fork(new URL("./project-workspace-publication-worker.mjs", import.meta.url),
        [root, attempt.workspace, JSON.stringify(operation), join(attempt.gitDirectory, "index.lock"), boundary],
        { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
      try {
        const { message, exited } = await publicationBoundary(child);
        assert.equal(message.boundary, boundary === "beforeIndex" ? "filesAppliedBeforeIndex" : "headAppliedBeforeReceipt");
        child.kill("SIGKILL"); await exited;
        assert.equal(await custody.readTaskDependencyRepair({ projectId: input.projectId, operationId: operation.operationId }), undefined,
          "an unfinished receipt does not pretend the repair was acknowledged");
        assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), boundary === "beforeIndex" ? previousCommit : target);
        const recovered = await restart().repairTaskDependencies(operation, async () => {});
        assert.deepEqual(recovered, { status: "repaired", previousCommit, commitSha: target });
        assert.equal(git(attempt.workspace, ["status", "--porcelain"]), "");
        assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), target);
        assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), target);
        assert.deepEqual(await restart().readTaskDependencyRepair({ projectId: input.projectId, operationId: operation.operationId }),
          { ...recovered, workItemId: input.workItemId });
      } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
    });
  });
  await assertContractCase("FR-GIT-001/004/PM-125: dependency repair fast-forwards the actual retained checkout, leaves main and shared peers alone, and recovers a lost acknowledgement", () => fixture(async ({ root, custody, restart }) => {
    const { binding, input, attempt, shared, target, previousCommit } = await dependencyRepairFixture(custody);
    const operation = { ...input, operationId: "repair:success" };
    assert.notEqual(attempt.workspace, shared.workspace, "sharedCheckout is a fallback label, not membership proof");
    assert.equal(attempt.git.sharedCheckout, shared.git.sharedCheckout);
    const key = value => createHash("sha256").update(value).digest("hex");
    await writeFile(join(root, "private", key(input.projectId), "tasks", `${key("task:unrelated")}.workspace.json`), "not valid JSON",
      { flag: "wx" }); // This Task's ordinary canonical custody must not depend on unrelated metadata.
    const peerHead = git(shared.workspace, ["rev-parse", "HEAD"]);
    let validations = 0;
    const result = await custody.repairTaskDependencies(operation, async () => { validations++; });
    assert.deepEqual(result, { status: "repaired", previousCommit, commitSha: target });
    assert.ok(validations >= 3, "authority is rechecked after preparing the locked transaction");
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), target);
    assert.equal(git(attempt.workspace, ["status", "--porcelain"]), "");
    assert.equal(await readFile(join(attempt.workspace, "dependency.txt"), "utf8"), "dependency\n");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), target, "no project merge or ref update");
    assert.equal(git(shared.workspace, ["rev-parse", "HEAD"]), peerHead, "no other request checkout was touched");
    assert.deepEqual(await restart().repairTaskDependencies(operation, async () => {}), result, "same operation never makes another effect");
    assert.deepEqual(await restart().readTaskDependencyRepair({ projectId: input.projectId, operationId: operation.operationId }),
      { ...result, workItemId: input.workItemId });
    const replacement = await custody.allocateForExecution({ ...input, attemptId: "replacement", fence: input.fence + 1, retainedWorkspace: attempt });
    await commit(replacement.workspace, "later.txt", "later owner work\n");
    const later = git(replacement.workspace, ["rev-parse", "HEAD"]);
    assert.deepEqual(await restart().readTaskDependencyRepair({ projectId: input.projectId, operationId: operation.operationId }),
      { ...result, workItemId: input.workItemId }, "historical evidence survives a newer writer and changed Task version");
    assert.equal(git(replacement.workspace, ["rev-parse", "HEAD"]), later, "receipt read cannot replay a checkout update");
    assert.equal(await custody.readTaskDependencyRepair({ projectId: input.projectId, operationId: "repair:unknown" }), undefined);
    await assert.rejects(custody.repairTaskDependencies(operation, async () => {}), /WORKSPACE_WRITER_CHANGED/u);
    const noChange = await custody.repairTaskDependencies({ ...input, attemptId: "replacement", fence: input.fence + 1, operationId: "repair:already" }, async () => {});
    assert.deepEqual(noChange, { status: "alreadyIntegrated", previousCommit: later, commitSha: later });
    assert.deepEqual(await restart().readTaskDependencyRepair({ projectId: input.projectId, operationId: "repair:already" }),
      { ...noChange, workItemId: input.workItemId });
  }));
  await assertContractCase("FR-GIT-001/004/PM-125: dependency repair retains dirty, untracked and divergent work and refuses a target missing its exact source", () => fixture(async ({ custody }) => {
    const { binding, input, attempt, target, previousCommit } = await dependencyRepairFixture(custody, false);
    let result = await custody.repairTaskDependencies({ ...input, operationId: "repair:missing" }, async () => {});
    assert.deepEqual(result, { status: "needsWork", reasonCode: "PROJECT_GIT_SOURCE_NOT_INTEGRATED" });
    git(binding.workspaceRoot, ["merge", "--ff-only", target]);
    await writeFile(join(attempt.workspace, "untracked.txt"), "preserve untracked\n");
    result = await custody.repairTaskDependencies({ ...input, operationId: "repair:untracked" }, async () => {});
    assert.deepEqual(result, { status: "needsWork", reasonCode: "PROJECT_GIT_WORKSPACE_DIRTY" });
    assert.equal(await readFile(join(attempt.workspace, "untracked.txt"), "utf8"), "preserve untracked\n");
    await rm(join(attempt.workspace, "untracked.txt"));
    await writeFile(join(attempt.workspace, "base.txt"), "unfinished tracked work\n");
    result = await custody.repairTaskDependencies({ ...input, operationId: "repair:dirty" }, async () => {});
    assert.deepEqual(result, { status: "needsWork", reasonCode: "PROJECT_GIT_WORKSPACE_DIRTY" });
    assert.equal(await readFile(join(attempt.workspace, "base.txt"), "utf8"), "unfinished tracked work\n");
    await writeFile(join(attempt.workspace, "base.txt"), "base\n");
    await commit(attempt.workspace, "untracked.txt", "preserve untracked\n");
    const divergent = git(attempt.workspace, ["rev-parse", "HEAD"]);
    result = await custody.repairTaskDependencies({ ...input, operationId: "repair:diverged" }, async () => {});
    assert.deepEqual(result, { status: "needsWork", reasonCode: "PROJECT_GIT_DEPENDENCY_REPAIR_DIVERGED" });
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), divergent);
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), target);
    assert.notEqual(previousCommit, divergent);
    assert.equal(await custody.readTaskDependencyRepair({ projectId: input.projectId, operationId: "repair:untracked" }), undefined);
  }));
  await assertContractCase("FR-GIT-001/004/PM-125: dependency repair leaves a true shared checkout to its owners until sibling writers can be fenced", () => fixture(async ({ custody }) => {
    const { binding, input, shared, target } = await dependencyRepairFixture(custody);
    const memberInput = { ...input, workItemId: "task:shared-member", attemptId: "shared-member", fence: 1 };
    const member = await custody.allocateForExecution(memberInput);
    assert.equal(member.workspace, shared.workspace);
    const beforeHead = git(member.workspace, ["rev-parse", "HEAD"]), beforeIndex = await readFile(gitPath(member.workspace, "index"));
    assert.deepEqual(await custody.repairTaskDependencies({ ...memberInput, operationId: "repair:shared" }, async () => {}),
      { status: "needsWork", reasonCode: "PROJECT_GIT_DEPENDENCY_SHARED_CHECKOUT" });
    assert.equal(git(member.workspace, ["rev-parse", "HEAD"]), beforeHead);
    assert.deepEqual(await readFile(gitPath(member.workspace, "index")), beforeIndex);
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), target);
    const { sharedCheckout: _original, ...withoutLabel } = memberInput.git;
    for (const [offset, nextGit] of [withoutLabel, { ...withoutLabel, sharedCheckout: "request:another" }].entries()) {
      const retainedInput = { ...memberInput, attemptId: `shared-retained-${offset}`, fence: offset + 2, git: nextGit };
      const retained = await custody.allocateForExecution({ ...retainedInput, retainedWorkspace: member });
      assert.equal(retained.workspace, shared.workspace);
      assert.deepEqual(await custody.repairTaskDependencies({ ...retainedInput, operationId: `repair:shared-retained-${offset}` }, async () => {}),
        { status: "needsWork", reasonCode: "PROJECT_GIT_DEPENDENCY_SHARED_CHECKOUT" }, "saved shared custody remains authoritative after the label changes");
      assert.equal(git(retained.workspace, ["rev-parse", "HEAD"]), beforeHead);
      assert.deepEqual(await readFile(gitPath(retained.workspace, "index")), beforeIndex);
    }
  }));
  await assertContractCase("FR-GIT-001/004/PM-125: dependency repair rechecks authority, index and pinned target before effects and resumes only its immutable intent", () => fixture(async ({ custody, restart }) => {
    const { binding, input, attempt, target, previousCommit } = await dependencyRepairFixture(custody);
    const operation = { ...input, operationId: "repair:interrupted" };
    let validations = 0;
    await assert.rejects(custody.repairTaskDependencies(operation, async () => {
      if (++validations === 3) throw new Error("AUTHORITY_REVOKED_AFTER_PREPARE");
    }), /AUTHORITY_REVOKED_AFTER_PREPARE/u);
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), previousCommit);
    assert.equal(await custody.readTaskDependencyRepair({ projectId: input.projectId, operationId: operation.operationId }), undefined);
    await commit(binding.workspaceRoot, "new-target.txt", "new project work\n");
    const advanced = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    const result = await restart().repairTaskDependencies(operation, async () => {});
    assert.deepEqual(result, { status: "repaired", previousCommit, commitSha: target }, "pending intent never follows a later target");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), advanced);
    assert.equal(existsSync(join(attempt.workspace, "new-target.txt")), false);
    await assert.rejects(custody.repairTaskDependencies({ ...operation, agentId: "different" }, async () => {}), /ATTEMPT/u);
  }));
  await assertContractCase("FR-GIT-001/004/PM-125: dependency repair refuses a changed index or a moved integration target at the final validation boundary", () => fixture(async ({ custody }) => {
    const { binding, input, attempt, previousCommit } = await dependencyRepairFixture(custody);
    const index = gitPath(attempt.workspace, "index"), originalIndex = await readFile(index);
    let validations = 0;
    await assert.rejects(custody.repairTaskDependencies({ ...input, operationId: "repair:index" }, async () => {
      if (++validations === 3) await writeFile(index, Buffer.concat([originalIndex, Buffer.from("changed")]));
    }), /DEPENDENCY_REPAIR_CONFLICT/u);
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), previousCommit);
    assert.deepEqual(await readFile(index), Buffer.concat([originalIndex, Buffer.from("changed")]), "the repair does not discard an intervening index write");
    await writeFile(index, originalIndex);
    validations = 0;
    await assert.rejects(custody.repairTaskDependencies({ ...input, operationId: "repair:target" }, async () => {
      if (++validations === 3) await commit(binding.workspaceRoot, "advanced.txt", "external project advancement\n");
    }), /UPSTREAM_REF_CHANGED/u);
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), previousCommit);
    assert.equal(git(attempt.workspace, ["status", "--porcelain"]), "");
    assert.equal(await custody.readTaskDependencyRepair({ projectId: input.projectId, operationId: "repair:index" }), undefined);
    assert.equal(await custody.readTaskDependencyRepair({ projectId: input.projectId, operationId: "repair:target" }), undefined);
  }));
  await verifyDataRootRelocationContract();
  await assertContractCase("FR-GIT-001/PM-134: direct merge preserves both parents and recovers the same local outcome", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "direct", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "direct-source", "builder"), attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "feature.txt", "feature\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    await commit(binding.workspaceRoot, "target.txt", "target advanced\n");
    const target = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    git(binding.workspaceRoot, ["config", "branch.main.remote", "origin"]);
    git(binding.workspaceRoot, ["config", "branch.main.merge", "refs/heads/main"]);
    git(binding.workspaceRoot, ["update-ref", "refs/remotes/origin/main", target]);
    await writeFile(join(binding.workspaceRoot, "untracked.txt"), "preserve me\n");
    await writeFile(join(attempt.workspace, "unfinished.txt"), "retained owner work\n");
    const operation = { operationId: "merge:one", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration,
      commitSha: candidate.commitSha, targetRef: binding.integrationRef, expectedTargetCommit: target, requestedAt: NOW };
    let validations = 0;
    const result = await custody.mergeCandidate(operation, async () => { validations++; });
    assert.equal(result.status, "applied");
    assert.ok(validations >= 2, "authority rechecked at mutation boundary");
    assert.equal(git(binding.workspaceRoot, ["show", "-s", "--format=%P", "HEAD"]), target + " " + candidate.commitSha);
    assert.equal(await readFile(join(binding.workspaceRoot, "feature.txt"), "utf8"), "feature\n");
    assert.equal(await readFile(join(binding.workspaceRoot, "target.txt"), "utf8"), "target advanced\n");
    assert.equal(await readFile(join(binding.workspaceRoot, "untracked.txt"), "utf8"), "preserve me\n");
    assert.equal(await readFile(join(attempt.workspace, "unfinished.txt"), "utf8"), "retained owner work\n");
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), candidate.commitSha, "merge destination is the project, not the task");
    const ahead = await custody.observeCandidateMerge(binding.projectId, candidate.candidateId);
    assert.equal(ahead.targetRepositoryPath, binding.workspaceRoot, "status is read from the project's assigned folder");
    assert.equal(ahead.targetCommit, result.commitSha, "the post-merge projection observes the new local head immediately");
    assert.equal(ahead.remoteTracking.status, "ahead");
    assert.ok(ahead.remoteTracking.aheadBy > 0); assert.equal(ahead.remoteTracking.behindBy, 0);
    assert.equal(ahead.remoteTracking.ref, "refs/remotes/origin/main");
    git(binding.workspaceRoot, ["update-ref", "refs/remotes/origin/main", result.commitSha, target]);
    assert.deepEqual((await custody.observeCandidateMerge(binding.projectId, candidate.candidateId)).remoteTracking,
      { status: "upToDate", ref: "refs/remotes/origin/main", commitSha: result.commitSha, aheadBy: 0, behindBy: 0 });
    const recovered = await restart().mergeCandidate(operation, async () => {});
    assert.equal(recovered.status, "alreadyApplied");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), result.commitSha, "no second merge after a lost caller receipt");
  }));
  await assertContractCase("FR-GIT-001/PM-134: direct merge rejects conflicts, dirty files, stale targets and revoked authority before effects", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "direct-fences", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    await commit(binding.workspaceRoot, "shared.txt", "base\n");
    const current = await custody.readProject(binding.projectId);
    const input = task(current, "direct-conflict", "builder"), attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "shared.txt", "candidate\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    let target = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    const operation = { operationId: "merge:fences", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: target, requestedAt: NOW };
    await writeFile(join(binding.workspaceRoot, "shared.txt"), "unfinished\n");
    await assert.rejects(custody.mergeCandidate(operation, async () => {}), /PROJECT_GIT_WORKSPACE_DIRTY/);
    assert.equal(await readFile(join(binding.workspaceRoot, "shared.txt"), "utf8"), "unfinished\n");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), target);
    await commit(binding.workspaceRoot, "shared.txt", "target conflict\n");
    const moved = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    assert.equal((await restart().mergeCandidate(operation, async () => {})).status, "conflict");
    await assert.rejects(custody.mergeCandidate({ ...operation, operationId: "merge:conflict", expectedTargetCommit: moved }, async () => {}), /PROJECT_GIT_MERGE_CONFLICT/);
    assert.equal(existsSync(gitPath(binding.workspaceRoot, "MERGE_HEAD")), false);
    assert.equal(git(binding.workspaceRoot, ["status", "--porcelain"]), "");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), moved);
    await assert.rejects(custody.mergeCandidate({ ...operation, repositoryGeneration: 2 }, async () => {}), /REPOSITORY/);
    await assert.rejects(custody.mergeCandidate(operation, async () => { throw new Error("REVOKED"); }), /REVOKED/);
  }));
  await assertContractCase("P10UNDO-01/ADR-343/FR-GIT-001: undo reverses a request's merges newest first in one commit and keeps history and unrelated work", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "undo", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    await commit(binding.workspaceRoot, "keep.txt", "kept\n");
    const first = await mergedResult(custody, binding, "undo-first", "first.txt", "first\n");
    const second = await mergedResult(custody, binding, "undo-second", "second.txt", "second\n");
    const unmerged = await sealedResult(custody, binding, "undo-unmerged", "unmerged.txt", "never merged\n");
    await commit(binding.workspaceRoot, "later.txt", "later work outside the request\n");
    await writeFile(join(binding.workspaceRoot, "untracked.txt"), "preserve me\n");
    const head = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    const operation = undoOperation(binding, "request-undo:one", [first, second, unmerged], head, "Add two files");
    let validations = 0;
    await assert.rejects(custody.revertMerges(operation, async () => {
      if (++validations === 2) throw new Error("FIXTURE_STOP_BEFORE_EFFECTS");
    }), /FIXTURE_STOP_BEFORE_EFFECTS/u);
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), head, "an interrupted undo changed nothing");
    const receipt = await restart().revertMerges(operation, async () => {});
    assert.equal(receipt.status, "applied", "a retry completes the same undo");
    assert.equal(receipt.revertedCommits.length, 2, "only the merged results are reversed");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), receipt.commitSha);
    assert.equal(git(binding.workspaceRoot, ["show", "-s", "--format=%P", "HEAD"]), head, "one commit on top; nothing is rewritten");
    assert.match(git(binding.workspaceRoot, ["show", "-s", "--format=%B", "HEAD"]), /^Undo request: Add two files/u);
    const history = git(binding.workspaceRoot, ["log", "--format=%H"]).split("\n");
    for (const merge of receipt.revertedCommits) assert.ok(history.includes(merge), "both merges stay in history");
    assert.equal(existsSync(join(binding.workspaceRoot, "first.txt")), false);
    assert.equal(existsSync(join(binding.workspaceRoot, "second.txt")), false);
    assert.equal(await readFile(join(binding.workspaceRoot, "keep.txt"), "utf8"), "kept\n");
    assert.equal(await readFile(join(binding.workspaceRoot, "later.txt"), "utf8"), "later work outside the request\n");
    assert.equal(await readFile(join(binding.workspaceRoot, "untracked.txt"), "utf8"), "preserve me\n");
    assert.equal((await restart().revertMerges(operation, async () => {})).status, "alreadyApplied", "a lost receipt is the same undo");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), receipt.commitSha, "no second undo commit");
    await assert.rejects(custody.revertMerges(undoOperation(binding, "request-undo:again", [first, second], receipt.commitSha, "Again"),
      async () => {}), /PROJECT_GIT_UNDO_NOTHING_MERGED/u, "an undone request has nothing left to undo");
    await assert.rejects(custody.revertMerges(undoOperation(binding, "request-undo:none", [unmerged], receipt.commitSha, "None"),
      async () => {}), /PROJECT_GIT_UNDO_NOTHING_MERGED/u, "a request whose results never merged has nothing to undo");
  }));
  await assertContractCase("P10UNDO-01/ADR-343/FR-GIT-001: a merge that only deletes files removes them from the folder instead of leaving them untracked", () => fixture(async ({ custody }) => {
    const binding = await custody.prepareProject({ projectId: "delete-only", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    await commit(binding.workspaceRoot, "obsolete.txt", "remove me\n");
    const input = task(await custody.readProject(binding.projectId), "delete-only", "builder"), attempt = await custody.allocateForExecution(input);
    git(attempt.workspace, ["rm", "--quiet", "--", "obsolete.txt"]);
    git(attempt.workspace, ["commit", "--quiet", "-m", "remove the obsolete file"]);
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    const target = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    const merged = await custody.mergeCandidate({ operationId: "merge:delete-only", projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha, targetRef: binding.integrationRef,
      expectedTargetCommit: target, requestedAt: NOW }, async () => {});
    assert.equal(merged.status, "applied");
    assert.equal(existsSync(join(binding.workspaceRoot, "obsolete.txt")), false);
    assert.equal(git(binding.workspaceRoot, ["status", "--porcelain"]), "", "nothing is left behind as an untracked file");
  }));
  await assertContractCase("P10UNDO-01/ADR-343/FR-GIT-001: undo stops on a later conflicting change, an edit it would overwrite or a moved branch, and changes nothing", () => fixture(async ({ custody }) => {
    const binding = await custody.prepareProject({ projectId: "undo-fences", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    await commit(binding.workspaceRoot, "shared.txt", "base\n");
    const result = await mergedResult(custody, binding, "undo-fence", "agent.txt", "agent work\n");
    const head = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    await writeFile(join(binding.workspaceRoot, "agent.txt"), "the human's edit\n");
    await assert.rejects(custody.revertMerges(undoOperation(binding, "request-undo:dirty", [result], head, "Fence"), async () => {}),
      /PROJECT_GIT_WORKSPACE_DIRTY/u);
    assert.equal(await readFile(join(binding.workspaceRoot, "agent.txt"), "utf8"), "the human's edit\n", "the edit is kept");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), head);
    git(binding.workspaceRoot, ["checkout", "--", "agent.txt"]);
    await commit(binding.workspaceRoot, "agent.txt", "a later change to the same lines\n");
    const moved = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    assert.equal((await custody.revertMerges(undoOperation(binding, "request-undo:stale", [result], head, "Fence"), async () => {})).status,
      "conflict", "the branch moved after the human asked");
    await assert.rejects(custody.revertMerges(undoOperation(binding, "request-undo:conflict", [result], moved, "Fence"), async () => {}),
      /PROJECT_GIT_UNDO_CONFLICT/u);
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), moved);
    assert.equal(git(binding.workspaceRoot, ["status", "--porcelain"]), "");
    assert.equal(await readFile(join(binding.workspaceRoot, "agent.txt"), "utf8"), "a later change to the same lines\n");
    await assert.rejects(custody.revertMerges({ ...undoOperation(binding, "request-undo:generation", [result], moved, "Fence"),
      repositoryGeneration: 2 }, async () => {}), /REPOSITORY/u);
    await assert.rejects(custody.revertMerges(undoOperation(binding, "request-undo:revoked", [result], moved, "Fence"),
      async () => { throw new Error("REVOKED"); }), /REVOKED/u);
  }));
  await assertContractCase("P10CHECKS-01/ADR-344/FR-GIT-001: the check folder follows a result's commit, drops untracked files, keeps ignored ones and never touches the project folder", () => fixture(async ({ custody }) => {
    const binding = await custody.prepareProject({ projectId: "checks", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    await commit(binding.workspaceRoot, ".gitignore", "deps/\n");
    const first = await sealedResult(custody, binding, "checks-first", "first.txt", "first\n");
    const projectHead = git(binding.workspaceRoot, ["rev-parse", "HEAD"]), projectStatus = git(binding.workspaceRoot, ["status", "--porcelain"]);
    const request = (candidate) => ({ projectId: binding.projectId, repositoryId: binding.repositoryId, repositoryGeneration: 1,
      candidateId: candidate.candidateId, commitSha: candidate.commitSha });
    let folder;
    await custody.withCheckFolder(request(first), async (root) => {
      folder = root;
      assert.equal(git(root, ["rev-parse", "HEAD"]), first.commitSha);
      assert.equal(await readFile(join(root, "first.txt"), "utf8"), "first\n");
      await mkdir(join(root, "deps")); await writeFile(join(root, "deps", "installed.txt"), "kept\n");
      await writeFile(join(root, "leftover.txt"), "removed before the next run\n");
    });
    assert.ok(!relative(binding.workspaceRoot, folder).startsWith("..") && folder !== binding.workspaceRoot);
    const second = await sealedResult(custody, binding, "checks-second", "second.txt", "second\n");
    await custody.withCheckFolder(request(second), async (root) => {
      assert.equal(root, folder, "one check folder per project");
      assert.equal(await readFile(join(root, "second.txt"), "utf8"), "second\n");
      assert.equal(existsSync(join(root, "first.txt")), false, "files of the earlier result are gone");
      assert.equal(existsSync(join(root, "leftover.txt")), false, "untracked files go before each run");
      assert.equal(await readFile(join(root, "deps", "installed.txt"), "utf8"), "kept\n", "ignored files such as installed dependencies stay");
    });
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), projectHead, "the project branch is untouched");
    assert.equal(git(binding.workspaceRoot, ["status", "--porcelain"]), projectStatus, "the project folder shows nothing new");
    assert.equal(git(binding.workspaceRoot, ["worktree", "list", "--porcelain"]).includes(folder), false,
      "the folder is custody's worktree, not one of the project repository's");
    // One run at a time per project.
    const order = [];
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const firstRun = custody.withCheckFolder(request(first), async () => { order.push("first:start"); await held; order.push("first:end"); });
    const secondRun = custody.withCheckFolder(request(second), async () => { order.push("second"); });
    while (!order.includes("first:start")) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(order, ["first:start"]);
    release();
    await Promise.all([firstRun, secondRun]);
    assert.deepEqual(order, ["first:start", "first:end", "second"]);
    await assert.rejects(custody.withCheckFolder({ ...request(first), commitSha: second.commitSha }, async () => {}), /PROJECT_CHECKS_CONTRACT_CHANGED/u);
    await assert.rejects(custody.withCheckFolder({ ...request(first), repositoryGeneration: 2 }, async () => {}), /REPOSITORY/u);
    // A folder Git no longer knows as the worktree is rebuilt rather than trusted.
    await rm(join(folder, ".git"));
    await custody.withCheckFolder(request(first), async (root) => {
      assert.equal(git(root, ["rev-parse", "HEAD"]), first.commitSha);
      assert.equal(existsSync(join(root, "deps")), false);
    });
  }));
  await verifyProjectCheckCommandsContract();
  await assertContractCase("P10REPAIR-02/ADR-336/FR-GIT-001: a merge keeps the human's unrelated uncommitted work and refuses only what it would overwrite", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "beside-edits", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    await commit(binding.workspaceRoot, "notes.txt", "base notes\n");
    await commit(binding.workspaceRoot, "shared.txt", "base\n");
    const current = await custody.readProject(binding.projectId);
    const input = task(current, "beside-source", "builder"), attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "shared.txt", "candidate\n");
    await commit(attempt.workspace, "added.txt", "added\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    const target = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    const operation = (id) => ({ operationId: `merge:${id}`, projectId: binding.projectId, candidateId: candidate.candidateId,
      repositoryId: binding.repositoryId, repositoryGeneration: 1, commitSha: candidate.commitSha,
      targetRef: binding.integrationRef, expectedTargetCommit: target, requestedAt: NOW });
    // A staged change would be lost with the replaced index; it refuses before any effect.
    await writeFile(join(binding.workspaceRoot, "notes.txt"), "human notes\n");
    git(binding.workspaceRoot, ["add", "notes.txt"]);
    await assert.rejects(custody.mergeCandidate(operation("staged"), async () => {}), /PROJECT_GIT_WORKSPACE_DIRTY/u);
    git(binding.workspaceRoot, ["reset", "--quiet", "--", "notes.txt"]);
    // So do an edit to a file the merge changes and an untracked file where it adds one.
    await writeFile(join(binding.workspaceRoot, "shared.txt"), "human edit\n");
    await assert.rejects(custody.mergeCandidate(operation("overlap"), async () => {}), /PROJECT_GIT_WORKSPACE_DIRTY/u);
    assert.equal(await readFile(join(binding.workspaceRoot, "shared.txt"), "utf8"), "human edit\n");
    git(binding.workspaceRoot, ["checkout", "--", "shared.txt"]);
    await writeFile(join(binding.workspaceRoot, "added.txt"), "human file\n");
    await assert.rejects(restart().mergeCandidate(operation("collision"), async () => {}), /PROJECT_GIT_WORKSPACE_DIRTY/u);
    assert.equal(await readFile(join(binding.workspaceRoot, "added.txt"), "utf8"), "human file\n");
    await rm(join(binding.workspaceRoot, "added.txt"));
    // P10RELIABILITY-01: an index that cannot be compared right now reports a busy folder, never a dirty one, and leaves no receipt.
    const folderIndex = gitPath(binding.workspaceRoot, "index");
    const savedIndex = await readFile(folderIndex);
    await writeFile(folderIndex, Buffer.from("not a Git index"));
    await assert.rejects(custody.mergeCandidate(operation("unreadable"), async () => {}), /PROJECT_GIT_WORKSPACE_BUSY/u);
    await writeFile(folderIndex, savedIndex);
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), target);
    // An unstaged edit and an untracked file the merge leaves alone stay as the human left them.
    await writeFile(join(binding.workspaceRoot, "draft.txt"), "untracked draft\n");
    assert.equal((await restart().mergeCandidate(operation("beside"), async () => {})).status, "applied");
    assert.equal(await readFile(join(binding.workspaceRoot, "shared.txt"), "utf8"), "candidate\n");
    assert.equal(await readFile(join(binding.workspaceRoot, "added.txt"), "utf8"), "added\n");
    assert.equal(await readFile(join(binding.workspaceRoot, "notes.txt"), "utf8"), "human notes\n");
    assert.equal(await readFile(join(binding.workspaceRoot, "draft.txt"), "utf8"), "untracked draft\n");
    assert.equal(git(binding.workspaceRoot, ["diff", "--name-only"]), "notes.txt", "the edit stays uncommitted");
    assert.equal(git(binding.workspaceRoot, ["diff", "--cached", "--name-only"]), "");
    assert.equal(git(binding.workspaceRoot, ["ls-files", "--others", "--exclude-standard"]), "draft.txt");
    assert.equal((await restart().mergeCandidate(operation("beside"), async () => {})).status, "alreadyApplied");
  }));
  await assertContractCase("FR-GIT-001/UI-106: canonical folder identity survives restart and branch changes without reading source", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "folder-one", repositoryId: "repo:folder", repositoryGeneration: 1, sourceKind: "empty" });
    const folder = binding.workspaceRoot;
    await writeFile(join(folder, "uncommitted.txt"), "preserve current work\n");
    git(folder, ["switch", "-c", "feature/current"]);
    const before = git(folder, ["status", "--porcelain"]);
    assert.equal(await custody.findProjectForFolder(["folder-one"], join(folder, ".")), "folder-one");
    assert.equal(await restart().findProjectForFolder(["folder-one"], folder), "folder-one");
    assert.equal(await custody.findProjectForFolder([], folder), undefined);
    if (process.platform === "win32") assert.equal(await custody.findProjectForFolder(["folder-one"], folder.toUpperCase()), "folder-one");
    assert.deepEqual(await custody.readProjectFolder("folder-one"), { label: basename(folder), mode: "managed" });
    assert.equal(git(folder, ["branch", "--show-current"]), "feature/current");
    assert.equal(git(folder, ["status", "--porcelain"]), before);
    assert.equal(await readFile(join(folder, "uncommitted.txt"), "utf8"), "preserve current work\n");
  }));
  await assertContractCase("ADR-233/FR-GIT-001/004: declared edits require a commit, repair retains work and merge delivers the files", () => fixture(async ({ custody }) => {
    let binding = await custody.prepareProject({ projectId: "submission-repair", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    await commit(binding.workspaceRoot, "guide.md", "original\n");
    await commit(binding.workspaceRoot, "deleted.md", "remove me\n");
    binding = await custody.readProject(binding.projectId);
    const input = task(binding, "repair", "builder"), workspace = (await custody.allocateForExecution(input)).workspace;
    const repositoryChanges = { mode: "commit", paths: ["guide.md", "new[1].md", "deleted.md"] };
    const submit = () => custody.seal({ ...input, workspace, repositoryChanges });
    await writeFile(join(workspace, "guide.md"), "documented fix\n");
    await writeFile(join(workspace, "new[1].md"), "new documentation\n");
    await rm(join(workspace, "deleted.md"));
    await writeFile(join(workspace, "unrelated.txt"), "preserve this\n");
    git(workspace, ["add", "unrelated.txt"]);
    await assert.rejects(submit(), /PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED/u);
    assert.equal((await custody.listCandidates(binding.projectId)).length, 0, "no immutable empty candidate prevents repair");
    git(workspace, ["add", "--", ...repositoryChanges.paths.map(path => `:(literal)${path}`)]);
    await assert.rejects(submit(), /PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED/u, "staging is not submission");
    git(workspace, ["commit", "--only", "-m", "Document fix", "--", ...repositoryChanges.paths.map(path => `:(literal)${path}`)]);
    const candidate = await submit();
    assert.deepEqual(candidate.changedPaths, ["deleted.md", "guide.md", "new[1].md"]);
    assert.match(git(workspace, ["status", "--porcelain"]), /A  unrelated.txt/u, "unrelated staged work survives");
    assert.deepEqual(await submit(), candidate, "unchanged completion replays its exact candidate");
    git(binding.workspaceRoot, ["merge", "--no-ff", candidate.commitSha, "-m", "Merge documented fix"]);
    assert.equal(await readFile(join(binding.workspaceRoot, "guide.md"), "utf8"), "documented fix\n");
    assert.equal((await custody.observeCandidateMerge(binding.projectId, candidate.candidateId)).containsCandidate, true);
    assert.equal(existsSync(join(binding.workspaceRoot, "unrelated.txt")), false);

    const keptInput = task(await custody.readProject(binding.projectId), "kept", "builder");
    const kept = await custody.allocateForExecution(keptInput);
    await writeFile(join(kept.workspace, "guide.md"), "leave uncommitted\n");
    const keptCandidate = await custody.seal({ ...keptInput, workspace: kept.workspace,
      repositoryChanges: { mode: "keepUncommitted", paths: ["guide.md"] } });
    assert.deepEqual(keptCandidate.changedPaths, []);
    assert.equal(await readFile(join(kept.workspace, "guide.md"), "utf8"), "leave uncommitted\n");
    assert.equal(git(kept.workspace, ["rev-parse", "HEAD"]), keptInput.git.baseCommit);
    await assert.rejects(custody.seal({ ...keptInput, workspace: kept.workspace,
      repositoryChanges: { mode: "commit", paths: ["missing.md"] } }), /PROJECT_GIT_REPORTED_CHANGE_MISSING/u);
    await assert.rejects(custody.seal({ ...keptInput, workspace: kept.workspace,
      repositoryChanges: { mode: "commit", paths: ["../outside.md"] } }), /PATH_OUTSIDE_WORKSPACE/u);
    assert.equal((await custody.seal({ ...keptInput, workspace: kept.workspace })).commitSha, keptInput.git.baseCommit,
      "legacy/report-only completion does not require a clean checkout");
  }));
  await assertContractCase("P10TASKBRANCH-02/FR-GIT-001/FR-RUNTIME-004: new work branches use the authored base and continuing work retains its checkout", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "work-branches", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "initial", "builder"), first = await custody.allocateForExecution(input);
    assert.match(first.branch, /^orchestra\/work-[0-9a-z]{19}-[0-9a-z]{19}$/u);
    assert.equal(git(first.workspace, ["branch", "--show-current"]), first.branch);
    assert.equal(git(first.workspace, ["rev-parse", "HEAD"]), binding.currentCommit);
    assert.equal(git(first.workspace, ["rev-parse", "main"]), binding.currentCommit);
    assert.equal(await readFile(join(first.workspace, ".git"), "utf8").then(text => text.startsWith("gitdir: ")), true);
    assert.equal(first.gitCommonDirectory, await realpath(join(binding.workspaceRoot, ".git")));
    const other = await custody.allocateForExecution(task(binding, "other-attempt", "builder"));
    assert.notEqual(other.workspace, first.workspace);
    assert.notEqual(other.branch, first.branch);
    assert.equal(other.gitCommonDirectory, first.gitCommonDirectory);
    assert.notEqual(other.gitDirectory, first.gitDirectory);
    assert.ok(git(binding.workspaceRoot, ["worktree", "list", "--porcelain"]).includes(first.branch));
    assert.ok(git(binding.workspaceRoot, ["worktree", "list", "--porcelain"]).includes(other.branch));
    await commit(first.workspace, "work.txt", "first result\n");
    const candidate = await custody.seal({ ...input, workspace: first.workspace });
    assert.equal(git(binding.workspaceRoot, ["rev-parse", first.branch]), candidate.commitSha, "agent commits are visible in the bound repository without fetching a private clone");
    await assert.rejects(custody.restoreAttempt({ ...first, gitDirectory: other.gitDirectory }), /WORKSPACE_MISMATCH/u);
    const link = await readFile(join(first.workspace, ".git"));
    await overwriteGitPointer(first.workspace, await readFile(join(other.workspace, ".git")));
    await assert.rejects(custody.restoreAttempt(first), /WORKTREE_BINDING_CHANGED/u);
    await overwriteGitPointer(first.workspace, link);
    await commit(binding.workspaceRoot, "main.txt", "project advanced\n");
    const current = await restart().readProject(binding.projectId);
    const continuation = { ...task(current, "follow-up", "builder"), workItemId: input.workItemId, fence: 2 };
    const retained = await restart().allocateForExecution(continuation);
    assert.equal(retained.workspace, first.workspace);
    assert.equal(retained.branch, first.branch);
    assert.equal(git(retained.workspace, ["rev-parse", "HEAD"]), candidate.commitSha, "advancing main never resets continuing work");
    const freshInput = task(current, "fresh", "builder");
    const coordinate = value => BigInt("0x" + hash(value).slice(0, 24)).toString(36).padStart(19, "0");
    const occupied = `orchestra/work-${coordinate(current.projectId)}-${coordinate(freshInput.workItemId)}`;
    git(binding.workspaceRoot, ["branch", occupied, candidate.commitSha]);
    const fresh = await custody.allocateForExecution(freshInput);
    assert.equal(fresh.branch, occupied + "-1", "existing user branches are never adopted or reset");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", occupied]), candidate.commitSha);
    assert.notEqual(fresh.workspace, first.workspace, "unrelated work by the same owner receives a separate checkout");
    assert.equal(git(fresh.workspace, ["rev-parse", "HEAD"]), current.currentCommit);
    assert.equal(git(binding.workspaceRoot, ["branch", "--show-current"]), "main");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), current.currentCommit);
    git(first.workspace, ["switch", "-c", "feature/café"]);
    const named = await restart().allocateForExecution({ ...task(current, "named-follow-up", "builder"), workItemId: input.workItemId, fence: 3 });
    assert.equal(named.branch, "feature/café", "allocation accepts the same native branch names as submission");
    assert.equal(named.workspace, first.workspace);
    assert.equal(git(named.workspace, ["rev-parse", "HEAD"]), candidate.commitSha);
  }));
  await assertContractCase("P10SHAREDWORKTREE-01/FR-GIT-001: two projects share repository branches without sharing an agent index", () => fixture(async ({ custody }) => {
    const first = await custody.prepareProject({ projectId: "first", repositoryId: "first-repo", repositoryGeneration: 1, sourceKind: "empty" });
    const a = await custody.allocateForExecution(task(first, "same-task", "same-owner"));
    await commit(a.workspace, "first.txt", "first project\n");
    const firstHead = git(a.workspace, ["rev-parse", "HEAD"]);
    const second = await custody.prepareProject({ projectId: "second", repositoryId: "second-repo", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: first.workspaceRoot, workspaceRoot: first.workspaceRoot });
    await assert.rejects(custody.findProjectForFolder([first.projectId, second.projectId], first.workspaceRoot), /PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS/u,
      "legacy duplicate bindings must not arbitrarily select a conversation");
    assert.equal(await custody.findProjectForFolder([second.projectId], first.workspaceRoot), second.projectId,
      "lookup is scoped to the authenticated registry");
    const b = await custody.allocateForExecution(task(second, "same-task", "same-owner"));
    assert.notEqual(a.workspace, b.workspace);
    assert.notEqual(a.gitDirectory, b.gitDirectory);
    assert.equal(a.gitCommonDirectory, b.gitCommonDirectory);
    assert.notEqual(b.branch, a.branch, "project identity separates branches even for equal Task IDs");
    assert.equal(git(b.workspace, ["rev-parse", "HEAD"]), second.currentCommit);
    assert.equal(git(b.workspace, ["rev-parse", a.branch]), firstHead);
    await assert.rejects(lstat(join(b.workspace, "first.txt")), { code: "ENOENT" });
    await writeFile(join(a.workspace, "staged.txt"), "only first index\n");
    git(a.workspace, ["add", "staged.txt"]);
    assert.equal(git(b.workspace, ["status", "--porcelain"]), "");
  }));
  await assertContractCase("P10SHAREDWORKTREE-01/FR-GIT-004: interrupted worktree creation resumes without adopting unrelated files", () => fixture(async ({ custody, restart, onCreateId }) => {
    const binding = await custody.prepareProject({ projectId: "creation", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    await commit(binding.workspaceRoot, "source.txt", "base content\n");
    const current = await custody.readProject(binding.projectId);
    const input = task(current, "interrupted", "owner");
    let interruptedWorkspace;
    const interrupt = () => {
      const workspaces = git(binding.workspaceRoot, ["worktree", "list", "--porcelain"]).split("\n")
        .filter(line => line.startsWith("worktree ")).map(line => resolve(line.slice(9)));
      const created = workspaces.find(path => path !== resolve(binding.workspaceRoot));
      if (created !== undefined && existsSync(gitPath(created, "index"))) {
        interruptedWorkspace = created;
        throw new Error("fixture stopped before workspace receipt");
      }
      onCreateId(interrupt);
    };
    onCreateId(interrupt);
    await assert.rejects(custody.allocate(input), /fixture stopped/u);
    assert.ok(interruptedWorkspace);
    const branch = git(interruptedWorkspace, ["branch", "--show-current"]);
    await writeFile(join(interruptedWorkspace, "notes.txt"), "preserve recovery notes\n");
    const recovered = await restart().allocateForExecution(input);
    assert.equal(recovered.workspace, interruptedWorkspace);
    assert.equal(recovered.branch, branch);
    assert.equal(await readFile(join(recovered.workspace, "source.txt"), "utf8"), "base content\n");
    assert.equal(await readFile(join(recovered.workspace, "notes.txt"), "utf8"), "preserve recovery notes\n");
    assert.equal(git(binding.workspaceRoot, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu).length, 2);
    const foreignInput = task(current, "foreign", "other");
    const key = BigInt("0x" + hash(current.projectId + "\0" + foreignInput.workItemId).slice(0, 24)).toString(36).padStart(19, "0");
    const foreign = join(binding.workspaceRoot, ".orchestra", "workspaces", "@" + key, "repository");
    await mkdir(foreign, { recursive: true });
    await writeFile(join(foreign, "keep.txt"), "unrelated existing directory");
    for (let retry = 0; retry < 2; retry += 1) await assert.rejects(restart().allocate(foreignInput), /WORKSPACE_PATH_EXISTS/u);
    assert.equal(await readFile(join(foreign, "keep.txt"), "utf8"), "unrelated existing directory");
  }));
  await assertContractCase("P10SHAREDWORKTREE-01/FR-RUNTIME-004: linked evidence honors CRLF without executing source filters", () => fixture(async ({ root, custody }) => {
    const binding = await custody.prepareProject({ projectId: "passive-evidence", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const attempt = await custody.allocateForExecution(task(binding, "evidence", "owner"));
    await commit(attempt.workspace, "file.txt", "line one\nline two\n");
    await commit(attempt.workspace, ".gitattributes", "*.txt filter=poison\n");
    git(binding.workspaceRoot, ["config", "core.autocrlf", "true"]);
    const marker = join(root, "filter-executed.txt");
    git(binding.workspaceRoot, ["config", "filter.poison.clean", `echo unexpected > "${marker.replaceAll("\\", "/")}"`]);
    git(binding.workspaceRoot, ["config", "filter.poison.required", "true"]);
    await writeFile(join(attempt.workspace, "file.txt"), "line one\r\nline two\r\n");
    const manifest = { manifestId: "fixture", manifestDigest: "sha256:fixture",
      expectedEvidence: { workspaceChange: false, artifactKinds: [] }, workspace: {
      executionRoot: binding.workspaceRoot, worktreePath: attempt.workspace, branch: attempt.branch,
      branchSelection: "agent", baseSha: binding.initialCommit, initialHead: binding.initialCommit, fence: attempt.fence,
      gitDirectory: attempt.gitDirectory, gitCommonDirectory: attempt.gitCommonDirectory,
    } };
    const evidence = await captureTaskGitEvidence(manifest);
    assert.equal(evidence.commitSha, git(attempt.workspace, ["rev-parse", "HEAD"]));
    assert.equal(evidence.patch, null, "CRLF conversion alone is not unfinished work");
    const candidate = await custody.seal({ ...task(binding, "evidence", "owner"),
      attemptId: attempt.attemptId, fence: attempt.fence, workspace: attempt.workspace,
      repositoryChanges: { mode: "commit", paths: ["file.txt"] } });
    assert.ok(candidate.changedPaths.includes("file.txt"), "completion honors the checkout's CRLF rules");
    await assert.rejects(lstat(marker), { code: "ENOENT" });
    await assert.rejects(captureTaskGitEvidence({ ...manifest, workspace: { ...manifest.workspace, gitCommonDirectory: root } }), /CAPTURE_FAILED/u);

    // P10TURNEVIDENCE-01: a turn observes its committed result while other owners keep working in the shared checkout.
    await writeFile(join(attempt.workspace, "shared-index.bin"), "another owner's staged work\n");
    git(attempt.workspace, ["add", "--", "shared-index.bin"]);
    const indexBefore = await readFile(join(attempt.gitDirectory, "index"));
    const untrackedPaths = Array.from({ length: 129 }, (_, index) => "unrelated-" + index + ".tmp");
    await Promise.all(untrackedPaths.map(path => writeFile(join(attempt.workspace, path), "unrelated work\n")));
    await assert.rejects(captureTaskGitEvidence(manifest), /TASK_GIT_EVIDENCE_BOUND_EXCEEDED/u,
      "the default workspace observation retains its existing untracked-file bound");
    const committedManifest = { ...manifest, expectedEvidence: { ...manifest.expectedEvidence, gitScope: "committedHead" } };
    const committed = await captureTaskGitEvidence(committedManifest);
    const head = git(attempt.workspace, ["rev-parse", "HEAD"]);
    assert.equal(committed.workspace.observation, "committedHead");
    assert.equal(committed.workspace.headSha, head);
    assert.equal(committed.commitSha, head);
    assert.equal(committed.workspace.statusPorcelainV2Digest, "not-observed");
    assert.equal(committed.patch, null, "a committed-head observation claims no residual worktree patch");
    assert.deepEqual(await readFile(join(attempt.gitDirectory, "index")), indexBefore,
      "a turn's committed-head observation preserves the shared index");
    assert.equal(await readFile(join(attempt.workspace, "shared-index.bin"), "utf8"), "another owner's staged work\n");
    assert.equal(await readFile(join(attempt.workspace, untrackedPaths.at(-1)), "utf8"), "unrelated work\n");
    await assert.rejects(lstat(marker), { code: "ENOENT" });
    await assert.rejects(captureTaskGitEvidence({ ...committedManifest,
      workspace: { ...committedManifest.workspace, gitCommonDirectory: root } }), /CAPTURE_FAILED/u,
      "scoped observation still verifies the linked-worktree custody");
    const unrelatedCommit = git(attempt.workspace, ["commit-tree", head + "^{tree}", "-m", "Unrelated evidence lineage"]);
    await assert.rejects(captureTaskGitEvidence({ ...committedManifest,
      workspace: { ...committedManifest.workspace, baseSha: unrelatedCommit } }), /CAPTURE_FAILED/u,
      "scoped observation still requires the admitted base to be an ancestor");
    git(attempt.workspace, ["switch", "--detach", head]);
    await assert.rejects(captureTaskGitEvidence(committedManifest), /CAPTURE_FAILED/u,
      "scoped observation still refuses a detached checkout");
  }));
  await assertContractCase("FR-GIT-001/PM-134: targeted work admits its valid source before observing target integration", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "native-merge", repositoryId: "native-merge", repositoryGeneration: 1, sourceKind: "empty" });
    const work = task(binding, "source", "builder"), source = await custody.allocateForExecution(work);
    await commit(source.workspace, "feature.txt", "feature\n");
    const candidate = await custody.seal({ ...work, workspace: source.workspace });
    const merge = task(binding, "merge", "builder", candidate);
    merge.git.operation = "work";
    const attempt = await custody.allocateForExecution(merge);
    assert.notEqual(attempt.workspace, source.workspace, "a separate merge Task starts in its own checkout");
    await assert.rejects(custody.seal({ ...merge, workspace: attempt.workspace }), /PROJECT_GIT_SOURCE_NOT_INTEGRATED/u,
      "targeted admission still requires every exact declared dependency source");
    git(attempt.workspace, ["merge", "--ff-only", candidate.commitSha]);
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), candidate.commitSha);
    await assert.rejects(custody.seal({ ...merge, workspace: attempt.workspace,
      repositoryChanges: { mode: "commit", paths: ["not-changed.txt"] } }), /PROJECT_GIT_REPORTED_CHANGE_MISSING/u,
      "targeted admission still validates the declared candidate changes");
    const admitted = await custody.seal({ ...merge, workspace: attempt.workspace });
    assert.equal(admitted.commitSha, candidate.commitSha);
    assert.equal(admitted.git.targetRef, binding.integrationRef, "the exact target grant is retained");
    assert.equal((await custody.observeCandidateMerge(binding.projectId, admitted.candidateId)).containsCandidate, false,
      "an admitted source is not evidence of delivery");
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), binding.initialCommit,
      "admission never changes the project target");
    assert.deepEqual(await restart().seal({ ...merge, workspace: attempt.workspace }), admitted,
      "the same unintegrated result replays after restart without a new candidate or merge");
    await writeFile(join(attempt.workspace, "unfinished.txt"), "keep private work");
    await commit(binding.workspaceRoot, "concurrent.txt", "current project work\n");
    git(binding.workspaceRoot, ["fetch", attempt.workspace, candidate.commitSha], undefined, "local");
    git(binding.workspaceRoot, ["merge", "--no-ff", candidate.commitSha, "-m", "Merge feature"]);
    const targetCommit = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    // The project may have another branch checked out: the declared ref is authoritative.
    git(binding.workspaceRoot, ["checkout", "-b", "unrelated", binding.initialCommit]);
    const delivered = await custody.seal({ ...merge, workspace: attempt.workspace });
    assert.deepEqual(delivered, admitted, "later target delivery does not change the submitted source identity");
    assert.equal(delivered.commitSha, candidate.commitSha);
    assert.equal(delivered.branch, attempt.branch);
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), candidate.commitSha, "no merge-back or reset in the private checkout");
    assert.equal(await readFile(join(attempt.workspace, "unfinished.txt"), "utf8"), "keep private work");
    assert.equal(git(binding.workspaceRoot, ["branch", "--show-current"]), "unrelated");
    const observed = await custody.observeCandidateMerge(binding.projectId, candidate.candidateId);
    assert.equal(observed.containsCandidate, true);
    assert.equal(observed.targetRepositoryPath, binding.workspaceRoot);
    assert.equal((await custody.observeCandidateMerge(binding.projectId, delivered.candidateId)).containsCandidate, true,
      "the candidate is separately observed as integrated into the target");
  }));
  await assertContractCase("PM-134/FR-GIT-001: candidate merge status observes the bound target ancestry, not source branch names", () => fixture(async ({ custody }) => {
    const binding = await custody.prepareProject({ projectId: "merge-observation", repositoryId: "merge-observation", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "source", "owner"), attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "counter.txt", "counter\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    assert.equal(candidate.branch, attempt.branch);
    assert.notEqual(candidate.branch, "main");
    assert.equal((await custody.observeCandidateMerge(binding.projectId, candidate.candidateId)).containsCandidate, false);
    git(binding.workspaceRoot, ["fetch", attempt.workspace, candidate.commitSha], undefined, "local");
    git(binding.workspaceRoot, ["merge", "--ff-only", candidate.commitSha]);
    await commit(binding.workspaceRoot, "later.txt", "another change\n");
    const observed = await custody.observeCandidateMerge(binding.projectId, candidate.candidateId);
    assert.equal(observed.containsCandidate, true);
    assert.equal(observed.targetRef, binding.integrationRef);
    assert.notEqual(observed.targetCommit, candidate.commitSha, "a descendant also contains the merged candidate");
    await assert.rejects(custody.observeCandidateMerge(binding.projectId, "candidate:missing"), /CANDIDATE/u);
  }));
  await assertContractCase("P10GITREAD-01/FR-GIT-001/FR-RUNTIME-004: concurrent repository observations do not reject Task context reads", () => fixture(async ({ custody, onCreateId }) => {
    const binding = await custody.prepareProject({ projectId: "head-observation", repositoryId: "head-observation", repositoryGeneration: 1, sourceKind: "empty" });
    const observations = await Promise.allSettled(Array.from({ length: 3 }, () => custody.readProject(binding.projectId)));
    assert.deepEqual(observations.map(value => value.status), Array(3).fill("fulfilled"));
    assert.deepEqual(observations.map(value => value.value.currentCommit), Array(3).fill(binding.currentCommit));

    await commit(binding.workspaceRoot, "counter.html", "counter output\n");
    let advanced;
    onCreateId(() => {
      git(binding.workspaceRoot, ["commit", "--quiet", "--allow-empty", "-m", "concurrent source advance"]);
      advanced = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    });
    const raced = await Promise.allSettled(Array.from({ length: 2 }, () => custody.readProject(binding.projectId)));
    // Async binding reads may reach the serialized head observer in either order.
    assert.deepEqual(raced.map(result => result.status).sort(), ["fulfilled", "rejected"]);
    assert.match(raced.find(result => result.status === "rejected").reason.message, /PROJECT_GIT_UPSTREAM_REF_CHANGED/u, "real source changes still reject the affected observation");
    assert.equal(raced.find(result => result.status === "fulfilled").value.currentCommit, advanced, "a failed observation releases the next reader to observe the current source");
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, advanced);
  }));
  await verifyHistory();
  await verifyProjectArchive();
  await assertContractCase("P10CODESEARCHFIX-01/UI-159/160: selected commit search reads candidate files without changing the working tree", () => fixture(async ({ custody }) => {
    const binding = await custody.prepareProject({ projectId: "search", repositoryId: "search", repositoryGeneration: 1, sourceKind: "empty" });
    const work = task(binding, "search-work", "builder"), allocated = await custody.allocateForExecution(work);
    await commit(allocated.workspace, "index.html", "<h1>Eight queens</h1>\n");
    await commit(allocated.workspace, "styles.css", ".queens { color: blue; }\n");
    await commit(allocated.workspace, "game.js", "function placeQueen() {}\nplaceQueen();\n");
    const candidate = await custody.seal({ ...work, workspace: allocated.workspace });
    assert.deepEqual((await custody.searchFolder(binding.projectId, "files", "game")).results, []);
    const searched = await custody.searchRevision(binding.projectId, candidate.commitSha, "files", "game");
    assert.equal(searched.workspaceRevision, candidate.commitSha);
    assert.deepEqual(searched.results, [{ kind: "file", name: "game.js", relativePath: "game.js" }]);
    const functions = await custody.searchRevision(binding.projectId, candidate.commitSha, "functions", "placeQueen");
    assert.equal(functions.results[0].line, 1);
    assert.equal(functions.results[0].resolution, "syntax");
    const references = await custody.searchRevision(binding.projectId, candidate.commitSha, "references", "queens");
    assert.deepEqual(references.results.map(result => result.relativePath), ["index.html", "styles.css"]);
    await commit(allocated.workspace, "game.js", "function changedLater() {}\n");
    assert.equal((await custody.searchRevision(binding.projectId, candidate.commitSha, "functions", "placeQueen")).results.length, 1);
    assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), binding.initialCommit);
    assert.deepEqual((await custody.readFolderTree(binding.projectId)).entries, []);
    await assert.rejects(custody.searchRevision(binding.projectId, "e".repeat(40), "files", "game"), /UNAVAILABLE/u);
  }));
  await assertContractCase("P10SINGLEMAIN-01/FR-GIT-001/FR-RUNTIME-004: same-Task handoffs preserve the work branch and replacement writers require quiescence", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "persistent", repositoryId: "persistent", repositoryGeneration: 1, sourceKind: "empty" });
    const firstInput = task(binding, "first", "owner");
    const first = await custody.allocate(firstInput);
    assert.equal(await custody.readRetainedAttempt(firstInput), undefined, "allocated but unstarted work is not a retained writer");
    assert.match(first.branch, /^orchestra\/work-[0-9a-z]{19}-[0-9a-z]{19}$/u);
    assert.equal(basename(first.workspace), "repository");
    await assert.rejects(custody.seal({ ...firstInput, workspace: first.workspace }), /WORKSPACE_WRITER_CHANGED/u);
    await custody.activateAttempt(first, async () => { assert.fail("no preceding writer"); });
    git(first.workspace, ["switch", "-c", "feature/ongoing-work"]);
    await commit(first.workspace, "work.txt", "first work\n");
    const submitted = await custody.seal({ ...firstInput, workspace: first.workspace });
    await writeFile(join(first.workspace, "work.txt"), "staged work\n");
    git(first.workspace, ["add", "work.txt"]);
    await writeFile(join(first.workspace, "work.txt"), "unstaged work\n");
    await writeFile(join(first.workspace, "unfinished.txt"), "retained notes\n");
    await writeFile(gitPath(first.workspace, "MERGE_HEAD"), `${binding.currentCommit}\n`);
    const paths = [".git/HEAD", ".git/index", ".git/MERGE_HEAD", "work.txt", "unfinished.txt"];
    const before = await snapshot(first.workspace, paths);
    assert.deepEqual(await restart().readRetainedAttempt(firstInput), first, "Git custody survives loss of the provider recovery record");
    const reorderedGit = Object.fromEntries(Object.entries(firstInput.git).reverse());
    assert.notEqual(JSON.stringify(reorderedGit), JSON.stringify(firstInput.git));
    assert.deepEqual(await restart().readRetainedAttempt({ ...firstInput, git: reorderedGit }), first,
      "identical contract values remain recoverable after JSON object-key reordering");
    await restart().restoreAttempt({ ...first, git: reorderedGit });
    await assert.rejects(restart().readRetainedAttempt({ ...firstInput, git: { ...reorderedGit, baseCommit: "e".repeat(40) } }),
      /PROJECT_GIT_RECOVERY_BINDING_CHANGED/u, "a genuinely different contract cannot borrow retained custody");
    await assert.rejects(restart().readRetainedAttempt({ ...firstInput, agentId: "foreign-owner", git: reorderedGit }),
      /PROJECT_GIT_RECOVERY_BINDING_CHANGED/u, "object-key normalization grants no different owner access");
    assert.equal(await custody.readRetainedAttempt({ ...firstInput, workItemId: "another-task" }), undefined);
    assert.deepEqual(await snapshot(first.workspace, paths), before, "custody lookup preserves staged, unstaged and merge state");
    await commit(binding.workspaceRoot, "main.txt", "external main advance\n");
    const observed = await custody.readProject(binding.projectId);
    const nextInput = { ...task(observed, "second", "new-owner"), workItemId: firstInput.workItemId, fence: 2, retainedWorkspace: first };
    const next = await custody.allocate(nextInput);
    assert.equal(next.workspace, first.workspace);
    assert.equal(next.baseCommit, observed.currentCommit);
    assert.equal(git(next.workspace, ["rev-parse", "HEAD"]), submitted.commitSha, "authored base does not reset retained work");
    assert.deepEqual(await snapshot(next.workspace, paths), before, "assignment does not prepare a queued Task in the active workspace");
    const sibling = await custody.allocate(task(observed, "other", "other-owner"));
    assert.notEqual(sibling.workspace, first.workspace);
    await assert.rejects(custody.activateAttempt(next, async () => {
      assert.fail("revoked queued authority must not stop the current writer");
    }, async () => { throw new Error("CONSULTANT_TASK_BINDING_STALE"); }), /CONSULTANT_TASK_BINDING_STALE/u);
    let authorityCurrent = true;
    await assert.rejects(custody.activateAttempt(next, async previous => {
      assert.equal(previous, first.attemptId); authorityCurrent = false;
    }, async () => { if (!authorityCurrent) throw new Error("CONSULTANT_TASK_BINDING_STALE"); }), /CONSULTANT_TASK_BINDING_STALE/u);
    assert.deepEqual(await snapshot(next.workspace, paths), before, "authority changed during stopping leaves retained files untouched");
    await assert.rejects(custody.activateAttempt(next, async previous => {
      assert.equal(previous, first.attemptId); throw new Error("ACP_PROCESS_STOP_UNCONFIRMED");
    }), /ACP_PROCESS_STOP_UNCONFIRMED/u);
    assert.deepEqual(await snapshot(next.workspace, paths), before);
    let release, entered;
    const stopping = new Promise(resolve => { entered = resolve; });
    const barrier = new Promise(resolve => { release = resolve; });
    const activation = custody.activateAttempt(next, async previous => {
      assert.equal(previous, first.attemptId); entered(); await barrier;
    });
    await stopping;
    let queuedFinished = false;
    const queued = custody.activateAttempt(next, async () => {}).then(() => { queuedFinished = true; });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(queuedFinished, false, "another operation waits for the current writer fence");
    assert.deepEqual(await snapshot(next.workspace, paths), before);
    release(); await activation; await queued;
    assert.deepEqual(await snapshot(next.workspace, paths), before, "activation imports objects without switching branch or finishing the merge");
    await assert.rejects(custody.seal({ ...firstInput, workspace: first.workspace }), /WORKSPACE_WRITER_CHANGED/u);
    await assert.rejects(custody.activateAttempt(first, async () => { assert.fail("stale writer must not stop the replacement"); }), /WORKSPACE_WRITER_CHANGED/u);
    assert.deepEqual(await restart().readWorkspaceWriter(binding.projectId, firstInput.workItemId), next);
    await assert.rejects(custody.allocate({ ...task(observed, "foreign-custody", "new-owner"), retainedWorkspace: first }), /WORKSPACE_CONFLICT/u);
    const recoveryInput = { ...nextInput, attemptId: "replacement", fence: 3, predecessor: next, excludeOutput: true };
    const recovered = await restart().recoverAttempt(recoveryInput);
    assert.equal(recovered.workspace, first.workspace);
    assert.deepEqual(await snapshot(recovered.workspace, paths), before);
    await restart().activateAttempt(recovered, async previous => { assert.equal(previous, next.attemptId); });
    assert.deepEqual(await snapshot(recovered.workspace, paths), before);
    assert.equal((await restart().readCandidate(binding.projectId, submitted.candidateId)).commitSha, submitted.commitSha);
  }));
  await assertContractCase("P10SINGLEMAIN-01/FR-GIT-001/004: the repository branch advances Code while existing Task work and historical snapshots survive", async () => {
    for (const selected of [false, true]) await fixture(async ({ root, custody, restart }) => {
      const source = join(root, "source"); await mkdir(source);
      git(source, ["init", "--quiet", "--initial-branch=main"]);
      await commit(source, "base.txt", "initial\n");
      await commit(source, "tracked.cache", "tracked source\n");
      await commit(source, ".gitignore", "/generated/\n*.cache\n!keep.cache\n");
      const binding = await custody.prepareProject({ projectId: "single-main", repositoryId: "single-main", repositoryGeneration: 1,
        sourceRoot: source, sourceKind: "git", ...(selected ? { workspaceRoot: source } : {}) });
      assert.equal(binding.mode, "selected", "both source-only and explicit selections bind the existing Git checkout");
      assert.equal(binding.workspaceRoot, await realpath(source));
      assert.deepEqual(await custody.nativeRepository("single-main"),
        { root: await realpath(source), targetRef: "refs/heads/main" });
      const oldInput = task(binding, "old-work", "builder"), oldAttempt = await custody.allocateForExecution(oldInput);
      await commit(oldAttempt.workspace, "task.txt", "retained task commit\n");
      const taskCommit = git(oldAttempt.workspace, ["rev-parse", "HEAD"]);
      await writeFile(join(oldAttempt.workspace, "unfinished.txt"), "unfinished work\n");
      await commit(source, "external.txt", "external main update\n");
      const firstMain = git(source, ["rev-parse", "HEAD"]);
      const observed = await restart().readProject(binding.projectId);
      assert.equal(observed.currentCommit, firstMain);
      assert.equal(git(oldAttempt.workspace, ["rev-parse", "HEAD"]), taskCommit);
      assert.equal((await custody.readTree(binding.projectId)).commitSha, firstMain);
      assert.equal((await custody.readFolderTree(binding.projectId)).entries.some(({ path }) => path === "external.txt"), true);
      await writeFile(join(source, "uncommitted.txt"), "current source\n");
      await writeFile(join(source, "keep.cache"), "visible exception\n");
      await writeFile(join(source, "ignored.cache"), "ignored data\n");
      for (const directory of ["generated", ".worktrees", ".coordination"]) {
        await mkdir(join(source, directory));
        await writeFile(join(source, directory, "private.txt"), ["api_key=", "x".repeat(24)].join(""));
      }
      const folder = await custody.readFolderTree(binding.projectId);
      assert.deepEqual(folder.entries.map(({ path }) => path), [".gitignore", "base.txt", "external.txt", "keep.cache", "tracked.cache", "uncommitted.txt"]);
      assert.equal(Buffer.from(await custody.readFolderFile(binding.projectId, folder.commitSha, "uncommitted.txt")).toString(), "current source\n");
      const search = await custody.searchFolder(binding.projectId, "files", "uncommitted");
      assert.equal(search.workspaceRevision, folder.commitSha);
      assert.deepEqual(search.results.map(({ relativePath }) => relativePath), ["uncommitted.txt"], "managed imports search the actual source too");
      assert.deepEqual((await custody.searchFolder(binding.projectId, "files", "ignored")).results, []);
      await assert.rejects(custody.readFolderFile(binding.projectId, folder.commitSha, "ignored.cache"), /PROJECT_GIT_FILE_UNAVAILABLE/u);
      await writeFile(join(source, "uncommitted.txt"), "changed source\n");
      await assert.rejects(custody.readFolderFile(binding.projectId, folder.commitSha, "uncommitted.txt"), /PROJECT_GIT_WORKSPACE_REVISION_UNAVAILABLE/u);
      await rm(join(source, "uncommitted.txt")); await rm(join(source, "keep.cache"));
      await rm(join(source, ".worktrees"), { recursive: true }); await rm(join(source, ".coordination"), { recursive: true });
      const next = await custody.allocateForExecution(task(observed, "new-work", "other"));
      assert.equal(git(next.workspace, ["rev-parse", "HEAD"]), firstMain);
      assert.equal(await readFile(join(next.workspace, "external.txt"), "utf8"), "external main update\n");
      const recoveredInput = { ...oldInput, attemptId: "recovered", fence: 2 };
      const recovered = await restart().recoverAttempt({ ...recoveredInput, predecessor: oldAttempt, excludeOutput: false });
      assert.equal(git(recovered.workspace, ["rev-parse", "HEAD"]), taskCommit);
      assert.equal(await readFile(join(recovered.workspace, "unfinished.txt"), "utf8"), "unfinished work\n");
      await custody.activateAttempt(recovered, async () => {});
      const result = await custody.seal({ ...recoveredInput, workspace: recovered.workspace });
      assert.equal(result.commitSha, taskCommit);
      await commit(source, "external.txt", "newer main update\n");
      const newest = await restart().readProject(binding.projectId);
      assert.notEqual(newest.currentCommit, firstMain);
      assert.equal((await custody.readFile(binding.projectId, firstMain, "external.txt")).toString(), "external main update\n");
      assert.equal(await custody.isRepositoryRevision(binding.projectId, firstMain), true);
      assert.equal(await custody.isRepositoryRevision(binding.projectId, "f".repeat(40)), false);
      const integrateInput = task(newest, "integrate", "integrator", result);
      const integrate = await custody.allocateForExecution(integrateInput);
      git(integrate.workspace, ["merge", "--no-ff", "-m", "integrate retained Task", result.commitSha]);
      const candidate = await custody.seal({ ...integrateInput, workspace: integrate.workspace });
      const publication = { projectId: binding.projectId, candidateId: candidate.candidateId,
        targetRef: binding.integrationRef, expectedTargetCommit: newest.currentCommit };
      assert.equal((await custody.publish(publication)).status, "applied");
      assert.equal(git(source, ["rev-parse", "main"]), candidate.commitSha);
      assert.equal((await restart().readProject(binding.projectId)).currentCommit, candidate.commitSha);
      assert.equal((await restart().publish(publication)).status, "alreadyApplied");
      assert.equal(await readFile(join(source, "task.txt"), "utf8"), "retained task commit\n");
      assert.equal(await readFile(join(oldAttempt.workspace, "unfinished.txt"), "utf8"), "unfinished work\n");
    });
  });
  await assertContractCase("PM-134/FR-GIT-001/004: executable replies retain the submitted branch and commit in a retained workspace with fresh execution authority", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "reply", repositoryId: "reply", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "initial", "owner"), first = await custody.allocateForExecution(input);
    git(first.workspace, ["switch", "-c", "codex/source-comments"]);
    await commit(first.workspace, "result.txt", "retained result\n");
    const result = await custody.seal({ ...input, workspace: first.workspace });
    const reply = { ...input, attemptId: "reply-attempt", fence: 2, git: { ...input.git, baseCommit: result.commitSha,
      baseCandidate: { candidateId: result.candidateId, workItemVersion: 12 } } };
    const successor = await restart().allocateForExecution(reply);
    assert.equal(successor.workspace, first.workspace);
    assert.equal(successor.workItemId, first.workItemId);
    assert.equal(git(successor.workspace, ["branch", "--show-current"]), result.branch);
    assert.equal(git(successor.workspace, ["rev-parse", "HEAD"]), result.commitSha);
    assert.equal(await readFile(join(successor.workspace, "result.txt"), "utf8"), "retained result\n");
    await commit(successor.workspace, "continued.txt", "new instructions\n");
    const continued = await restart().seal({ ...reply, workspace: successor.workspace });
    git(successor.workspace, ["merge-base", "--is-ancestor", result.commitSha, continued.commitSha]);
    assert.equal(git(first.workspace, ["rev-parse", "HEAD"]), continued.commitSha, "one persistent workspace retains continued work");
    assert.equal((await custody.readCandidate(binding.projectId, result.candidateId)).commitSha, result.commitSha, "prior submitted evidence remains immutable");
    const separate = await custody.allocateForExecution({ ...reply, workItemId: "separate-task", attemptId: "separate-attempt", fence: 1 });
    assert.notEqual(separate.workspace, successor.workspace, "a candidate base shares committed content, not checkout custody");
    assert.notEqual(separate.branch, successor.branch);
    assert.equal(git(separate.workspace, ["rev-parse", "HEAD"]), result.commitSha);
    await assert.rejects(lstat(join(separate.workspace, "continued.txt")), { code: "ENOENT" });
    const integrate = { ...task(binding, "integrate-reply", "owner", continued), workItemId: input.workItemId, fence: 3 };
    const integration = await restart().allocateForExecution(integrate);
    assert.equal(git(integration.workspace, ["show", continued.commitSha + ":continued.txt"]), "new instructions");
    git(integration.workspace, ["merge", "--ff-only", continued.commitSha]);
    const merged = await custody.seal({ ...integrate, workspace: integration.workspace });
    await custody.publish({ projectId: binding.projectId, candidateId: merged.candidateId, targetRef: binding.integrationRef, expectedTargetCommit: binding.initialCommit });
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, merged.commitSha);
    for (const baseCandidate of [{ candidateId: "candidate:missing", workItemVersion: 12 }, { candidateId: result.candidateId, workItemVersion: 0 }]) {
      await assert.rejects(async () => custody.allocateForExecution({ ...reply, attemptId: "invalid-reply", git: { ...reply.git, baseCandidate } }));
    }
    await assert.rejects(custody.allocateForExecution({ ...reply, attemptId: "wrong-base", git: { ...reply.git, baseCommit: binding.initialCommit } }), /SOURCE_CANDIDATE_MISMATCH/u);
  }));
  await assertContractCase("P10GITCRLF-01/FR-GIT-001/004: selected CRLF checkout publishes exact history without changing text policy or binary bytes", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "crlf-source"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    git(source, ["config", "core.autocrlf", "true"]);
    await commit(source, ".gitattributes", "lf.txt text eol=lf\nbinary.dat -text\n");
    await commit(source, "changed.txt", "original\r\n");
    await commit(source, "untouched.txt", "keep these bytes\r\n");
    await commit(source, "lf.txt", "original LF\n");
    const binary = Buffer.from("binary\0original\r\n");
    await commit(source, "binary.dat", binary);
    const config = await readFile(join(source, ".git", "config"));
    const binding = await custody.prepareProject({ projectId: "crlf", repositoryId: "crlf", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: source, workspaceRoot: source });
    assert.equal(binding.setupInspection.git, "unchecked");
    const work = task(binding, "crlf-work", "builder"), checkout = await custody.allocateForExecution(work);
    await commit(checkout.workspace, "changed.txt", "integrated\n");
    await commit(checkout.workspace, "lf.txt", "integrated LF\n");
    await commit(checkout.workspace, "added.txt", "new text\n");
    const result = await custody.seal({ ...work, workspace: checkout.workspace });
    const integration = task(binding, "crlf-integration", "integrator", result), merged = await custody.allocateForExecution(integration);
    git(merged.workspace, ["merge", "--no-ff", "--no-edit", result.commitSha]);
    const candidate = await custody.seal({ ...integration, workspace: merged.workspace });
    const publication = { projectId: binding.projectId, candidateId: candidate.candidateId,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.initialCommit };
    const child = fork(new URL("./project-workspace-publication-worker.mjs", import.meta.url), [root, source, JSON.stringify(publication)],
      { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
    try {
      const { message, exited } = await publicationBoundary(child);
      assert.equal(message.boundary, "filesAppliedBeforeIndex");
      child.kill("SIGKILL"); await exited;
      assert.equal(git(source, ["rev-parse", "HEAD"]), binding.initialCommit);
      assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.initialCommit);
      assert.equal(await readFile(join(source, "changed.txt"), "utf8"), "integrated\r\n");
      assert.equal((await restart().publish(publication)).status, "applied");
    } finally {
      if (child.exitCode === null && child.signalCode === null) { const ended = once(child, "exit"); child.kill("SIGKILL"); await ended; }
    }
    assert.equal(git(source, ["rev-parse", "HEAD"]), candidate.commitSha);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, candidate.commitSha);
    assert.equal(git(source, ["status", "--porcelain"]), "");
    assert.equal((await restart().inspectWorkspace(source)).git, "clean");
    assert.equal(await readFile(join(source, "changed.txt"), "utf8"), "integrated\r\n");
    assert.equal(await readFile(join(source, "added.txt"), "utf8"), "new text\r\n");
    assert.equal(await readFile(join(source, "lf.txt"), "utf8"), "integrated LF\n");
    assert.equal(await readFile(join(source, "untouched.txt"), "utf8"), "keep these bytes\r\n");
    assert.deepEqual(await readFile(join(source, "binary.dat")), binary);
    assert.deepEqual(await readFile(join(source, ".git", "config")), config);
    git(source, ["merge-base", "--is-ancestor", binding.initialCommit, candidate.commitSha]);
    git(source, ["merge-base", "--is-ancestor", result.commitSha, candidate.commitSha]);
    assert.equal((await restart().publish(publication)).status, "alreadyApplied");
  }));
  await assertContractCase("P10GITCRLF-01/FR-GIT-001/004/NFR-SEC-001: inherited text settings stay data-only and legacy pending publication recovers", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "inherited-source"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    git(source, ["config", "core.autocrlf", "true"]);
    await commit(source, ".gitattributes", "binary.dat -text filter=poison\n");
    await commit(source, "result.txt", "original\r\n");
    const binary = Buffer.from("binary\0original\r\n");
    await commit(source, "binary.dat", binary);
    git(source, ["config", "--unset", "core.autocrlf"]);
    const globalConfig = join(root, "global.gitconfig"), included = join(root, "text.gitconfig");
    const inherited = "[core]\n\tautocrlf = true\n\teol = crlf\n\tsafecrlf = warn\n";
    await writeFile(included, inherited);
    await writeFile(globalConfig, `[includeIf "gitdir/i:${(await realpath(source)).replaceAll("\\", "/")}/.git"]\n\tpath = ${JSON.stringify(included.replaceAll("\\", "/"))}\n`);
    const marker = join(root, "executed.txt");
    const executableSetting = `echo unexpected > "${marker.replaceAll("\\", "/")}"`;
    for (const key of ["filter.poison.clean", "filter.poison.smudge", "filter.poison.process", "core.fsmonitor", "alias.status"]) {
      git(source, ["config", key, executableSetting]);
    }
    git(source, ["config", "filter.poison.required", "true"]);
    const originalConfig = await readFile(join(source, ".git", "config"));
    const binding = await custody.prepareProject({ projectId: "inherited", repositoryId: "inherited", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: source, workspaceRoot: source });
    assert.equal(binding.setupInspection.git, "unchecked");
    const work = task(binding, "inherited-work", "builder"), checkout = await custody.allocateForExecution(work);
    await commit(checkout.workspace, "result.txt", "integrated\n");
    const result = await custody.seal({ ...work, workspace: checkout.workspace });
    const integration = task(binding, "inherited-integration", "integrator", result), merged = await custody.allocateForExecution(integration);
    git(merged.workspace, ["merge", "--ff-only", result.commitSha]);
    const candidate = await custody.seal({ ...integration, workspace: merged.workspace });
    const publication = { projectId: binding.projectId, candidateId: candidate.candidateId,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.initialCommit };
    // ADR-336: an edit to a file the merge changes refuses it; an edit elsewhere stays, as below.
    await writeFile(join(source, "result.txt"), "human edit\r\n");
    assert.equal((await custody.inspectWorkspace(source)).git, "dirty");
    await assert.rejects(custody.publish(publication), /PROJECT_GIT_WORKSPACE_DIRTY/u);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.initialCommit);
    assert.equal(await readFile(join(source, "result.txt"), "utf8"), "human edit\r\n");
    await writeFile(join(source, "result.txt"), "original\r\n");
    await assert.rejects(custody.publish(publication, async () => { throw new Error("fixture interrupted before custody update"); }), /fixture interrupted/u);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.initialCommit);
    await writeFile(included, inherited.replace("autocrlf = true", "autocrlf = false"));
    await assert.rejects(restart().publish(publication), /PROJECT_GIT_WORKSPACE_TEXT_CONFIGURATION_CHANGED/u);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.initialCommit);
    await writeFile(included, inherited.replace("eol = crlf", "eol = unsupported"));
    await assert.rejects(restart().publish(publication), /PROJECT_GIT_WORKSPACE_TEXT_CONFIGURATION_UNSUPPORTED/u);
    await writeFile(included, inherited);
    const receiptPath = join(dirname(binding.repositoryPath), "workspace-publications", hash(candidate.candidateId) + ".json");
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    assert.deepEqual(receipt.textConfiguration, { "core.autocrlf": "true", "core.eol": "crlf", "core.safecrlf": "warn" });
    // Reproduce the old binary's durable boundary: legacy receipt, custody ref
    // advanced, original checkout unchanged. This edits only the test fixture.
    delete receipt.textConfiguration; await writeFile(receiptPath, JSON.stringify(receipt));
    git(binding.repositoryPath, ["update-ref", binding.integrationRef, candidate.commitSha, binding.initialCommit]);
    assert.equal(git(source, ["rev-parse", "HEAD"]), binding.initialCommit);
    // A filtered binary file the merge does not change keeps the human's edit, and the filter never runs.
    const edited = Buffer.from("binary\0human edit\n");
    await writeFile(join(source, "binary.dat"), edited);
    assert.equal((await restart().publish(publication)).status, "applied");
    assert.equal(git(source, ["rev-parse", "HEAD"]), candidate.commitSha);
    assert.deepEqual(await readFile(join(source, "binary.dat")), edited);
    assert.equal((await restart().inspectWorkspace(source)).git, "dirty");
    await writeFile(join(source, "binary.dat"), binary);
    assert.equal((await restart().inspectWorkspace(source)).git, "clean");
    assert.equal(await readFile(join(source, "result.txt"), "utf8"), "integrated\r\n");
    assert.deepEqual(await readFile(join(source, "binary.dat")), binary);
    assert.deepEqual(await readFile(join(source, ".git", "config")), originalConfig);
    await assert.rejects(lstat(marker), { code: "ENOENT" });
    assert.equal((await restart().publish(publication)).status, "alreadyApplied");
  }));
  await assertContractCase("P10OUTSEAL-01/FR-GIT-001/004: clean-folder integration survives process death after file checkout", () => fixture(async ({ root, custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "folder-recovery", repositoryId: "folder-recovery", repositoryGeneration: 1, sourceKind: "empty" });
    assert.equal(git(binding.workspaceRoot, ["branch", "--show-current"]), "main");
    const work = task(binding, "folder-work", "builder"), workspace = await custody.allocateForExecution(work);
    await commit(workspace.workspace, "result.txt", "saved result\n");
    const result = await custody.seal({ ...work, workspace: workspace.workspace });
    assert.deepEqual((await custody.readFolderTree(binding.projectId)).entries, [], "submission leaves the project folder unchanged");
    const integration = task(binding, "folder-integration", "integrator", result), checkout = await custody.allocateForExecution(integration);
    git(checkout.workspace, ["merge", "--ff-only", result.commitSha]);
    const candidate = await custody.seal({ ...integration, workspace: checkout.workspace });
    const publication = { projectId: binding.projectId, candidateId: candidate.candidateId, targetRef: binding.integrationRef, expectedTargetCommit: binding.initialCommit };
    git(binding.workspaceRoot, ["switch", "-c", "user-topic"]);
    await assert.rejects(custody.publish(publication), /PROJECT_GIT_WORKSPACE_BRANCH_CHANGED/u);
    git(binding.workspaceRoot, ["switch", "main"]);
    git(binding.workspaceRoot, ["commit", "--allow-empty", "-m", "user commit"]);
    assert.equal((await custody.publish(publication)).status, "conflict");
    git(binding.workspaceRoot, ["reset", "--hard", binding.initialCommit]);
    await writeFile(join(binding.workspaceRoot, ".git", "MERGE_HEAD"), candidate.commitSha);
    await assert.rejects(custody.publish(publication), /PROJECT_GIT_WORKSPACE_OPERATION_IN_PROGRESS/u);
    await rm(join(binding.workspaceRoot, ".git", "MERGE_HEAD"));
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.initialCommit);
    const child = fork(new URL("./project-workspace-publication-worker.mjs", import.meta.url), [root, binding.workspaceRoot, JSON.stringify(publication)],
      { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] });
    try {
      const { message, exited } = await publicationBoundary(child);
      assert.equal(message.boundary, "filesAppliedBeforeIndex");
      child.kill("SIGKILL"); await exited;
      assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.initialCommit);
      assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), binding.initialCommit);
      assert.equal(await readFile(join(binding.workspaceRoot, "result.txt"), "utf8"), "saved result\n");
      assert.equal((await restart().publish(publication)).status, "applied");
      assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), candidate.commitSha);
      assert.equal((await custody.inspectWorkspace(binding.workspaceRoot)).git, "clean");
      assert.equal(git(binding.workspaceRoot, ["status", "--porcelain"]), "",
        "published folder is clean in ordinary Git, including private workspace exclusions");
      const view = await custody.readFolderTree(binding.projectId);
      assert.match(view.commitSha, /^folder:[a-f0-9]{64}$/u);
      assert.deepEqual(view.entries.map(({ path }) => path), ["result.txt"]);
      assert.equal(Buffer.from(await restart().readFolderFile(binding.projectId, view.commitSha, "result.txt")).toString(), "saved result\n");
      await writeFile(join(binding.workspaceRoot, "result.txt"), "human edit\n");
      await assert.rejects(custody.readFolderFile(binding.projectId, view.commitSha, "result.txt"), /WORKSPACE_REVISION_UNAVAILABLE/u);
      const current = await custody.readFolderTree(binding.projectId);
      assert.equal(Buffer.from(await custody.readFolderFile(binding.projectId, current.commitSha, "result.txt")).toString(), "human edit\n");
      assert.equal(Buffer.from(await custody.readFile(binding.projectId, candidate.commitSha, "result.txt")).toString(), "saved result\n");
      assert.equal(git(binding.workspaceRoot, ["rev-parse", "HEAD"]), candidate.commitSha, "file reads never create commits");
      await mkdir(join(binding.workspaceRoot, "src"));
      await writeFile(join(binding.workspaceRoot, "src", "render.ts"), "export interface RenderOptions { enabled: boolean; }\nexport class RenderState {}\nexport const renderCount = 1;\nexport function render() { return 1; }\nexport const invoke = () => render();\n");
      await writeFile(join(binding.workspaceRoot, "src", "main.py"), "def render():\n    return 1\n\nrender()\n");
      await writeFile(join(binding.workspaceRoot, "src", "use.ts"), "import { render as draw } from \"./render\";\nimport { missing } from \"package\";\ndraw(missing);\n");
      await mkdir(join(binding.workspaceRoot, "node_modules"));
      await writeFile(join(binding.workspaceRoot, "node_modules", "render.ts"), "render();\n");
      const fileSearch = await custody.searchFolder(binding.projectId, "files", "render");
      assert.deepEqual(fileSearch.results.map(({ relativePath }) => relativePath), ["src/render.ts"]);
      assert.match(fileSearch.workspaceRevision, /^folder:[a-f0-9]{64}$/u);
      const functions = await custody.searchFolder(binding.projectId, "functions", "render");
      assert.deepEqual(functions.results.map(({ relativePath, resolution }) => [relativePath, resolution]),
        [["src/render.ts", "syntax"], ["src/main.py", "textual"]]);
      const symbols = await custody.searchFolder(binding.projectId, "symbols", "render");
      for (const name of ["RenderOptions", "RenderState", "renderCount", "render"]) {
        assert.ok(symbols.results.some((result) => result.relativePath === "src/render.ts" && result.name === name && result.resolution === "semantic"),
          `semantic symbol result includes ${name}`);
      }
      // ADR-387: without a site, declarations whose names contain the text (parsed in TS/JS, declaration-shaped elsewhere);
      // at a site, the checker's own answer, or declarations with exactly that name.
      const definitions = await custody.searchFolder(binding.projectId, "definitions", "render");
      assert.deepEqual(definitions.results.map(({ kind, relativePath, name, line, column, resolution }) => [kind, relativePath, name, line, column, resolution]),
        [["definition", "src/render.ts", "RenderOptions", 1, 18, "syntax"], ["definition", "src/render.ts", "RenderState", 2, 14, "syntax"],
          ["definition", "src/render.ts", "renderCount", 3, 14, "syntax"], ["definition", "src/render.ts", "render", 4, 17, "syntax"],
          ["definition", "src/main.py", "render", 1, 5, "textual"]]);
      const resolved = await custody.searchFolder(binding.projectId, "definitions", "render", { path: "src/render.ts", line: 5, column: 29 });
      assert.deepEqual(resolved.results.map(({ relativePath, line, column, resolution }) => [relativePath, line, column, resolution]),
        [["src/render.ts", 4, 17, "semantic"]]);
      const cursorAtEnd = await custody.searchFolder(binding.projectId, "definitions", "render", { path: "src/render.ts", line: 5, column: 35 });
      assert.deepEqual(cursorAtEnd.results.map(({ line, resolution }) => [line, resolution]), [[4, "semantic"]], "a cursor just after the name counts");
      const aliased = await custody.searchFolder(binding.projectId, "definitions", "draw", { path: "src/use.ts", line: 3, column: 1 });
      assert.deepEqual(aliased.results.map(({ relativePath, name, line, resolution }) => [relativePath, name, line, resolution]),
        [["src/render.ts", "render", 4, "semantic"]], "an import alias resolves to the declaration it names");
      const packaged = await custody.searchFolder(binding.projectId, "definitions", "missing", { path: "src/use.ts", line: 3, column: 6 });
      assert.deepEqual(packaged.results.map(({ relativePath, line, resolution }) => [relativePath, line, resolution]),
        [["src/use.ts", 2, "semantic"]], "a package's name resolves to its import");
      const drifted = await custody.searchFolder(binding.projectId, "definitions", "render", { path: "src/render.ts", line: 1, column: 1 });
      assert.deepEqual(drifted.results.map(({ relativePath, line, resolution }) => [relativePath, line, resolution]),
        [["src/render.ts", 4, "syntax"], ["src/main.py", 1, "textual"]], "a site that no longer reads as the name finds that exact name");
      const pastEnd = await custody.searchFolder(binding.projectId, "definitions", "render", { path: "src/render.ts", line: 99, column: 400 });
      assert.equal(pastEnd.results.length, 2);
      const references = await custody.searchFolder(binding.projectId, "references", "render");
      assert.ok(references.results.some((result) => result.relativePath === "src/render.ts" && result.line === 5 && result.resolution === "semantic"));
      assert.ok(references.results.some((result) => result.relativePath === "src/main.py" && result.line === 4 && result.resolution === "textual"));
      assert.equal(references.results.some((result) => result.relativePath.startsWith("node_modules/")), false);
      assert.deepEqual(references.coverage, { semanticLanguages: ["typescript", "javascript"], textualFallback: true });
      await rm(join(binding.workspaceRoot, "src"), { recursive: true });
      await rm(join(binding.workspaceRoot, "node_modules"), { recursive: true });
      await mkdir(join(binding.workspaceRoot, ".orchestra", "private"), { recursive: true });
      await writeFile(join(binding.workspaceRoot, ".orchestra", "private", "hidden.txt"), "private");
      await writeFile(join(binding.workspaceRoot, ".env"), "not public");
      assert.deepEqual((await custody.readFolderTree(binding.projectId)).entries.map(({ path }) => path), ["result.txt"]);
      // ADR-336: what the view cannot show is left out or withheld, never the whole folder.
      const outside = join(root, "outside"); await mkdir(outside);
      await symlink(outside, join(binding.workspaceRoot, "linked"), "junction");
      await writeFile(join(binding.workspaceRoot, "keys.ini"), "access_token = " + "t".repeat(24) + "\n");
      await writeFile(join(binding.workspaceRoot, "intro.mov"), Buffer.alloc(31 * 1024 * 1024, 1));
      if (process.platform !== "win32") await writeFile(join(binding.workspaceRoot, "trailing."), "not portable\n");
      const partial = await custody.readFolderTree(binding.projectId);
      assert.deepEqual(partial.entries.map(({ path, sizeBytes }) => [path, sizeBytes]),
        [["intro.mov", 31 * 1024 * 1024], ["keys.ini", 40], ["result.txt", 11]]);
      await assert.rejects(custody.readFolderFile(binding.projectId, partial.commitSha, "keys.ini"), /PROJECT_GIT_FILE_HIDDEN/u);
      await assert.rejects(custody.readFolderFile(binding.projectId, partial.commitSha, "intro.mov"), /PROJECT_GIT_FILE_LIMIT/u);
      assert.equal(Buffer.from(await custody.readFolderFile(binding.projectId, partial.commitSha, "result.txt")).toString(), "human edit\n");
    } finally {
      if (child.exitCode === null && child.signalCode === null) { const ended = once(child, "exit"); child.kill("SIGKILL"); await ended; }
    }
  }));
  await assertContractCase("P10OUTSEAL-01/FR-GIT-001: setup observes branches and dirty files without modifying the source", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "setup-source"); await mkdir(source);
    assert.deepEqual(await custody.inspectWorkspace(source), { observedAt: NOW, hasFiles: false, git: "none" });
    git(source, ["init", "--initial-branch=topic"]);
    assert.deepEqual(await custody.inspectWorkspace(source), { observedAt: NOW, hasFiles: false, git: "unborn", branch: "topic" });
    const empty = await custody.prepareProject({ projectId: "empty-setup", repositoryId: "empty-setup", repositoryGeneration: 1, sourceKind: "auto", sourceRoot: source });
    assert.equal(empty.integrationRef, "refs/heads/main");
    assert.equal(empty.workspaceRoot, await realpath(source), "a source-only request binds the existing folder");
    assert.equal(git(source, ["branch", "--show-current"]), "main", "an unborn selected repository is initialized in place");
    assert.equal((await restart().readProject(empty.projectId)).integrationRef, "refs/heads/main");
    const selectedRoot = join(root, "selected-unborn"); await mkdir(selectedRoot);
    git(selectedRoot, ["init", "--initial-branch=topic"]);
    const excludePath = join(selectedRoot, ".git", "info", "exclude");
    await writeFile(excludePath, "# Human exclusions\r\nlocal-notes.txt");
    const selectedConfig = await readFile(join(selectedRoot, ".git", "config"));
    const selected = await custody.prepareProject({ projectId: "selected-unborn", repositoryId: "selected-unborn", repositoryGeneration: 1,
      sourceKind: "auto", sourceRoot: selectedRoot, workspaceRoot: selectedRoot });
    assert.equal(selected.integrationRef, "refs/heads/main");
    assert.equal(git(selectedRoot, ["branch", "--show-current"]), "main");
    assert.equal(git(selectedRoot, ["rev-parse", "HEAD"]), selected.initialCommit);
    assert.equal((await custody.inspectWorkspace(selectedRoot)).git, "clean");
    assert.deepEqual(await readFile(join(selectedRoot, ".git", "config")), selectedConfig);
    await mkdir(join(selectedRoot, ".orchestra", "workspaces"), { recursive: true });
    await writeFile(join(selectedRoot, ".orchestra", "workspaces", "private.txt"), "private");
    assert.equal(await readFile(excludePath, "utf8"), "# Human exclusions\r\nlocal-notes.txt\n/.orchestra/\n");
    assert.equal(git(selectedRoot, ["status", "--porcelain"]), "", "new private workspaces do not dirty initialized main");
    await writeFile(join(selectedRoot, "local-notes.txt"), "human ignored file\n");
    assert.equal((await custody.inspectWorkspace(selectedRoot)).git, "clean", "read-only inspection honors the source's data-only Git exclusions");
    await commit(source, "readme.txt", "baseline\n");
    const head = git(source, ["rev-parse", "HEAD"]);
    const clean = await custody.inspectWorkspace(source);
    assert.deepEqual(clean, { observedAt: NOW, hasFiles: true, git: "clean", branch: "main", headCommit: head });
    await writeFile(join(source, "readme.txt"), "staged\n"); git(source, ["add", "readme.txt"]);
    await writeFile(join(source, "readme.txt"), "unstaged\n"); await writeFile(join(source, "new.txt"), "new\n");
    const paths = [".git/HEAD", ".git/index", ".git/config", "readme.txt", "new.txt"];
    const before = await snapshot(source, paths);
    const dirty = await custody.inspectWorkspace(source);
    assert.equal(dirty.git, "dirty"); assert.equal(dirty.branch, "main");
    const binding = await custody.prepareProject({ projectId: "source-setup", repositoryId: "source-setup", repositoryGeneration: 1, sourceKind: "auto", sourceRoot: source });
    assert.equal(binding.integrationRef, "refs/heads/main"); assert.deepEqual(binding.setupInspection, { ...dirty, git: "unchecked" });
    assert.deepEqual(await snapshot(source, paths), before);
    git(source, ["checkout", "--detach", head]);
    const detached = await custody.inspectWorkspace(source); assert.equal(detached.branch, undefined); assert.equal(detached.headCommit, head);
  }));
  await verifyGitHistoryPolicyContract();

  await assertContractCase("FR-GIT-001/004/FR-RUNTIME-008: current Task recovery retains branch, history, index and unfinished merge in its persistent workspace", () => fixture(async ({ custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "recovery", repositoryId: "recovery-repo", repositoryGeneration: 1, sourceKind: "empty" });
    const originalInput = task(binding, "old-attempt", "agent");
    const original = await custody.allocateForExecution(originalInput);
    await commit(original.workspace, "work.txt", "committed work\n");
    git(original.workspace, ["switch", "-c", "feature/preserved"]);
    const head = git(original.workspace, ["rev-parse", "HEAD"]);
    await writeFile(join(original.workspace, "work.txt"), "staged work\n");
    git(original.workspace, ["add", "work.txt"]);
    await writeFile(join(original.workspace, "work.txt"), "unfinished unstaged work\n");
    await writeFile(join(original.workspace, "untracked.txt"), "unfinished new file\n");
    await writeFile(gitPath(original.workspace, "MERGE_HEAD"), `${binding.currentCommit}\n`);
    await writeFile(gitPath(original.workspace, "MERGE_MSG"), "preserved unfinished merge\n");
    const paths = [".git/HEAD", ".git/index", ".git/MERGE_HEAD", ".git/MERGE_MSG", "work.txt", "untracked.txt"];
    const before = await snapshot(original.workspace, paths);
    const nextInput = { ...originalInput, attemptId: "new-attempt", fence: 2, predecessor: original, excludeOutput: true };
    const restarted = restart();
    await restarted.restoreAttempt(original);
    const recovered = await restarted.recoverAttempt(nextInput);
    assert.equal(recovered.workItemId, original.workItemId);
    assert.equal(recovered.agentId, original.agentId);
    assert.equal(recovered.fence, 2);
    assert.equal(recovered.workspace, original.workspace);
    assert.equal(git(recovered.workspace, ["rev-parse", "HEAD"]), head);
    assert.equal(git(recovered.workspace, ["symbolic-ref", "--short", "HEAD"]), "feature/preserved");
    assert.deepEqual(await snapshot(recovered.workspace, paths), before);
    assert.deepEqual(await snapshot(original.workspace, paths), before);
    await writeFile(join(recovered.workspace, "work.txt"), "continued recovery\n");
    assert.equal(await readFile(join(original.workspace, "work.txt"), "utf8"), "continued recovery\n");
    assert.equal((await restart().recoverAttempt(nextInput)).workspace, recovered.workspace, "same fenced recovery is idempotent");
    await assert.rejects(restarted.recoverAttempt({ ...nextInput, agentId: "another-agent" }), /RECOVERY_BINDING_CHANGED/);
    await assert.rejects(restarted.recoverAttempt({ ...nextInput, fence: 1 }), /RECOVERY_BINDING_CHANGED/);
  }));
  await assertContractCase("ADR-230/FR-GIT-001: binding existing Git history preserves source without a content admission scan", () => fixture(async ({ root, custody }) => {
    const source = join(root, "security-source");
    await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    const fixtures = [
      ["service/src/infrastructure/diagnostics/tests/diagnostic-record.checks.mjs", "../../diagnostics/tests/diagnostic-record.checks.mjs"],
      ["service/src/composition/sidecar/tests/runtime.checks.mjs", "../../../composition/sidecar/tests/runtime.checks.mjs"],
    ];
    for (const [path, location] of fixtures) {
      await mkdir(join(source, dirname(path)), { recursive: true });
      await commit(source, path, await readFile(new URL(location, import.meta.url)));
    }
    const initial = git(source, ["rev-parse", "HEAD"]);

    const prepare = (projectId) => custody.prepareProject({ projectId, repositoryId: projectId,
      repositoryGeneration: 1, sourceKind: "git", sourceRoot: source });
    const binding = await prepare("synthetic-source");
    assert.equal(binding.initialCommit, initial);
    for (const [path] of fixtures) {
      assert.deepEqual(Buffer.from(await custody.readFile(binding.projectId, initial, path)), await readFile(join(source, path)));
    }
    // Existing committed fixtures are not revalidated during binding; dirty work stays untouched.
    for (const [index, token] of [["AKIA", "IOSFODNN7EXAMPLE"].join(""), ["ghp", "abcdefghijklmnopqrstuvwxyz0123"].join("_")].entries()) {
      const path = "security-negative.test.mjs";
      await commit(source, path, JSON.stringify(token));
      const refusedHead = git(source, ["rev-parse", "HEAD"]);
      await writeFile(join(source, path), "// Uncommitted cleanup is not the import baseline.\n");
      const bound = await prepare("existing-source-" + index);
      assert.equal(bound.initialCommit, refusedHead, "binding existing history does not scan source contents");
      assert.equal((await custody.readProject(bound.projectId)).currentCommit, refusedHead);
      assert.equal(git(source, ["rev-parse", "HEAD"]), refusedHead);
      assert.equal(await readFile(join(source, path), "utf8"), "// Uncommitted cleanup is not the import baseline.\n");
      await commit(source, path, "// Clean committed source.\n");
      const cleanedHead = git(source, ["rev-parse", "HEAD"]);
      assert.equal((await prepare("cleaned-source-" + index)).initialCommit, cleanedHead);
      assert.equal(git(source, ["rev-parse", "HEAD"]), cleanedHead);
      assert.equal(git(source, ["symbolic-ref", "--short", "HEAD"]), "main");
    }
  }));

  await assertContractCase("FR-GIT-001/004/PM-134: historical same-Task publication survives restart and preserves dirty project files", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "upstream-source"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "baseline.txt", "baseline\n");
    const initial = git(source, ["rev-parse", "HEAD"]);
    const binding = await custody.prepareProject({ projectId: "upstream", repositoryId: "upstream-repo", repositoryGeneration: 1, sourceKind: "git", sourceRoot: source });
    await commit(source, "upstream.txt", "source update\n");
    const latest = git(source, ["rev-parse", "HEAD"]);
    git(source, ["update-ref", "refs/remotes/origin/main", latest]);
    git(source, ["reset", "--hard", initial]);
    await writeFile(join(source, "baseline.txt"), "staged human change\n"); git(source, ["add", "baseline.txt"]);
    await writeFile(join(source, "baseline.txt"), "unstaged human change\n");
    await writeFile(join(source, "untracked.txt"), "keep\n");
    await writeFile(join(source, ".git", "packed-refs"), "# pack-refs with: peeled fully-peeled sorted\n" +
      Array.from({ length: 975 }, (_, index) => `${initial} refs/heads/codex/fixture-${String(index).padStart(4, "0")}\n`).join(""));
    const original = await snapshot(source, [".git/HEAD", ".git/index", ".git/config", ".git/packed-refs", ".git/refs/heads/main", ".git/refs/remotes/origin/main", "baseline.txt", "untracked.txt"]);
    const status = await restart().readUpstream(binding.projectId);
    assert.equal(status.status, "connected");
    assert.deepEqual(status.refs.slice(0, 2), [
      { sourceRef: "refs/heads/main", commitSha: initial }, { sourceRef: "refs/remotes/origin/main", commitSha: latest }]);
    assert.ok(status.refs.length <= 100); assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(status.refs))) <= 8 * 1024);
    assert.equal(status.refs.length + status.refsOmitted, 977);
    const input = { projectId: binding.projectId, receiptId: "upstream:refresh", sourceRef: "refs/remotes/origin/main", expectedSourceCommit: latest, sourceVersion: 1 };
    await assert.rejects(custody.refreshUpstream({ ...input, expectedSourceCommit: initial }), /UPSTREAM_REF_CHANGED/u);
    for (const sourceRef of ["main", "HEAD", "https://example.com/main", "refs/heads/../main", "refs/heads/main.lock", "refs/tags/main"]) {
      assert.throws(() => custody.refreshUpstream({ ...input, sourceRef }), /UPSTREAM_REF_INVALID/u);
    }
    const receipt = await custody.refreshUpstream(input);
    assert.equal(receipt.sourceRef, input.sourceRef); assert.equal(receipt.commitSha, latest); assert.equal(receipt.sourceVersion, 1);
    assert.equal(JSON.stringify(receipt).includes(source), false);
    assert.deepEqual(await restart().refreshUpstream(input), receipt);
    assert.deepEqual(await restart().readUpstreamReceipt(binding.projectId, receipt.receiptId), receipt);
    assert.equal(await custody.readUpstreamReceipt("other-project", receipt.receiptId), undefined);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, initial);
    assert.equal((await custody.listCandidates(binding.projectId)).length, 0);
    await assert.rejects(custody.readFile(binding.projectId, latest, "upstream.txt"), /REVISION_UNAVAILABLE/u);
    const proof = { receiptId: receipt.receiptId, commitSha: latest };
    assert.equal(Buffer.from(await restart().readFile(binding.projectId, latest, "upstream.txt", proof)).toString(), "source update\n");
    assert.equal((await custody.readTree(binding.projectId, latest, undefined, proof)).commitSha, latest);
    await assert.rejects(custody.readFile(binding.projectId, latest, "upstream.txt", { ...proof, receiptId: "missing" }), /REVISION_UNAVAILABLE/u);
    await assert.rejects(custody.readFile(binding.projectId, initial, "baseline.txt", proof), /REVISION_UNAVAILABLE/u);
    const request = { ...task(binding, "upstream-integration", "agent"), git: {
      repositoryId: binding.repositoryId, repositoryGeneration: 1, operation: "integration", baseCommit: initial,
      targetRef: binding.integrationRef, expectedTargetCommit: initial,
      upstreamSource: { receiptId: receipt.receiptId, commitSha: latest } } };
    await assert.rejects(custody.allocateForExecution({ ...request, git: { ...request.git, upstreamSource: { receiptId: "not-admitted", commitSha: latest } } }), /UPSTREAM_NOT_ADMITTED/u);
    const omitted = { ...request, agentId: "incomplete-owner", workItemId: "task:omitted-upstream", attemptId: "omitted-upstream" };
    const incomplete = await custody.allocateForExecution(omitted);
    await commit(incomplete.workspace, "unrelated-work.txt", "not an upstream merge\n");
    await assert.rejects(custody.seal({ ...omitted, workspace: incomplete.workspace }), /UPSTREAM_NOT_INTEGRATED/u);
    assert.equal((await custody.listCandidates(binding.projectId)).length, 0);
    const attempt = await custody.allocateForExecution(request);
    assert.equal(git(attempt.workspace, ["remote"]), "");
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), initial);
    assert.equal(git(attempt.workspace, ["rev-parse", `${latest}^{commit}`]), latest);
    git(attempt.workspace, ["merge", "--ff-only", latest]);
    const candidate = await custody.seal({ ...request, workspace: attempt.workspace });
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, initial);
    const publication = { projectId: binding.projectId, candidateId: candidate.candidateId, targetRef: binding.integrationRef, expectedTargetCommit: initial };
    await assert.rejects(restart().publish(publication), /PROJECT_GIT_WORKSPACE_DIRTY/u);
    assert.deepEqual(await snapshot(source, Object.keys(original)), original);
    // The human fixture explicitly preserves/removes its own temporary changes before publication.
    git(source, ["reset", "--hard", initial]);
    await rm(join(source, "untracked.txt"));
    await restart().publish(publication);
    assert.equal(Buffer.from(await custody.readFile(binding.projectId, latest, "upstream.txt")).toString(), "source update\n");
    assert.equal(git(source, ["rev-parse", "HEAD"]), latest);
    // Simulate pre-upstream metadata, then reconnect without replacing the
    // already integrated head, source checkout or sealed candidate history.
    await rm(join(dirname(binding.repositoryPath), "upstream.json"));
    assert.deepEqual(await restart().readUpstream(binding.projectId), { status: "missing", refs: [] });
    const foreign = join(root, "unrelated-source"); await mkdir(foreign); git(foreign, ["init", "--quiet", "--initial-branch=main"]);
    await commit(foreign, "foreign.txt", "unrelated\n");
    await assert.rejects(custody.connectUpstream({ projectId: binding.projectId, repositoryId: binding.repositoryId, repositoryGeneration: 1, sourceRoot: foreign }), /PROJECT_GIT_/u);
    assert.equal((await custody.readUpstream(binding.projectId)).status, "missing");
    await custody.connectUpstream({ projectId: binding.projectId, repositoryId: binding.repositoryId, repositoryGeneration: 1, sourceRoot: source });
    const reconnected = await restart().readUpstream(binding.projectId);
    assert.equal(reconnected.status, "connected");
    assert.equal(reconnected.refs.find(ref => ref.sourceRef === "refs/heads/main").commitSha, latest);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, latest);
    assert.equal((await custody.listCandidates(binding.projectId)).length, 1);
    assert.equal(git(source, ["rev-parse", "HEAD"]), latest);
  }));

  await assertContractCase("FR-GIT-001/NFR-SEC-001: disconnected source, unrelated history and unsafe updated trees fail without advancing project refs", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "guarded-source"); await mkdir(source); git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "baseline.txt", "base\n");
    const binding = await custody.prepareProject({ projectId: "guarded-upstream", repositoryId: "guarded-repo", repositoryGeneration: 1, sourceKind: "git", sourceRoot: source });
    await commit(source, ".env", "PRIVATE_VALUE=not-admitted\n");
    const updated = git(source, ["rev-parse", "HEAD"]);
    const input = { projectId: binding.projectId, receiptId: "upstream:guarded", sourceRef: "refs/heads/main", expectedSourceCommit: updated, sourceVersion: 1 };
    await assert.rejects(custody.refreshUpstream(input), /PRIVATE_PATH_FORBIDDEN/u);
    assert.equal(await custody.readUpstreamReceipt(binding.projectId, input.receiptId), undefined);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, updated, "observing refs does not inspect source paths");
    const relocated = join(root, "relocated-source"); await rename(source, relocated);
    const unavailable = await restart().readUpstream(binding.projectId);
    assert.equal(unavailable.status, "unavailable"); assert.deepEqual(unavailable.refs, []);
    assert.match(unavailable.reasonCode, /^[A-Z][A-Z0-9_]+$/u);
    await assert.rejects(custody.refreshUpstream(input));
    await assert.rejects(custody.readProject(binding.projectId), /PROJECT_GIT_/u);
    const empty = await custody.prepareProject({ projectId: "no-source", repositoryId: "empty-repo", repositoryGeneration: 1, sourceKind: "empty" });
    assert.deepEqual(await custody.readUpstream(empty.projectId), { status: "notApplicable", refs: [] });
  }));

  await assertContractCase("UI-159/160/FR-GIT-001: candidate numstat and complete diffs preserve rename, binary and literal filename truth", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "diff-source"); await mkdir(source);
    for (const [path, contents] of Object.entries({ "old-name.txt": "rename exact\n", "modified.txt": "alpha\nbeta\ngamma\n",
      "deleted.txt": "delete\nline\n", "asset.bin": Buffer.from([0, 1, 2]) })) await writeFile(join(source, path), contents);
    const binding = await custody.prepareProject({ projectId: "diff-project", repositoryId: "diff-repo", repositoryGeneration: 1,
      sourceKind: "files", sourceRoot: source });
    const input = task(binding, "diff", "agent"); const attempt = await custody.allocateForExecution(input);
    const hostile = "-- strange[1] café.txt";
    await rename(join(attempt.workspace, "old-name.txt"), join(attempt.workspace, "new-name.txt"));
    await writeFile(join(attempt.workspace, "modified.txt"), "alpha\nBETA\ngamma\nextra\n");
    await rm(join(attempt.workspace, "deleted.txt"));
    await writeFile(join(attempt.workspace, "asset.bin"), Buffer.from([0, 3, 4]));
    await writeFile(join(attempt.workspace, hostile), "hostile-safe\n");
    git(attempt.workspace, ["add", "--all", "--", "."]); git(attempt.workspace, ["commit", "--quiet", "-m", "diff fixture"]);
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    assert.deepEqual(candidate.changedPaths, [hostile, "asset.bin", "deleted.txt", "modified.txt", "new-name.txt", "old-name.txt"].sort(),
      "the single raw diff preserves both sides of a rename and all literal paths for admission");
    const changes = await restart().readCandidateChanges(binding.projectId, candidate.candidateId);
    assert.equal(changes.candidateId, candidate.candidateId); assert.equal(changes.baseCommit, binding.initialCommit);
    assert.equal(changes.commitSha, candidate.commitSha); assert.equal(changes.filesChanged, 5);
    assert.equal(changes.additions, 3); assert.equal(changes.deletions, 3); assert.equal(changes.binaryFiles, 1);
    assert.deepEqual(changes.files.find(({ path }) => path === "new-name.txt"), {
      path: "new-name.txt", previousPath: "old-name.txt", status: "renamed", additions: 0, deletions: 0, binary: false });
    assert.deepEqual(changes.files.find(({ path }) => path === "asset.bin"), {
      path: "asset.bin", status: "modified", additions: null, deletions: null, binary: true });
    assert.equal(changes.files.find(({ path }) => path === "deleted.txt").status, "deleted");
    const patch = await restart().readCandidateDiff(binding.projectId, candidate.candidateId);
    assert.ok(patch.patch.includes("+BETA\n")); assert.ok(patch.patch.includes("-beta\n"));
    assert.ok(patch.patch.includes("rename from old-name.txt\n")); assert.ok(patch.patch.includes("rename to new-name.txt\n"));
    assert.ok(patch.patch.includes("Binary files a/asset.bin and b/asset.bin differ")); assert.equal(patch.patch.includes("GIT binary patch"), false);
    const literal = await custody.readCandidateDiff(binding.projectId, candidate.candidateId, hostile);
    assert.equal(literal.path, hostile); assert.ok(literal.patch.includes("+hostile-safe\n")); assert.equal(literal.patch.includes("modified.txt"), false);
    const renamed = await custody.readCandidateDiff(binding.projectId, candidate.candidateId, "new-name.txt");
    assert.ok(renamed.patch.includes("rename from old-name.txt\n"));
    for (const path of ["../private", ".git/config", ".orchestra/private", ":(glob)*", "a\u0000b", "x\\y", "<script>.txt"]) {
      await assert.rejects(custody.readCandidateDiff(binding.projectId, candidate.candidateId, path), /PROJECT_GIT_(?:PATH_INVALID|PRIVATE_PATH_FORBIDDEN)/u);
    }
    for (const path of ["unknown.txt", "old-name.txt"]) await assert.rejects(custody.readCandidateDiff(binding.projectId, candidate.candidateId, path), /DIFF_FILE_UNAVAILABLE/u);
    await assert.rejects(custody.readCandidateChanges(binding.projectId, "missing"), /CANDIDATE_MISSING/u);
    await assert.rejects(custody.readCandidateDiff("foreign", candidate.candidateId), /BINDING_MISSING/u);
    await commit(attempt.workspace, "later.txt", "not part of this sealed candidate\n");
    assert.deepEqual(await custody.readCandidateChanges(binding.projectId, candidate.candidateId), changes);
    assert.equal((await custody.readCandidateDiff(binding.projectId, candidate.candidateId)).patch, patch.patch);
    // The immutable project baseline remains pinned-read authority after integration.
    const integratedTask = task(binding, "integrate-diff", "lead", candidate);
    const integration = await custody.allocateForExecution(integratedTask);
    git(integration.workspace, ["merge", "--ff-only", candidate.commitSha]);
    const integrated = await custody.seal({ ...integratedTask, workspace: integration.workspace });
    await custody.publish({ projectId: binding.projectId, candidateId: integrated.candidateId, targetRef: binding.integrationRef, expectedTargetCommit: binding.initialCommit });
    assert.equal(Buffer.from(await custody.readFile(binding.projectId, binding.initialCommit, "old-name.txt")).toString(), "rename exact\n");
    assert.equal((await restart().readCandidateDiff(binding.projectId, candidate.candidateId)).patch, patch.patch);
  }));
  await assertContractCase("UI-159/160: oversized and non-UTF8 candidate patches fail explicitly without truncation or binary payload expansion", () => fixture(async ({ custody }) => {
    const binding = await custody.prepareProject({ projectId: "limits", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "limit", "agent"); const attempt = await custody.allocateForExecution(input);
    await writeFile(join(attempt.workspace, "bytes.txt"), "x".repeat(1024 * 1024 + 1) + "\n");
    await writeFile(join(attempt.workspace, "lines.txt"), "line\n".repeat(20_001));
    await writeFile(join(attempt.workspace, "encoding.txt"), Buffer.from([255, 97, 10]));
    git(attempt.workspace, ["add", "--all", "--", "."]); git(attempt.workspace, ["commit", "--quiet", "-m", "bounded diff fixture"]);
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    const changes = await custody.readCandidateChanges(binding.projectId, candidate.candidateId);
    assert.equal(changes.filesChanged, 3); assert.equal(changes.additions, 20_003);
    for (const path of [undefined, "bytes.txt", "lines.txt"]) await assert.rejects(custody.readCandidateDiff(binding.projectId, candidate.candidateId, path), /PROJECT_GIT_DIFF_LIMIT/u);
    await assert.rejects(custody.readCandidateDiff(binding.projectId, candidate.candidateId, "encoding.txt"), /PROJECT_GIT_ENCODING_INVALID/u);
  }));
  await assertContractCase("FR-GIT-001/004: agent-selected branches seal actual named HEAD without changing attempt custody or sibling work", () => fixture(async ({ custody, restart, onCreateId }) => {
    const binding = await custody.prepareProject({ projectId: "branch-choice", repositoryId: "repo-branch", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "branch-work", "agent"); const attempt = await custody.allocateForExecution(input);
    const siblingInput = task(binding, "sibling-work", "sibling"); const sibling = await custody.allocateForExecution(siblingInput);
    git(attempt.workspace, ["switch", "-c", "feature/café"]);
    git(attempt.workspace, ["branch", "-d", attempt.branch]);
    await commit(attempt.workspace, "chosen.txt", "selected branch\n");
    for (const coordinate of [{ agentId: "foreign" }, { fence: 2 }, { workspace: sibling.workspace }]) {
      await assert.rejects(custody.seal({ ...input, workspace: attempt.workspace, ...coordinate }), /PROJECT_GIT_ATTEMPT_/u);
    }
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    assert.equal(candidate.branch, "feature/café");
    assert.equal(candidate.baseCommit, binding.initialCommit);
    assert.equal(candidate.commitSha, git(attempt.workspace, ["rev-parse", "HEAD"]));
    assert.deepEqual(await restart().readCandidate(binding.projectId, candidate.candidateId), candidate);
    assert.deepEqual(await restart().allocateForExecution(input), attempt, "allocation retains its original branch metadata after local deletion");
    assert.equal(git(sibling.workspace, ["symbolic-ref", "--short", "HEAD"]), sibling.branch);
    assert.equal(git(sibling.workspace, ["rev-parse", "HEAD"]), binding.initialCommit);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.initialCommit);
    git(attempt.workspace, ["switch", "-c", "feature/renamed"]);
    await assert.rejects(custody.seal({ ...input, workspace: attempt.workspace }), /CANDIDATE_BRANCH_CONFLICT/u);
    assert.deepEqual(await custody.readCandidate(binding.projectId, candidate.candidateId), candidate);
    git(attempt.workspace, ["switch", "--detach", candidate.commitSha]);
    await assert.rejects(custody.seal({ ...input, workspace: attempt.workspace }), /ATTEMPT_BRANCH_REQUIRED/u);
    git(attempt.workspace, ["switch", "feature/café"]);
    await commit(attempt.workspace, "race.txt", "later observation\n");

    onCreateId(() => git(attempt.workspace, ["switch", "-c", "feature/raced"]));
    await assert.rejects(custody.seal({ ...input, workspace: attempt.workspace }), /ATTEMPT_CHANGED_DURING_CAPTURE/u);
    assert.deepEqual(await custody.listCandidates(binding.projectId), [candidate]);
  }));

  await assertContractCase("FR-GIT-001/002: empty and file sources bind once, copy admitted files, and preserve selected data", () => fixture(async ({ root, custody }) => {
    const request = { projectId: "empty", repositoryId: "repo-empty", repositoryGeneration: 1, sourceKind: "empty" };
    const empty = await custody.prepareProject(request);
    assert.deepEqual((await custody.readTree("empty")).entries, []);
    assert.equal(empty.mode, "managed");
    assert.equal((await custody.prepareProject(request)).initialCommit, empty.initialCommit);
    assert.equal((await custody.prepareProject({ sourceKind: "empty", repositoryGeneration: 1, repositoryId: "repo-empty", projectId: "empty" })).initialCommit, empty.initialCommit);
    await assert.rejects(custody.prepareProject({ ...request, repositoryId: "other" }), /PROJECT_GIT_ALREADY_BOUND/u);
    const source = join(root, "source");
    await mkdir(join(source, "src"), { recursive: true });
    await mkdir(join(source, "node_modules"));
    await mkdir(join(source, ".orchestra"));
    await writeFile(join(source, "src", "main.txt"), "source bytes\n");
    await writeFile(join(source, ".env"), "unadmitted secret\n");
    await writeFile(join(source, "node_modules", "dependency.txt"), "dependency\n");
    const imported = await custody.prepareProject({ projectId: "files", repositoryId: "repo-files", repositoryGeneration: 1, sourceKind: "files", sourceRoot: source });
    assert.equal(await readFile(join(imported.workspaceRoot, "src", "main.txt"), "utf8"), "source bytes\n");
    assert.deepEqual((await custody.readTree("files")).entries.map(({ path }) => path), ["src"]);
    assert.deepEqual((await custody.readTree("files", undefined, "src")).entries.map(({ path }) => path), ["src/main.txt"]);
    assert.equal(Buffer.from(await custody.readFile("files", imported.currentCommit, "src/main.txt")).toString(), "source bytes\n");
    assert.equal(await readFile(join(source, ".env"), "utf8"), "unadmitted secret\n");
    await assert.rejects(custody.readFile("files", imported.currentCommit, "../secret"), /PROJECT_GIT_PATH_INVALID/u);
    await assert.rejects(custody.readTree("files", "a".repeat(40)), /PROJECT_GIT_REVISION_UNAVAILABLE/u);
  }));

  await assertContractCase("direct-workspace-binding/FR-GIT-001: Git-backed imports bind the selected checkout without copying or resetting dirty state", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "imported-git");
    await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "tracked.txt", "baseline\n");
    await writeFile(join(source, "tracked.txt"), "staged\n");
    git(source, ["add", "tracked.txt"]);
    await writeFile(join(source, "tracked.txt"), "unstaged\n");
    await writeFile(join(source, "untracked.txt"), "preserve me\n");
    const paths = [".git/HEAD", ".git/index", ".git/config", "tracked.txt", "untracked.txt"];
    const original = await snapshot(source, paths);
    const originalStatus = git(source, ["status", "--porcelain"]);
    const request = { projectId: "imported-git", repositoryId: "repository:imported-git", repositoryGeneration: 1,
      sourceRoot: source, workspaceRoot: source, workspaceSelectionMode: "importFolder", sourceKind: "auto" };
    const progress = [];
    const binding = await custody.prepareProject(request, value => progress.push(value));
    assert.equal(binding.mode, "selected");
    assert.equal(binding.workspaceRoot, await realpath(source));
    assert.equal(binding.sourceKind, "git");
    assert.equal(progress.some(({ stage }) => stage === "materializing" || stage === "copying"), false,
      "existing Git setup does not report or perform project-folder copying");
    assert.deepEqual(await snapshot(source, paths), original);
    assert.equal(git(source, ["status", "--porcelain"]), originalStatus);
    await assert.rejects(lstat(join(root, "workspaces", hash(request.projectId).slice(0, 24))), { code: "ENOENT" });
    const reopened = await restart().readProject(request.projectId);
    assert.equal(reopened.mode, "selected");
    assert.equal(reopened.workspaceRoot, binding.workspaceRoot);
    assert.deepEqual(await snapshot(reopened.workspaceRoot, paths), original);
    // Plain import-folder sources retain the compatibility copy behavior.
    const plain = join(root, "plain-import");
    await mkdir(plain); await writeFile(join(plain, "plain.txt"), "copy me\n");
    const plainBinding = await custody.prepareProject({ projectId: "plain-import", repositoryId: "repository:plain-import",
      repositoryGeneration: 1, sourceRoot: plain, workspaceRoot: plain, workspaceSelectionMode: "importFolder", sourceKind: "auto" });
    assert.equal(plainBinding.mode, "managed");
    assert.notEqual(plainBinding.workspaceRoot, await realpath(plain));
    assert.equal(await readFile(join(plainBinding.workspaceRoot, "plain.txt"), "utf8"), "copy me\n");
  }));

  await assertContractCase("FR-GIT-001–004: selected history, isolated attempts, immutable candidates and CAS publication survive restart", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "source");
    await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=human"]);
    await commit(source, "baseline.txt", "baseline\n");
    const initial = git(source, ["rev-parse", "HEAD"]);
    await writeFile(join(source, "baseline.txt"), "human staged\n");
    git(source, ["add", "baseline.txt"]);
    await writeFile(join(source, "baseline.txt"), "human dirty\n");
    await writeFile(join(source, "human-untracked.txt"), "keep me\n");
    const configPath = join(source, ".git", "config");
    await writeFile(configPath, await readFile(configPath, "utf8") + "\n[include]\n\tpath = missing-untrusted-config\n[filter \"hostile\"]\n\tclean = exit 79\n");
    const original = await snapshot(source, [".git/HEAD", ".git/index", ".git/config", "baseline.txt", "human-untracked.txt"]);
    const binding = await custody.prepareProject({ projectId: "project", repositoryId: "repository", repositoryGeneration: 1, workspaceRoot: source, sourceRoot: source, sourceKind: "git" });
    assert.equal(binding.initialCommit, initial);
    assert.deepEqual(await snapshot(source, Object.keys(original)), original);
    const work = task(binding, "work", "agent-one");
    const first = await custody.allocateForExecution(work);
    const sibling = await custody.allocateForExecution(task(binding, "sibling", "agent-two"));
    assert.notEqual(first.workspace, sibling.workspace);
    assert.equal((await lstat(join(first.workspace, ".git"))).isFile(), true);
    assert.equal(await realpath(git(first.workspace, ["rev-parse", "--git-common-dir"])), await realpath(join(source, ".git")));
    assert.equal(git(first.workspace, ["remote"]), git(source, ["remote"]));
    assert.equal(await readFile(join(first.workspace, "baseline.txt"), "utf8"), "baseline\n");
    assert.equal((await lstat(join(source, ".git", "objects", initial.slice(0, 2), initial.slice(2)))).nlink, 1);
    await commit(first.workspace, "result.txt", "committed work\n");
    const candidate = await custody.seal({ ...work, workspace: first.workspace });
    assert.equal(candidate.commitSha, git(first.workspace, ["rev-parse", "HEAD"]));
    assert.deepEqual(candidate.changedPaths, ["result.txt"]);
    assert.equal((await custody.readProject("project")).currentCommit, initial);
    assert.equal(git(sibling.workspace, ["rev-parse", "HEAD"]), initial);
    assert.deepEqual(await restart().readCandidate("project", candidate.candidateId), candidate);
    // Simulated process-death boundary: immutable Git ref exists while the
    // final metadata link has not yet been published.
    await rm(join(dirname(binding.repositoryPath), "candidates", createHash("sha256").update(candidate.candidateId).digest("hex") + ".json"));
    assert.deepEqual(await restart().seal({ ...work, workspace: first.workspace }), candidate);
    assert.deepEqual(await custody.seal({ ...work, workspace: first.workspace }), candidate);
    await assert.rejects(custody.seal({ ...work, fence: 2, workspace: first.workspace }), /PROJECT_GIT_ATTEMPT_FENCE_MISMATCH/u);
    const publication = { projectId: "project", candidateId: candidate.candidateId, targetRef: binding.integrationRef, expectedTargetCommit: initial };
    await assert.rejects(custody.publish(publication), /PROJECT_GIT_PUBLICATION_CONTRACT_MISMATCH/u);
    const integration = task(binding, "integration", "manager", candidate);
    const integrateWorkspace = await custody.allocateForExecution(integration);
    git(integrateWorkspace.workspace, ["merge", "--ff-only", candidate.commitSha]);
    const integrated = await custody.seal({ ...integration, workspace: integrateWorkspace.workspace });
    const racingTask = task(binding, "racing", "manager", candidate);
    const racingWorkspace = await custody.allocateForExecution(racingTask);
    git(racingWorkspace.workspace, ["merge", "--ff-only", candidate.commitSha]);
    await commit(racingWorkspace.workspace, "later.txt", "separate integration\n");
    const racing = await custody.seal({ ...racingTask, workspace: racingWorkspace.workspace });
    const publish = { ...publication, candidateId: integrated.candidateId };
    await assert.rejects(custody.publish(publish), /PROJECT_GIT_WORKSPACE_DIRTY/u);
    assert.equal((await custody.readProject("project")).currentCommit, initial);
    assert.deepEqual(await snapshot(source, Object.keys(original)), original, "dirty files and the index survive a refused merge");
    // Explicit human resolution of this fixture's uncommitted work, before retry.
    git(source, ["restore", "--source=HEAD", "--staged", "--worktree", "baseline.txt"]);
    await mkdir(join(source, ".worktrees", "unrelated"), { recursive: true });
    await writeFile(join(source, ".worktrees", "unrelated", "unfinished.txt"), "retained worktree\n");
    await writeFile(join(source, "result.txt"), "untracked collision\n");
    await assert.rejects(custody.publish(publish), /PROJECT_GIT_WORKSPACE_DIRTY/u);
    assert.equal(await readFile(join(source, "result.txt"), "utf8"), "untracked collision\n");
    await rm(join(source, "result.txt"));
    assert.equal((await custody.publish(publish)).status, "applied");
    assert.equal((await restart().publish(publish)).status, "alreadyApplied");
    assert.equal(await readFile(join(source, "human-untracked.txt"), "utf8"), "keep me\n");
    assert.equal(await readFile(join(source, ".worktrees", "unrelated", "unfinished.txt"), "utf8"), "retained worktree\n");
    const conflict = await custody.publish({ ...publish, candidateId: racing.candidateId });
    assert.equal(conflict.status, "conflict");
    assert.equal(conflict.actualTargetCommit, integrated.commitSha);
    assert.equal((await custody.readProject("project")).currentCommit, candidate.commitSha);
    assert.equal(git(source, ["rev-parse", "HEAD"]), integrated.commitSha);
    assert.equal(await readFile(join(source, "baseline.txt"), "utf8"), "baseline\n");
    assert.equal(await readFile(join(source, "result.txt"), "utf8"), "committed work\n");
    assert.equal((await readFile(configPath)).toString("base64"), original[".git/config"]);
    await commit(first.workspace, "result.txt", "later unsubmitted work\n");
    assert.equal(Buffer.from(await restart().readFile("project", candidate.commitSha, "result.txt")).toString(), "committed work\n");
  }));

  await assertContractCase("FR-GIT-001/002: selected linked worktrees preserve history and legitimate inherited output directories", () => fixture(async ({ root, custody }) => {
    const origin = join(root, "human-repository");
    const selected = join(root, "selected-worktree");
    await mkdir(origin);
    git(origin, ["init", "--quiet", "--initial-branch=human"]);
    await commit(origin, "baseline.txt", "baseline\n");
    await mkdir(join(origin, "output"));
    await commit(origin, "output/product.txt", "legitimate product output\n");
    git(origin, ["worktree", "add", "--quiet", "-b", "selected", selected]);
    const sourceHead = git(selected, ["rev-parse", "HEAD"]);
    const originalLink = await readFile(join(selected, ".git"));
    const originalIndex = await readFile(join(origin, ".git", "worktrees", "selected-worktree", "index"));
    const binding = await custody.prepareProject({ projectId: "linked", repositoryId: "repository", repositoryGeneration: 1, sourceKind: "git", sourceRoot: selected, workspaceRoot: selected });
    assert.equal(binding.initialCommit, sourceHead);
    const input = task(binding, "linked-task", "agent");
    const attempt = await custody.allocateForExecution(input);
    assert.equal(attempt.gitCommonDirectory, await realpath(join(origin, ".git")));
    assert.ok(!attempt.gitCommonDirectory.startsWith(binding.workspaceRoot), "metadata follows the bound repository even when the selected folder is itself a worktree");
    await commit(attempt.workspace, "output/product.txt", "updated legitimate product output\n");
    assert.deepEqual((await custody.seal({ ...input, workspace: attempt.workspace })).changedPaths, ["output/product.txt"]);
    assert.deepEqual(await readFile(join(selected, ".git")), originalLink);
    assert.deepEqual(await readFile(join(origin, ".git", "worktrees", "selected-worktree", "index")), originalIndex);
    assert.equal(git(selected, ["rev-parse", "HEAD"]), sourceHead);
    assert.equal(await readFile(join(selected, "output", "product.txt"), "utf8"), "legitimate product output\n");
  }));

  await assertContractCase("P10DOIMPORT-02/FR-GIT-001/002/UI-159: tracked repository skill source survives import, Task sealing and immutable Code reads", () => fixture(async ({ root, custody, restart }) => {
    const source = join(root, "source");
    const skill = ".claude/skills/run-orchestra/SKILL.md";
    const skillBody = "---\nname: run-orchestra\ndescription: Repository development guidance.\n---\n\nUse the exact assigned Task and its self-check contract.\n";
    await mkdir(join(source, dirname(skill)), { recursive: true });
    git(source, ["init", "--quiet", "--initial-branch=human"]);
    await commit(source, "AGENTS.md", "Repository instructions remain source.\n");
    await commit(source, "CLAUDE.md", "@AGENTS.md\n");
    await commit(source, skill, skillBody);
    const initial = git(source, ["rev-parse", "HEAD"]);
    await writeFile(join(source, skill), "uncommitted human skill edit\n");
    await writeFile(join(source, ".claude", "settings.local.json"), "private untracked runtime settings\n");
    const original = await snapshot(source, [".git/HEAD", ".git/index", ".git/config", "AGENTS.md", "CLAUDE.md", skill, ".claude/settings.local.json"]);
    const progress = [];
    const binding = await custody.prepareProject({ projectId: "skill-source", repositoryId: "repository", repositoryGeneration: 1, sourceKind: "auto", sourceRoot: source },
      (observation) => progress.push(observation));
    assert.equal(progress[0].stage, "inspecting");
    assert.equal(progress[1].stage, "preparing");
    assert.equal(progress.some(({ stage }) => stage === "materializing" || stage === "copying"), false);
    assert.equal(progress.some(({ stage }) => stage === "checking"), false,
      "binding an existing Git repository never scans each source file");
    assert.equal((await custody.inspectWorkspace(source, true, false)).git, "unchecked");
    assert.equal(progress.at(-1).stage, "preparing");
    assert.ok(progress.every((observation) => Object.keys(observation).every((key) => ["stage", "completedFiles", "totalFiles"].includes(key))));
    assert.equal(binding.mode, "selected");
    assert.equal(binding.initialCommit, initial);
    assert.equal(binding.workspaceRoot, await realpath(source));
    assert.equal(await readFile(join(binding.workspaceRoot, skill), "utf8"), "uncommitted human skill edit\n");
    assert.equal(await readFile(join(binding.workspaceRoot, ".claude", "settings.local.json"), "utf8"), "private untracked runtime settings\n");
    assert.deepEqual((await custody.readTree(binding.projectId)).entries.map(({ path }) => path), [".claude", "AGENTS.md", "CLAUDE.md"]);
    for (const [prefix, child] of [[".claude", ".claude/skills"], [".claude/skills", ".claude/skills/run-orchestra"], [".claude/skills/run-orchestra", skill]]) {
      assert.deepEqual((await restart().readTree(binding.projectId, initial, prefix)).entries.map(({ path }) => path), [child]);
    }
    assert.equal(Buffer.from(await custody.readFile(binding.projectId, initial, skill)).toString(), skillBody);
    for (const directory of [".claude", ".claude/skills", ".claude/skills/run-orchestra"]) {
      await assert.rejects(custody.readFile(binding.projectId, initial, directory), /PROJECT_GIT_PRIVATE_PATH_FORBIDDEN/u);
    }
    const input = task(binding, "skill-task", "agent");
    const attempt = await custody.allocateForExecution(input);
    assert.equal(await readFile(join(attempt.workspace, "AGENTS.md"), "utf8"), "Repository instructions remain source.\n");
    assert.equal(await readFile(join(attempt.workspace, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
    assert.equal(await readFile(join(attempt.workspace, skill), "utf8"), skillBody);
    assert.equal(git(attempt.workspace, ["remote"]), "");
    await commit(attempt.workspace, skill, skillBody + "Return the prescribed check evidence.\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    assert.deepEqual(candidate.changedPaths, [skill]);
    assert.deepEqual(await restart().readCandidate(binding.projectId, candidate.candidateId), candidate);
    assert.equal(Buffer.from(await restart().readFile(binding.projectId, candidate.commitSha, skill)).toString(), skillBody + "Return the prescribed check evidence.\n");
    assert.deepEqual(await snapshot(source, Object.keys(original)), original);
    const filesOnly = await custody.prepareProject({ projectId: "files-only", repositoryId: "files-only", repositoryGeneration: 1, sourceKind: "files", sourceRoot: source });
    assert.deepEqual((await custody.readTree(filesOnly.projectId)).entries.map(({ path }) => path), ["AGENTS.md", "CLAUDE.md"]);
    await assert.rejects(lstat(join(filesOnly.workspaceRoot, ".claude")), { code: "ENOENT" });
  }));

  await assertContractCase("P10DOIMPORT-02/FR-GIT-002: skill-source admission never admits sibling credentials, configuration, hooks or private profiles", () => fixture(async ({ root, custody }) => {
    const paths = [
      ".claude/settings.json", ".claude/.credentials.json", ".claude/hooks/start.ps1",
      ".claude/skills/run-orchestra/config.json", ".claude/skills/run-orchestra/references/details.md",
      ".claude/skills/run-orchestra/skill.md",
      ".claude/projects/run-orchestra/SKILL.md", "nested/.claude/skills/run-orchestra/SKILL.md",
      ".codex/skills/run-orchestra/SKILL.md", ".agents/skills/run-orchestra/SKILL.md",
      ".orchestra/profiles/.claude/skills/run-orchestra/SKILL.md", ".CLAUDE/skills/run-orchestra/SKILL.md",
      ".claude/skills/-invalid/SKILL.md", ".claude/skills/invalid_/SKILL.md",
      ".claude/skills/" + "a".repeat(65) + "/SKILL.md",
    ];
    for (const [index, path] of paths.entries()) {
      const source = join(root, "refused-" + index);
      await mkdir(join(source, dirname(path)), { recursive: true });
      git(source, ["init", "--quiet", "--initial-branch=human"]);
      await commit(source, path, "Unadmitted private state, not a skill-source document.\n");
      const projectId = "refused-" + index;
      const bound = await custody.prepareProject({ projectId, repositoryId: projectId, repositoryGeneration: 1, sourceKind: "git", sourceRoot: source });
      assert.equal((await custody.readProject(projectId)).currentCommit, bound.initialCommit);
      await assert.rejects(custody.readFile(projectId, bound.initialCommit, path), /PROJECT_GIT_PRIVATE_PATH_FORBIDDEN/u, path);
      await assert.rejects(custody.allocateForExecution(task(bound, "blocked-materialization", "agent")), /PROJECT_GIT_PRIVATE_PATH_FORBIDDEN/u, path);
    }
    for (const path of [".claude/skills/../SKILL.md", ".claude/skills/run-orchestra/../../SKILL.md"]) {
      await assert.rejects(custody.readFile("absent", "a".repeat(40), path), /PROJECT_GIT_PRIVATE_PATH_FORBIDDEN/u, path);
    }
    for (const path of [".claude\\skills\\run-orchestra\\SKILL.md", "/.claude/skills/run-orchestra/SKILL.md", ".claude/skills/con/SKILL.md"]) {
      await assert.rejects(custody.readFile("absent", "a".repeat(40), path), /PROJECT_GIT_PATH_INVALID/u, path);
    }
    const privateProfile = join(root, "private", "runtime-profile");
    await mkdir(privateProfile, { recursive: true });
    await assert.rejects(custody.prepareProject({ projectId: "private-profile", repositoryId: "private-profile", repositoryGeneration: 1, sourceKind: "auto", sourceRoot: privateProfile }), /PROJECT_GIT_WORKSPACE_OVERLAP/u);
  }));

  await assertContractCase("P10DOIMPORT-02/P10GITSUBMIT-01/FR-GIT-002: committed skill documents retain secret and link checks without inspecting unrelated live files", () => fixture(async ({ root, custody }) => {
    const skill = ".claude/skills/run-orchestra/SKILL.md";
    const source = join(root, "linked-source");
    await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=human"]);
    const linkBlob = git(source, ["hash-object", "-w", "--stdin"], "../../outside\n");
    git(source, ["update-index", "--add", "--cacheinfo", "120000," + linkBlob + "," + skill]);
    git(source, ["commit", "--quiet", "-m", "linked skill"]);
    const linked = await custody.prepareProject({ projectId: "linked-skill", repositoryId: "linked-skill", repositoryGeneration: 1, sourceKind: "git", sourceRoot: source });
    await assert.rejects(custody.allocateForExecution(task(linked, "linked-task", "agent")), /PROJECT_GIT_LINK_OR_SUBMODULE_FORBIDDEN/u);
    const binding = await custody.prepareProject({ projectId: "skill-checks", repositoryId: "skill-checks", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "skill-checks", "agent");
    const attempt = await custody.allocateForExecution(input);
    await mkdir(join(attempt.workspace, dirname(skill)), { recursive: true });
    await commit(attempt.workspace, skill, "api_key=" + "x".repeat(24) + "\n");
    await assert.rejects(custody.seal({ ...input, workspace: attempt.workspace }),
      (error) => error.reasonCode === "PROJECT_GIT_CHANGES_NEED_REPAIR" &&
        JSON.stringify(error.repairs) === JSON.stringify([{ path: skill, rule: "credential", line: 1 }]));
    await commit(attempt.workspace, skill, "Ordinary repository skill source.\n");
    await writeFile(join(attempt.workspace, ".claude", "settings.local.json"), "untracked runtime state\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    assert.deepEqual(candidate.changedPaths, [skill]);
    const originalDirectory = join(attempt.workspace, ".claude", "skills", "run-orchestra");
    const outside = join(root, "outside-skill");
    await mkdir(outside);
    await writeFile(join(outside, "SKILL.md"), "Outside content must not enter the submission.\n");
    await mkdir(join(attempt.workspace, ".orchestra"));
    await rename(originalDirectory, join(attempt.workspace, ".orchestra", "saved-skill"));
    await symlink(outside, originalDirectory, "junction");
    git(attempt.workspace, ["update-index", "--skip-worktree", "--", skill]);
    assert.deepEqual(await custody.seal({ ...input, workspace: attempt.workspace }), candidate);
    assert.equal(Buffer.from(await custody.readFile(binding.projectId, candidate.commitSha, skill)).toString(), "Ordinary repository skill source.\n");
    assert.equal(await readFile(join(outside, "SKILL.md"), "utf8"), "Outside content must not enter the submission.\n");
    assert.equal(await readFile(join(attempt.workspace, ".claude", "settings.local.json"), "utf8"), "untracked runtime state\n");
  }));

  await assertContractCase("FR-GIT-002/NFR-SEC-001: an imported same-named executable cannot replace service Git", () => fixture(async ({ root, custody }) => {
    const source = join(root, "source");
    await mkdir(source);
    // The installed Windows target uses a benign system executable as data.
    // On other hosts a small benign system executable is also admitted data.
    const executable = process.platform === "win32" ? join(process.env.SYSTEMROOT, "System32", "where.exe") : "/usr/bin/false";
    const name = process.platform === "win32" ? "git.exe" : "git";
    await copyFile(executable, join(source, name));
    const sourceBytes = await readFile(join(source, name));
    const binding = await custody.prepareProject({ projectId: "shadow", repositoryId: "repo", repositoryGeneration: 1,
      sourceKind: "files", sourceRoot: source });
    assert.deepEqual(Buffer.from(await custody.readFile("shadow", binding.initialCommit, name)), sourceBytes);
    const input = task(binding, "shadow-task", "agent");
    const attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "result.txt", "safe service Git\n");
    const candidate = await custody.seal({ ...input, workspace: attempt.workspace });
    assert.deepEqual(candidate.changedPaths, ["result.txt"]);
    assert.deepEqual(await readFile(join(source, name)), sourceBytes);
  }));

  await assertContractCase("P10GITPATH-01/FR-GIT-001/002/FR-RUNTIME-004: executable placement retains identity and rejects excessive roots and replays before effects", () => fixture(async ({ root: suppliedRoot }) => {
    const root = await realpath(suppliedRoot);
    const data = pathAtLength(root, 105);
    let sequence = 0;
    const custody = new ExecutingGitCustody({ stateRoot: join(data, "project-git"), workspaceRoot: join(data, "project-workspaces"),
      now: () => NOW, createId: () => "depth-" + ++sequence });
    const binding = await custody.prepareProject({ projectId: "depth", repositoryId: "repository", repositoryGeneration: 1, sourceKind: "empty" });
    assertPhysicalKey(basename(binding.workspaceRoot), "depth");
    assert.equal(basename(dirname(binding.repositoryPath)).length, 64, "private identity is not shortened");
    const input = task(binding, "depth-task", "agent");
    const attempt = await custody.allocateForExecution(input);
    assertPhysicalKey(basename(dirname(attempt.workspace)).slice(1), `${binding.projectId}\0${input.workItemId}`);
    assert.equal(attempt.workspace.length, 198);
    assert.equal(join(attempt.workspace, ".orchestra", "orchestra-agent.cmd").length, 229);
    assert.match(attempt.branch, /^orchestra\/work-[0-9a-z]{19}-[0-9a-z]{19}$/u);
    assert.equal(basename(attempt.workspace), "repository");
    await commit(attempt.workspace, "result.txt", "deep admitted workspace\n");
    assert.deepEqual((await custody.seal({ ...input, workspace: attempt.workspace })).changedPaths, ["result.txt"]);
    const attemptFile = join(dirname(binding.repositoryPath), "attempts", hash(input.attemptId) + ".json");
    const storedAttempt = await readFile(attemptFile, "utf8");
    const unsafeWorkspace = attempt.workspace + "x".repeat(229 - attempt.workspace.length);
    await writeFile(attemptFile, JSON.stringify({ ...JSON.parse(storedAttempt), workspace: unsafeWorkspace }));
    // Replayed attempt metadata must fail with the placement receipt before
    // canonicalization tries to enter this deliberately nonexistent path.
    await assert.rejects(custody.allocateForExecution(input), /PROJECT_GIT_WORKSPACE_PATH_LIMIT/u);
    await assert.rejects(custody.seal({ ...input, workspace: unsafeWorkspace }), /PROJECT_GIT_WORKSPACE_PATH_LIMIT/u);
    await assert.rejects(lstat(unsafeWorkspace), { code: "ENOENT" });
    await writeFile(attemptFile, storedAttempt);

    const selected = pathAtLength(root, 174);
    await mkdir(selected);
    await writeFile(join(selected, "preserved.txt"), "selected data\n");
    const selectedOptions = { stateRoot: join(root, "selected-private"), workspaceRoot: join(root, "selected-managed"), now: () => NOW, createId: () => "selected-" + ++sequence };
    const selectedCustody = new ExecutingGitCustody(selectedOptions);
    const selectedRequest = { projectId: "selected", repositoryId: "selected", repositoryGeneration: 1, sourceKind: "empty", workspaceRoot: selected };
    const selectedBinding = await selectedCustody.prepareProject(selectedRequest);
    const boundary = await selectedCustody.allocateForExecution(task(selectedBinding, "boundary", "agent"));
    assert.equal(boundary.workspace.length, 228);
    assert.equal(join(boundary.workspace, ".orchestra", "orchestra-agent.cmd").length, 259);
    await commit(boundary.workspace, "boundary.txt", "exact boundary\n");
    assert.equal((await new ExecutingGitCustody(selectedOptions).allocateForExecution(task(selectedBinding, "boundary", "agent"))).workspace, boundary.workspace);
    const tooLongSelected = pathAtLength(root, 175);
    await mkdir(tooLongSelected);
    await writeFile(join(tooLongSelected, "preserved.txt"), "selected data\n");
    await assert.rejects(selectedCustody.prepareProject({ ...selectedRequest, projectId: "selected-refused", workspaceRoot: tooLongSelected }), /PROJECT_GIT_WORKSPACE_PATH_LIMIT/u);
    assert.deepEqual(await readdir(tooLongSelected), ["preserved.txt"]);
    await assert.rejects(lstat(join(selectedOptions.stateRoot, hash("selected-refused"))), { code: "ENOENT" });
    // An older stored binding is not silently relocated to a generated default.
    // Its next new allocation must be checked before creating any attempt tree.
    const bindingFile = join(dirname(selectedBinding.repositoryPath), "binding.json");
    const storedBinding = JSON.parse(await readFile(bindingFile, "utf8"));
    await writeFile(bindingFile, JSON.stringify({ ...storedBinding, workspaceRoot: tooLongSelected }));
    await assert.rejects(new ExecutingGitCustody(selectedOptions).allocateForExecution(task(selectedBinding, "new-attempt", "agent")), /PROJECT_GIT_WORKSPACE_PATH_LIMIT/u);
    assert.deepEqual(await readdir(tooLongSelected), ["preserved.txt"]);
    assert.equal(await readFile(join(tooLongSelected, "preserved.txt"), "utf8"), "selected data\n");

    const managedRefusedData = pathAtLength(root, 136);
    const managedRefused = new ExecutingGitCustody({ stateRoot: join(managedRefusedData, "project-git"), workspaceRoot: join(managedRefusedData, "project-workspaces"), now: () => NOW, createId: () => "managed-refused-" + ++sequence });
    await assert.rejects(managedRefused.prepareProject({ projectId: "managed-refused", repositoryId: "repository", repositoryGeneration: 1, sourceKind: "empty" }), /PROJECT_GIT_WORKSPACE_PATH_LIMIT/u);
    await assert.rejects(lstat(managedRefusedData), { code: "ENOENT" }, "229-character predicted Task placement is refused before effects even when private Git fits");

    const excessiveData = join(root, "excessive-" + "x".repeat(130));
    const refused = new ExecutingGitCustody({ stateRoot: join(excessiveData, "private"), workspaceRoot: join(excessiveData, "workspaces"),
      now: () => NOW, createId: () => "refused-" + ++sequence });
    await assert.rejects(refused.prepareProject({ projectId: "refused", repositoryId: "refused", repositoryGeneration: 1, sourceKind: "empty" }),
      /PROJECT_GIT_WORKSPACE_PATH_LIMIT/u);
    await assert.rejects(lstat(excessiveData), { code: "ENOENT" }, "admission must precede creating workspace or private state");
  }));

  await assertContractCase("P10GITSUBMIT-01/FR-GIT-002/FR-RUNTIME-004: submission preserves unrelated files and seals only the selected commit under either history policy", async () => {
    for (const historyPolicy of [undefined, "rewrite"]) await fixture(async ({ root, custody, restart }) => {
    const binding = await custody.prepareProject({ projectId: "project", repositoryId: "repository", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "work", "agent");
    if (historyPolicy !== undefined) input.git.historyPolicy = historyPolicy;
    const attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "result.txt", "result\n");
    const head = git(attempt.workspace, ["rev-parse", "HEAD"]);

    const seal = () => custody.seal({ ...input, workspace: attempt.workspace });
    await writeFile(join(attempt.workspace, "result.txt"), "dirty\n");
    const candidate = await seal();
    assert.equal(candidate.commitSha, head);
    git(attempt.workspace, ["add", "result.txt"]);
    await writeFile(join(attempt.workspace, "result.txt"), "later unstaged edit\n");
    await mkdir(join(attempt.workspace, "inputs"));
    await writeFile(join(attempt.workspace, "inputs", "brief.txt"), "supplied input\n");
    await writeFile(join(attempt.workspace, "scratch.tmp"), "temporary work\n");
    const largeInput = await open(join(attempt.workspace, "inputs", "large.bin"), "wx");
    try { await largeInput.truncate(65 * 1024 * 1024); } finally { await largeInput.close(); }
    const outside = join(root, "outside"); await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "outside data\n");
    await symlink(outside, join(attempt.workspace, "scratch-link"), "junction");
    const index = await readFile(gitPath(attempt.workspace, "index"));
    const state = git(attempt.workspace, ["status", "--porcelain=v2", "--untracked-files=all"]);
    assert.deepEqual(await seal(), candidate);
    assert.deepEqual(await restart().seal({ ...input, workspace: attempt.workspace }), candidate);
    assert.deepEqual(candidate.changedPaths, ["result.txt"]);
    assert.equal(Buffer.from(await custody.readFile(binding.projectId, head, "result.txt")).toString(), "result\n");
    assert.equal(await readFile(join(attempt.workspace, "result.txt"), "utf8"), "later unstaged edit\n");
    assert.equal(await readFile(join(attempt.workspace, "inputs", "brief.txt"), "utf8"), "supplied input\n");
    assert.equal((await lstat(join(attempt.workspace, "inputs", "large.bin"))).size, 65 * 1024 * 1024);
    assert.equal(await readFile(join(attempt.workspace, "scratch.tmp"), "utf8"), "temporary work\n");
    assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "outside data\n");
    assert.deepEqual(await readFile(gitPath(attempt.workspace, "index")), index);
    assert.equal(git(attempt.workspace, ["status", "--porcelain=v2", "--untracked-files=all"]), state);
    // Even a missing tracked working file does not change the committed bytes.
    await rm(join(attempt.workspace, "result.txt"));
    assert.deepEqual(await seal(), candidate);
    assert.equal((await custody.readProject(binding.projectId)).currentCommit, binding.currentCommit);
    const integrate = task(binding, "integrate", "integrator", candidate);
    const integration = await custody.allocateForExecution(integrate);
    git(integration.workspace, ["merge", "--no-ff", "--no-edit", head]);
    await writeFile(join(integration.workspace, "integration.tmp"), "integration notes\n");
    const integrated = await custody.seal({ ...integrate, workspace: integration.workspace });
    assert.deepEqual(integrated.changedPaths, ["result.txt"]);
    assert.equal((await custody.publish({ projectId: binding.projectId, candidateId: integrated.candidateId,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit }, async () => {})).status, "applied");
    assert.equal(await readFile(join(binding.workspaceRoot, "result.txt"), "utf8"), "result\n");
    await assert.rejects(lstat(join(binding.workspaceRoot, "integration.tmp")), { code: "ENOENT" });
    await assert.rejects(lstat(join(binding.workspaceRoot, "inputs")), { code: "ENOENT" });
    assert.equal(await readFile(join(integration.workspace, "integration.tmp"), "utf8"), "integration notes\n");
    git(attempt.workspace, ["reset", "--hard", "HEAD"]);
    const config = gitPath(attempt.workspace, "config");
    const previous = await readFile(config);
    await writeFile(config, Buffer.concat([previous, Buffer.from("\n[core]\n\tfsmonitor = hostile\n")]));
    assert.deepEqual(await seal(), candidate, "source configuration changes do not block committed evidence or execute hooks");
    await writeFile(config, previous);
    // ADR-336: the same rules still refuse these commits, and every refused change is named for its owner.
    const repairs = async (expected) => {
      const error = await seal().then(() => assert.fail("the commit must not be accepted"), (failure) => failure);
      assert.equal(error.reasonCode, "PROJECT_GIT_CHANGES_NEED_REPAIR");
      assert.deepEqual(error.repairs, expected);
    };
    await commit(attempt.workspace, "token.txt", "notes\napi_key=" + "x".repeat(24) + "\n");
    await repairs([{ path: "token.txt", rule: "credential", line: 2 }]);
    git(attempt.workspace, ["reset", "--hard", "HEAD~1"]);
    await commit(attempt.workspace, ".env", "private\n");
    await repairs([{ path: ".env", rule: "private" }]);
    git(attempt.workspace, ["reset", "--hard", "HEAD~1"]);
    const linkBlob = git(attempt.workspace, ["hash-object", "-w", "--stdin"], "../../outside\n");
    git(attempt.workspace, ["update-index", "--add", "--cacheinfo", "120000," + linkBlob + ",link.txt"]);
    git(attempt.workspace, ["commit", "--quiet", "-m", "link"]);
    await repairs([{ path: "link.txt", rule: "link" }]);
    git(attempt.workspace, ["reset", "--hard", "HEAD~1"]);
    const orphan = git(attempt.workspace, ["commit-tree", git(attempt.workspace, ["rev-parse", "HEAD^{tree}"])], "orphan\n");
    git(attempt.workspace, ["update-ref", "refs/heads/" + attempt.branch, orphan]);
    if (historyPolicy === undefined) await assert.rejects(seal(), /PROJECT_GIT_BASE_NOT_ANCESTOR/u);
    else assert.equal((await seal()).commitSha, orphan);
    });
  });

  await assertContractCase("P10REPAIR-01/ADR-336/FR-GIT-002: every change the rules refuse returns to its owner named, and the commit still does not land", () => fixture(async ({ custody }) => {
    const binding = await custody.prepareProject({ projectId: "project", repositoryId: "repository", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "repairs", "agent");
    const attempt = await custody.allocateForExecution(input);
    const seal = (repositoryChanges) => custody.seal({ ...input, workspace: attempt.workspace, ...(repositoryChanges === undefined ? {} : { repositoryChanges }) });
    const refused = async (promise) => promise.then(() => assert.fail("the commit must not be accepted"), (error) => error);
    await mkdir(join(attempt.workspace, "docs"), { recursive: true });
    await writeFile(join(attempt.workspace, "docs", "setup.md"), "Run it.\naccess_token: your-access-token-goes-here\n");
    await writeFile(join(attempt.workspace, "server.key"), "fixture\n");
    await writeFile(join(attempt.workspace, "kept.txt"), "fine\n");
    git(attempt.workspace, ["add", "--", "docs/setup.md", "server.key", "kept.txt"]);
    git(attempt.workspace, ["commit", "--quiet", "-m", "mixed"]);
    // Path rules are named first; content is read only once every path is acceptable.
    let error = await refused(seal());
    assert.equal(error.reasonCode, "PROJECT_GIT_CHANGES_NEED_REPAIR");
    assert.deepEqual(error.repairs, [{ path: "server.key", rule: "private" }]);
    git(attempt.workspace, ["rm", "--cached", "--quiet", "--", "server.key"]);
    git(attempt.workspace, ["commit", "--quiet", "--amend", "--no-edit"]);
    error = await refused(seal());
    assert.deepEqual(error.repairs, [{ path: "docs/setup.md", rule: "credential", line: 2 }]);
    // A declared private path is named before Git is asked whether it was committed.
    error = await refused(seal({ mode: "commit", paths: ["kept.txt", ".env"] }));
    assert.deepEqual(error.repairs, [{ path: ".env", rule: "private" }]);
    await writeFile(join(attempt.workspace, "docs", "setup.md"), "Run it.\naccess_token: <YOUR_ACCESS_TOKEN>\n");
    git(attempt.workspace, ["add", "--", "docs/setup.md"]);
    git(attempt.workspace, ["commit", "--quiet", "-m", "placeholder"]);
    // Write both tree entries explicitly; a case-insensitive host cannot create
    // a second working file spelling, but it must reject the same Git tree.
    const twin = git(attempt.workspace, ["hash-object", "-w", "--stdin"], "case twin\n");
    git(attempt.workspace, ["update-index", "--add", "--cacheinfo", `100644,${twin},Kept.TXT`]);
    git(attempt.workspace, ["commit", "--quiet", "-m", "case twin"]);
    error = await refused(seal());
    assert.deepEqual(error.repairs, [{ path: "Kept.TXT", rule: "caseCollision" }, { path: "kept.txt", rule: "caseCollision" }]);
    git(attempt.workspace, ["reset", "--quiet", "--hard", "HEAD~1"]);
    // Removing the case-twin can unlink the same NTFS directory entry after the
    // reset writes its original spelling. Materialize that exact index entry.
    git(attempt.workspace, ["checkout-index", "--force", "--", "kept.txt"]);
    // Once repaired, the same Task submits normally from its same checkout.
    const candidate = await seal({ mode: "commit", paths: ["docs/setup.md", "kept.txt"] });
    assert.deepEqual(candidate.changedPaths, ["docs/setup.md", "kept.txt"]);
  }));

  await assertContractCase("P10REPAIR-02/ADR-336/FR-GIT-002: a submission checks what the Task changed, not what the project already held", () => fixture(async ({ custody }) => {
    const binding = await custody.prepareProject({ projectId: "changes-only", repositoryId: "repository", repositoryGeneration: 1, sourceKind: "empty" });
    const mebibyte = 1024 * 1024, sample = "api_key = " + "s".repeat(24);
    // The project already holds a credential-like sample line and a file larger than one checkout file may be.
    await commit(binding.workspaceRoot, "config.ini", `[service]\n${sample}\n`);
    await mkdir(join(binding.workspaceRoot, "assets"), { recursive: true });
    await commit(binding.workspaceRoot, "assets/intro.mov", Buffer.alloc(31 * mebibyte, 7));
    const guide = `# Setup\n\nCopy the sample below into your own settings.\n\n${sample}\n\nThen start the game server.\nIt listens on the local port.\nStop it with Ctrl+C.\n`;
    await mkdir(join(binding.workspaceRoot, "docs"), { recursive: true });
    await commit(binding.workspaceRoot, "docs/guide.md", guide);
    const input = task(await custody.readProject(binding.projectId), "changes-only", "agent");
    const attempt = await custody.allocateForExecution(input);
    const seal = () => custody.seal({ ...input, workspace: attempt.workspace });
    // Editing around the sample line and adding a 17 MiB asset submit normally.
    await commit(attempt.workspace, "config.ini", `[service]\n${sample}\nvolume = 3\n`);
    await commit(attempt.workspace, "assets/theme.ogg", Buffer.alloc(17 * mebibyte, 3));
    assert.deepEqual((await seal()).changedPaths, ["assets/theme.ogg", "config.ini"]);
    // A credential-like line the Task adds is still named, by its line.
    await commit(attempt.workspace, "config.ini", `[service]\n${sample}\nvolume = 3\naccess_token = ${"t".repeat(24)}\n`);
    const error = await seal().then(() => assert.fail("the commit must not be accepted"), (failure) => failure);
    assert.equal(error.reasonCode, "PROJECT_GIT_CHANGES_NEED_REPAIR");
    assert.deepEqual(error.repairs, [{ path: "config.ini", rule: "credential", line: 4 }]);
    git(attempt.workspace, ["reset", "--quiet", "--hard", "HEAD~1"]);
    // P10REVIEW-01: renaming the file, then renaming it again with an edit, keeps the sample line as the project held it.
    git(attempt.workspace, ["mv", "config.ini", "service.ini"]);
    git(attempt.workspace, ["commit", "--quiet", "-m", "contract fixture"]);
    assert.deepEqual((await seal()).changedPaths, ["assets/theme.ogg", "config.ini", "service.ini"]);
    git(attempt.workspace, ["mv", "service.ini", "settings.ini"]);
    await commit(attempt.workspace, "settings.ini", `[service]\n${sample}\nvolume = 4\n`);
    assert.deepEqual((await seal()).changedPaths, ["assets/theme.ogg", "config.ini", "settings.ini"]);
    // A credential-like line added to a renamed file is still named, by its line.
    git(attempt.workspace, ["mv", "docs/guide.md", "docs/setup.md"]);
    await commit(attempt.workspace, "docs/setup.md", `${guide}access_token = ${"t".repeat(24)}\n`);
    const renamed = await seal().then(() => assert.fail("the commit must not be accepted"), (failure) => failure);
    assert.deepEqual(renamed.repairs, [{ path: "docs/setup.md", rule: "credential", line: 10 }]);
    git(attempt.workspace, ["reset", "--quiet", "--hard", "HEAD~3"]);
    // A file the Task adds beyond the single-file size still refuses.
    await commit(attempt.workspace, "assets/cutscene.mov", Buffer.alloc(31 * mebibyte, 9));
    await assert.rejects(seal(), /PROJECT_GIT_TREE_LIMIT/u);
    git(attempt.workspace, ["reset", "--quiet", "--hard", "HEAD~1"]);
    // P10LOCALGITSIZE-01 supersedes the old aggregate checkout refusal for native Git source.
    await commit(attempt.workspace, "assets/outro.ogg", Buffer.alloc(17 * mebibyte, 5));
    assert.deepEqual((await seal()).changedPaths, ["assets/outro.ogg", "assets/theme.ogg", "config.ini"]);
  }));

  await assertContractCase("P10REPAIR-01/ADR-336/UI-163: the folder view reads again when files change while it reads, a bounded number of times", async () => {
    const changed = () => new ProjectGitWorkspaceError("PROJECT_GIT_WORKSPACE_CHANGED");
    // P10RELIABILITY-01: each later read waits a little, so a save in progress can finish first.
    let pauses = [];
    const pause = async (ms) => { pauses.push(ms); };
    let reads = 0;
    assert.equal(await readWhileFolderSettles(async () => { if (++reads < 3) throw changed(); return "settled"; }, 3, pause), "settled");
    assert.equal(reads, 3);
    assert.deepEqual(pauses, [100, 400]);
    reads = 0; pauses = [];
    await assert.rejects(readWhileFolderSettles(async () => { reads++; throw changed(); }, 3, pause), /PROJECT_GIT_WORKSPACE_CHANGED/u);
    assert.equal(reads, 3, "a folder that keeps changing still reports it");
    assert.deepEqual(pauses, [100, 400], "no pause after the last read");
    reads = 0; pauses = [];
    await assert.rejects(readWhileFolderSettles(async () => { reads++; throw new ProjectGitWorkspaceError("PROJECT_GIT_TREE_LIMIT"); }, 3, pause),
      /PROJECT_GIT_TREE_LIMIT/u);
    assert.equal(reads, 1, "other refusals are never retried");
    assert.deepEqual(pauses, []);
  });

  await assertContractCase("P10GITSUBMIT-01/FR-GIT-002/UI-163: submission binds committed text and binary bytes while declared output mounts retain separate authority", () => fixture(async ({ root, custody }) => {
    const binding = await custody.prepareProject({ projectId: "project", repositoryId: "repository", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "work", "agent");
    const attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, "result.txt", "result\n");
    const output = join(root, "project-output");
    const other = join(root, "other-output");
    await mkdir(output); await mkdir(other);
    await writeFile(join(output, "artifact.txt"), "artifact, not a code candidate\n");
    await symlink(output, join(attempt.workspace, "output"), "junction");
    assert.deepEqual((await custody.seal({ ...input, workspace: attempt.workspace })).changedPaths, ["result.txt"]);
    await assert.rejects(custody.seal({ ...input, workspace: attempt.workspace, allowedOutputRoot: other }), /PROJECT_GIT_OUTPUT_MOUNT_INVALID/u);
    assert.deepEqual((await custody.seal({ ...input, workspace: attempt.workspace, allowedOutputRoot: output })).changedPaths, ["result.txt"]);
    await commit(attempt.workspace, ".gitattributes", "result.txt text eol=lf\nbinary.dat -text\n");
    await commit(attempt.workspace, "binary.dat", Buffer.from("binary\0value\n"));
    await writeFile(join(attempt.workspace, "result.txt"), "result\r\n");
    git(attempt.workspace, ["add", "result.txt"]);
    assert.equal(git(attempt.workspace, ["status", "--porcelain", "--untracked-files=no"]), "");

    const seal = () => custody.seal({ ...input, workspace: attempt.workspace, allowedOutputRoot: output });
    const candidate = await seal();
    assert.deepEqual(candidate.changedPaths, [".gitattributes", "binary.dat", "result.txt"]);
    git(attempt.workspace, ["update-index", "--skip-worktree", "result.txt", "binary.dat"]);
    await writeFile(join(attempt.workspace, "result.txt"), "changed\r\n");
    assert.equal(git(attempt.workspace, ["status", "--porcelain", "--untracked-files=no"]), "");
    assert.deepEqual(await seal(), candidate);
    await writeFile(join(attempt.workspace, "result.txt"), "result\r\n");
    await writeFile(join(attempt.workspace, "binary.dat"), Buffer.from("binary\0value\r\n"));
    assert.deepEqual(await seal(), candidate);
    assert.equal(Buffer.from(await custody.readFile(binding.projectId, candidate.commitSha, "result.txt")).toString(), "result\n");
    assert.deepEqual(Buffer.from(await custody.readFile(binding.projectId, candidate.commitSha, "binary.dat")), Buffer.from("binary\0value\n"));
    assert.equal(await readFile(join(output, "artifact.txt"), "utf8"), "artifact, not a code candidate\n");
  }));
  await verifyFolderFileEditing();
  await verifyLiveFolderNameSearch();
}

/** UI-159/160: filename search covers the visible tree even when previewing file contents is bounded. */
export async function verifyLiveFolderNameSearch() {
  await assertContractCase("UI-159/160: a full folder preview budget cannot hide file names, expose file contents or bypass exclusions", () => fixture(async ({ custody }) => {
    const { workspaceRoot: root, projectId } = await custody.prepareProject({
      projectId: "folder-search", repositoryId: "folder-search", repositoryGeneration: 1, sourceKind: "empty",
    });
    for (const dir of [".generated", "app", "node_modules"]) await mkdir(join(root, dir));
    await writeFile(join(root, ".gitignore"), "ignored-build.mjs\n");
    await writeFile(join(root, "ignored-build.mjs"), "ignored");
    await writeFile(join(root, ".env.build.mjs"), "private");
    await writeFile(join(root, "node_modules/build.mjs"), "omitted");
    await writeFile(join(root, ".generated/build.mjs"), "export const early = true;\n");
    await writeFile(join(root, ".generated/hidden-build.mjs"), "access_token = " + "t".repeat(24) + "\n");
    // Files are individually below the single-file cap. Fill the 64 MiB aggregate before app/ and build.mjs.
    const chunk = Buffer.alloc(16 * 1024 * 1024);
    for (let i = 0; i < 4; i++) await writeFile(join(root, ".generated", "part-" + i + ".dat"), i < 3 ? chunk : chunk.subarray(100));
    const source = "export function lateBuild() {}\n".repeat(10);
    for (const path of ["app/build.mjs", "build.mjs"]) await writeFile(join(root, path), source);
    const tree = await custody.readFolderTree(projectId);
    const names = await custody.searchFolder(projectId, "files", "build.mjs");
    assert.equal(names.workspaceRevision, tree.commitSha);
    assert.equal(names.truncated, false);
    assert.deepEqual(names.results.map(({ relativePath }) => relativePath),
      ["build.mjs", ".generated/build.mjs", "app/build.mjs", ".generated/hidden-build.mjs"]);
    assert.deepEqual((await custody.searchFolder(projectId, "files", "APP/build.mjs")).results,
      [{ kind: "file", relativePath: "app/build.mjs", name: "build.mjs" }]);
    await assert.rejects(custody.readFolderFile(projectId, names.workspaceRevision, ".generated/hidden-build.mjs"), /PROJECT_GIT_FILE_HIDDEN/u);
    await assert.rejects(custody.readFolderFile(projectId, names.workspaceRevision, "build.mjs"), /PROJECT_GIT_FILE_LIMIT/u);
    assert.equal(Buffer.from(await custody.readCurrentFolderFile(projectId, "app/build.mjs")).toString(), source);
    const symbols = await custody.searchFolder(projectId, "symbols", "lateBuild");
    assert.equal(symbols.truncated, true);
    assert.deepEqual(symbols.results, []);

    // A partial name can match hundreds of generated copies before reaching the root in lexical order.
    for (let i = 0; i < 201; i++) await writeFile(join(root, ".generated", i + "-build.mjs"), "");
    const many = await custody.searchFolder(projectId, "files", "build.mjs");
    assert.equal(many.truncated, true);
    assert.equal(many.results.length, 200);
    assert.deepEqual(many.results.slice(0, 3).map(({ relativePath }) => relativePath),
      ["build.mjs", ".generated/build.mjs", "app/build.mjs"]);
  }));
}

/** ADR-387: Code mode reads, saves, creates and deletes current files under the folder view's rules and a per-file fence. */
export async function verifyFolderFileEditing() {
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  const bytes = (value) => new TextEncoder().encode(value);
  await assertContractCase("ADR-387/UI-176: a save is fenced by the file's own bytes, keeps its mode and line endings, and a retry succeeds again", () => fixture(async ({ root, custody }) => {
    const source = join(root, "source"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "app.ts", "export const a = 1;\r\n");
    await commit(source, ".gitignore", "/build/\n*.log\n");
    const binding = await custody.prepareProject({ projectId: "edit", repositoryId: "edit", repositoryGeneration: 1, sourceRoot: source, sourceKind: "git" });
    const opened = await custody.readCurrentFolderFile(binding.projectId, "app.ts");
    assert.equal(Buffer.from(opened).toString(), "export const a = 1;\r\n", "the current file reads without a folder revision");
    if (process.platform !== "win32") await chmod(join(source, "app.ts"), 0o755);
    const saved = await custody.writeFolderFile(binding.projectId, { path: "app.ts", content: bytes("export const a = 2;\r\n"), expectedSha256: sha(opened) });
    assert.deepEqual(saved, { path: "app.ts", sha256: sha("export const a = 2;\r\n") });
    assert.equal(await readFile(join(source, "app.ts"), "utf8"), "export const a = 2;\r\n", "the editor's line endings are written as sent");
    if (process.platform !== "win32") assert.equal((await lstat(join(source, "app.ts"))).mode & 0o777, 0o755, "the saved file keeps its mode");
    assert.deepEqual(await custody.writeFolderFile(binding.projectId, { path: "app.ts", content: bytes("export const a = 2;\r\n"), expectedSha256: sha(opened) }),
      saved, "a retry whose text is already in place succeeds again");
    await writeFile(join(source, "app.ts"), "changed elsewhere\n");
    await assert.rejects(custody.writeFolderFile(binding.projectId, { path: "app.ts", content: bytes("mine\n"), expectedSha256: sha("export const a = 2;\r\n") }),
      /PROJECT_GIT_FILE_CHANGED/u, "a file changed since it was opened refuses the save");
    assert.equal(await readFile(join(source, "app.ts"), "utf8"), "changed elsewhere\n");
    await writeFile(join(source, "other.ts"), "an agent's merge changed another file\n");
    await custody.writeFolderFile(binding.projectId, { path: "app.ts", content: bytes("mine\n"), expectedSha256: sha("changed elsewhere\n") });
    assert.equal(await readFile(join(source, "app.ts"), "utf8"), "mine\n", "other files changing never block the save");
    assert.deepEqual((await readdir(source)).filter((name) => name.startsWith(".orchestra-save-")), [], "no temporary file is left behind");
  }));
  await assertContractCase("ADR-387/UI-176: a new file is created exclusively with its folders; a delete is fenced and repeatable", () => fixture(async ({ root, custody }) => {
    const source = join(root, "source"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "README.md", "readme\n");
    const binding = await custody.prepareProject({ projectId: "create", repositoryId: "create", repositoryGeneration: 1, sourceRoot: source, sourceKind: "git" });
    const created = await custody.writeFolderFile(binding.projectId, { path: "src/new/util.ts", content: bytes(""), expectedSha256: null });
    assert.deepEqual(created, { path: "src/new/util.ts", sha256: sha("") });
    assert.equal(await readFile(join(source, "src", "new", "util.ts"), "utf8"), "");
    assert.deepEqual(await custody.writeFolderFile(binding.projectId, { path: "src/new/util.ts", content: bytes(""), expectedSha256: null }), created,
      "a repeated create of the same text succeeds again");
    await assert.rejects(custody.writeFolderFile(binding.projectId, { path: "README.md", content: bytes("new\n"), expectedSha256: null }),
      /PROJECT_GIT_FILE_CHANGED/u, "creating over an existing file refuses");
    await assert.rejects(custody.deleteFolderFile(binding.projectId, { path: "README.md", expectedSha256: sha("other\n") }), /PROJECT_GIT_FILE_CHANGED/u);
    assert.deepEqual(await custody.deleteFolderFile(binding.projectId, { path: "README.md", expectedSha256: sha("readme\n") }), { path: "README.md" });
    assert.equal(existsSync(join(source, "README.md")), false);
    assert.deepEqual(await custody.deleteFolderFile(binding.projectId, { path: "README.md", expectedSha256: sha("readme\n") }), { path: "README.md" },
      "a file already gone succeeds again");
    await assert.rejects(custody.readCurrentFolderFile(binding.projectId, "README.md"), /PROJECT_GIT_FILE_UNAVAILABLE/u);
  }));
  await assertContractCase("ADR-387/NFR-SEC-001: Code mode writes only where the folder view shows files, and never a credential", () => fixture(async ({ root, custody }) => {
    const source = join(root, "source"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "tracked.log", "tracked despite the pattern\n");
    await commit(source, ".gitignore", "/build/\n*.log\n");
    const binding = await custody.prepareProject({ projectId: "refuse", repositoryId: "refuse", repositoryGeneration: 1, sourceRoot: source, sourceKind: "git" });
    const outside = join(root, "outside"); await mkdir(outside); await writeFile(join(outside, "target.txt"), "outside\n");
    await symlink(outside, join(source, "linked"), process.platform === "win32" ? "junction" : "dir");
    await symlink(join(outside, "target.txt"), join(source, "pointer.txt")).catch(() => undefined);
    for (const path of ["build/out.js", "debug.log", "node_modules/pkg/index.js", ".env", "secrets/token.txt", ".worktrees/x.ts",
      ".git/hooks/post-checkout", ".orchestra/state.json", "linked/target.txt", "linked/new.txt"]) {
      await assert.rejects(custody.writeFolderFile(binding.projectId, { path, content: bytes("x\n"), expectedSha256: null }),
        /PROJECT_GIT_(?:FILE_REFUSED|PRIVATE_PATH_FORBIDDEN|PATH_INVALID)/u, path);
    }
    if (existsSync(join(source, "pointer.txt"))) {
      await assert.rejects(custody.writeFolderFile(binding.projectId, { path: "pointer.txt", content: bytes("x\n"), expectedSha256: sha("outside\n") }), /PROJECT_GIT_FILE_REFUSED/u);
      await assert.rejects(custody.deleteFolderFile(binding.projectId, { path: "pointer.txt", expectedSha256: sha("outside\n") }), /PROJECT_GIT_FILE_REFUSED/u);
    }
    assert.equal(await readFile(join(outside, "target.txt"), "utf8"), "outside\n", "nothing is written through a link");
    assert.equal(existsSync(join(outside, "new.txt")), false);
    await custody.writeFolderFile(binding.projectId, { path: "tracked.log", content: bytes("still visible\n"), expectedSha256: sha("tracked despite the pattern\n") });
    assert.equal(await readFile(join(source, "tracked.log"), "utf8"), "still visible\n", "a tracked file is never ignored");
    await assert.rejects(custody.writeFolderFile(binding.projectId, { path: "config.ts", content: bytes(["const api_key = '", "x".repeat(24), "';\n"].join("")), expectedSha256: null }),
      /PROJECT_GIT_FILE_CREDENTIAL/u);
    await assert.rejects(custody.writeFolderFile(binding.projectId, { path: "big.txt", content: new Uint8Array(1_048_577), expectedSha256: null }), /PROJECT_GIT_FILE_LIMIT/u);
    assert.equal(existsSync(join(source, "config.ts")) || existsSync(join(source, "big.txt")), false);
    await writeFile(join(source, "keys.ts"), ["const access_token = '", "y".repeat(24), "';\n"].join(""));
    await assert.rejects(custody.readCurrentFolderFile(binding.projectId, "keys.ts"), /PROJECT_GIT_FILE_HIDDEN/u, "a credential reads as withheld, as in the tree");
    await assert.rejects(custody.readCurrentFolderFile(binding.projectId, "build/out.js"), /PROJECT_GIT_FILE_UNAVAILABLE/u);
  }));
}

/** ADR-353: a project's code travels through Git; the archive records its identity and the arriving project binds the human's clone. */
export async function verifyProjectArchive() {
  /** Expect a typed refusal whose reason matches, reporting the actual reason otherwise. */
  const refusedWith = async (promise, pattern) => {
    let failure;
    try { await promise; } catch (error) { failure = error; }
    assert.ok(failure !== undefined, `expected a refusal matching ${pattern}`);
    assert.match(String(failure.reasonCode ?? failure.message), pattern);
  };
  /** Another installation's custody, for the machine the project arrives on. */
  const machine = (root, name) => new ExecutingGitCustody({ stateRoot: join(root, name, "private"), workspaceRoot: join(root, name, "workspaces"),
    now: () => NOW, parentEnvironment: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "global.gitconfig") },
    createId: (() => { let n = 0; return () => `${name}-${++n}`; })() });
  /** The human's own clone, as `git clone` makes it on the other machine. */
  const clone = (root, from, name, ...options) => { git(root, ["clone", "--quiet", ...options, from, join(root, name)], undefined, "local"); return join(root, name); };

  await assertContractCase("ADR-353/FR-GIT-001: a managed project's code arrives through a Git clone, bound with the archived identity", () => fixture(async ({ custody, root }) => {
    const binding = await custody.prepareProject({ projectId: "moving", repositoryId: "repository:moving", repositoryGeneration: 1, sourceKind: "empty" });
    const merged = await mergedResult(custody, binding, "first", "game.js", "console.log('queens');\n");
    const head = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
    const facts = await custody.describeProjectRepository("moving");
    assert.deepEqual(facts, { repositoryId: "repository:moving", repositoryGeneration: 1, integrationRef: "refs/heads/main",
      initialCommit: binding.initialCommit, currentCommit: head, objectFormat: "sha1" });
    const checkout = clone(root, binding.workspaceRoot, "cloned");
    const before = git(checkout, ["status", "--porcelain", "--ignored"]);
    const arrived = machine(root, "b");
    const digest = "d".repeat(64);
    const adopted = await arrived.adoptProjectRepository({ projectId: "moving", sourceRoot: checkout, facts, restoreDigest: digest });
    assert.deepEqual([adopted.mode, adopted.sourceKind, adopted.repositoryId, adopted.integrationRef, adopted.initialCommit, adopted.currentCommit],
      ["selected", "git", "repository:moving", "refs/heads/main", binding.initialCommit, head]);
    assert.equal(adopted.workspaceRoot, await realpath(checkout), "the project works in the human's clone");
    assert.equal((await arrived.readProject("moving")).currentCommit, head);
    assert.equal((await arrived.readUpstream("moving")).status, "connected");
    assert.equal((await arrived.readHistory("moving", head)).entries[0].commitSha, head);
    assert.ok((await arrived.readTree("moving", head)).entries.some(({ path }) => path === "game.js"));
    assert.ok(await arrived.isRepositoryRevision("moving", binding.initialCommit));
    assert.equal(git(checkout, ["status", "--porcelain", "--ignored"]), before, "the clone itself is never changed");
    assert.equal(existsSync(join(checkout, ".orchestra")), false);
    await refusedWith(arrived.adoptProjectRepository({ projectId: "moving", sourceRoot: checkout, facts, restoreDigest: digest }), /^PROJECT_GIT_ARCHIVE_TARGET_PRESENT$/u);
    await refusedWith(arrived.discardRestoredProject("moving", "e".repeat(64)), /^PROJECT_GIT_ARCHIVE_DISCARD_REFUSED$/u);
    await refusedWith(custody.discardRestoredProject("moving", digest), /^PROJECT_GIT_ARCHIVE_DISCARD_REFUSED$/u);
    await arrived.discardRestoredProject("moving", digest);
    assert.equal(await arrived.readProject("moving"), undefined);
    assert.equal(git(checkout, ["rev-parse", "HEAD"]), head, "a discard removes Orchestra's custody, never the human's folder");
    assert.equal(git(checkout, ["status", "--porcelain", "--ignored"]), before);
    assert.equal((await arrived.adoptProjectRepository({ projectId: "moving", sourceRoot: checkout, facts, restoreDigest: digest })).currentCommit, head,
      "after a discard the same clone is bound again");
    void merged;
  }));

  await assertContractCase("ADR-353/FR-GIT-001: a project in the human's own folder moves the same way, on its own branch, and a clone that moved on is accepted", () => fixture(async ({ custody, root }) => {
    const own = join(root, "own-folder"); await mkdir(own);
    git(own, ["init", "--quiet", "--initial-branch=trunk"]);
    await commit(own, "readme.md", "mine\n");
    const binding = await custody.prepareProject({ projectId: "own", repositoryId: "repository:own", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: own, workspaceRoot: own });
    await commit(own, "notes.md", "later\n");
    const facts = await custody.describeProjectRepository("own");
    assert.deepEqual([facts.integrationRef, facts.initialCommit, facts.currentCommit], ["refs/heads/trunk", binding.initialCommit, git(own, ["rev-parse", "HEAD"])]);
    const checkout = clone(root, own, "own-clone");
    await commit(checkout, "next.md", "made on the new machine\n");
    const adopted = await machine(root, "c").adoptProjectRepository({ projectId: "own", sourceRoot: checkout, facts, restoreDigest: "a".repeat(64) });
    assert.equal(adopted.integrationRef, "refs/heads/trunk");
    assert.equal(adopted.currentCommit, git(checkout, ["rev-parse", "HEAD"]), "commits made after the export are the clone's own history");
  }));

  await assertContractCase("ADR-353/NFR-SEC-001: a folder that is not Git, lacks the branch or its commits, is shallow, or comes with bad facts is refused and leaves nothing", () => fixture(async ({ custody, root }) => {
    const binding = await custody.prepareProject({ projectId: "source", repositoryId: "repository:source", repositoryGeneration: 1, sourceKind: "empty" });
    const early = clone(root, binding.workspaceRoot, "early");
    await mergedResult(custody, binding, "work", "a.txt", "a\n");
    const facts = await custody.describeProjectRepository("source");
    const arrived = machine(root, "d");
    const refused = async (sourceRoot, pattern, input = facts) => {
      await refusedWith(arrived.adoptProjectRepository({ projectId: "source", sourceRoot, facts: input, restoreDigest: "1".repeat(64) }), pattern);
      assert.equal(await arrived.readProject("source"), undefined, "a refusal binds nothing");
      assert.deepEqual(await readdir(join(root, "d", "private")).catch(() => []), [], "and leaves no custody behind");
    };
    const plain = join(root, "plain"); await mkdir(plain); await writeFile(join(plain, "a.txt"), "a\n");
    await refused(plain, /^PROJECT_GIT_ARCHIVE_NOT_GIT$/u);
    const renamed = clone(root, binding.workspaceRoot, "renamed");
    git(renamed, ["branch", "-m", "main", "other"]);
    await refused(renamed, /^PROJECT_GIT_ARCHIVE_BRANCH_MISSING$/u);
    await refused(early, /^PROJECT_GIT_ARCHIVE_COMMIT_MISSING$/u);
    const unrelated = join(root, "unrelated"); await mkdir(unrelated);
    git(unrelated, ["init", "--quiet", "--initial-branch=main"]);
    await commit(unrelated, "x.txt", "x\n");
    await refused(unrelated, /^PROJECT_GIT_ARCHIVE_COMMIT_MISSING$/u);
    const shallow = clone(root, pathToFileURL(binding.workspaceRoot).href, "shallow", "--depth", "1");
    await refused(shallow, /^PROJECT_GIT_SOURCE_HISTORY_UNSUPPORTED$/u);
    await refused(clone(root, binding.workspaceRoot, "good"), /^PROJECT_REPOSITORY_FACTS_INVALID$/u, { ...facts, repositoryGeneration: 2 });
    assert.equal((await arrived.adoptProjectRepository({ projectId: "source", sourceRoot: join(root, "good"), facts, restoreDigest: "1".repeat(64) })).currentCommit,
      facts.currentCommit, "a valid clone still arrives after the refusals");
  }));
}

// Verifies retained Git history and repository generation invariants.
export async function verifyHistory() {
  await assertContractCase("UI-159/160/FR-GIT-001: repository ancestry pages, file history and immutable diffs exclude unrelated commits", () => fixture(async ({ custody, root }) => {
    const source = join(root, "history-source"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "file.txt", "one\n");
    const first = git(source, ["rev-parse", "HEAD"]);
    await commit(source, "other.txt", "other\n");
    const other = git(source, ["rev-parse", "HEAD"]);
    await commit(source, "file.txt", "two\n");
    const latestFile = git(source, ["rev-parse", "HEAD"]);
    // Empty commits exercise pagination without generating irrelevant file fixtures.
    for (let index = 0; index < 50; index++) git(source, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", `History ${index}`]);
    const binding = await custody.prepareProject({ projectId: "history", repositoryId: "history", repositoryGeneration: 1,
      sourceRoot: source, sourceKind: "git" });
    const page = await custody.readHistory("history", binding.currentCommit);
    assert.equal(page.entries.length, 50); assert.equal(page.nextOffset, 50);
    assert.equal(page.entries[0].commitSha, binding.currentCommit);
    const second = await custody.readHistory("history", page.revision, undefined, page.nextOffset);
    assert.deepEqual(second.entries.map(entry => entry.commitSha), [latestFile, other, first]);
    assert.equal(second.nextOffset, undefined);
    assert.equal(second.entries.at(-1).parentCommit, undefined);
    const file = await custody.readHistory("history", page.revision, "file.txt");
    assert.deepEqual(file.entries.map(entry => entry.commitSha), [latestFile, first]);
    const diff = await custody.readHistoryDiff("history", page.revision, latestFile, "file.txt");
    assert.equal(diff.parentCommit, other); assert.match(diff.patch, /-one\n\+two/u);
    assert.equal(diff.path, "file.txt");
    const rootDiff = await custody.readHistoryDiff("history", page.revision, first, "file.txt");
    assert.equal(rootDiff.parentCommit, undefined); assert.match(rootDiff.patch, /\+one/u);
    await commit(source, "file.txt", "three\n");
    const unobserved = git(source, ["rev-parse", "HEAD"]);
    await custody.readProject("history");
    assert.deepEqual(await custody.readHistory("history", page.revision, undefined, 50), second, "pinned pages survive main advancing");
    await assert.rejects(custody.readHistoryDiff("history", page.revision, unobserved), /REVISION_UNAVAILABLE/u);
    await assert.rejects(custody.readHistory("history", page.revision, "../private"), /PATH/u);
    await assert.rejects(custody.readHistory("history", page.revision, undefined, -1), /HISTORY_INVALID/u);
    assert.equal((await custody.readHistory("history", page.revision, "missing.txt")).entries.length, 0);
  }));
  await assertContractCase("P10REPAIR-02/ADR-336/UI-159: history shows such commits safely and leaves private or credential-like files out of a diff", () => fixture(async ({ custody, root }) => {
    const source = join(root, "history-safe"); await mkdir(source);
    git(source, ["init", "--quiet", "--initial-branch=main"]);
    await commit(source, "readme.md", "hello\n");
    git(source, ["commit", "--quiet", "--allow-empty", "-m", "Tab\there"]);
    // One commit adds a readable file, a private file and a file with credential-like text, and its subject names a key.
    await writeFile(join(source, "game.txt"), "level 1\n");
    await writeFile(join(source, ".env"), "PRIVATE=1\n");
    await writeFile(join(source, "keys.ini"), `access_token = ${"t".repeat(24)}\nmusic = on\n`);
    git(source, ["add", "--", "game.txt", ".env", "keys.ini"]);
    git(source, ["commit", "--quiet", "-m", `Add level, api_key=${"k".repeat(24)}`]);
    const added = git(source, ["rev-parse", "HEAD"]);
    const binding = await custody.prepareProject({ projectId: "history-safe", repositoryId: "history-safe", repositoryGeneration: 1,
      sourceRoot: source, sourceKind: "git" });
    const page = await custody.readHistory("history-safe", binding.currentCommit);
    assert.deepEqual(page.entries.map(({ subject }) => subject),
      ["(hidden: it looks like it contains a credential)", "Tab here", "contract fixture"]);
    const diff = await custody.readHistoryDiff("history-safe", page.revision, added);
    assert.match(diff.patch, /\+level 1/u);
    assert.doesNotMatch(diff.patch, /PRIVATE|access_token|music/u, "the whole credential-like file stays out, not only its line");
    assert.equal(diff.omittedFiles, 2);
    assert.equal((await custody.readHistoryDiff("history-safe", page.revision, added, "game.txt")).omittedFiles, undefined);
  }));
}

/** ADR-442: real Git custody survives automatic archive and explicit reuse. */
export async function verifyTaskCheckoutMaintenanceContract() {
  await assertContractCase("P10CHECKOUTGC-01: dirty, staged, ignored and scratch bytes restore on the same attempt after restart and Git prune", () => fixture(async ({ root, options }) => {
    const custody = new ExecutingGitCustody({ ...options, checkoutIdle: async () => true });
    const binding = await custody.prepareProject({ projectId: "gc", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "gc-staged", "builder"), attempt = await custody.allocateForExecution(input);
    await commit(attempt.workspace, ".gitignore", "cache/\nlocal-notes.txt\n");
    await commit(attempt.workspace, "source.txt", "committed\n");
    await writeFile(join(attempt.workspace, "source.txt"), "staged\n");
    git(attempt.workspace, ["add", "--", "source.txt"]);
    await writeFile(join(attempt.workspace, "source.txt"), "unstaged after staging\n");
    await mkdir(join(attempt.workspace, "cache"));
    await writeFile(join(attempt.workspace, "cache", "saved.bin"), Buffer.from([0, 255, 19, 88]));
    await writeFile(join(attempt.workspace, "untracked.txt"), "untracked work\n");
    await writeFile(join(attempt.workspace, "local-notes.txt"), "ignored saved notes\n");
    await writeFile(join(dirname(attempt.workspace), "scratch.txt"), "Task-local saved scratch\n");
    const beforeStatus = git(attempt.workspace, ["status", "--porcelain=v1", "--untracked-files=all"]);
    const index = await readFile(join(attempt.gitDirectory, "index"));
    const branchHead = git(attempt.workspace, ["rev-parse", "HEAD"]);
    const [group] = await custody.listTaskCheckouts(binding.projectId);
    assert.deepEqual(group.workItemIds, [input.workItemId]);
    await custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId }, async () => {}, new AbortController().signal);
    assert.equal(existsSync(dirname(attempt.workspace)), false);
    assert.deepEqual(await readFile(join(attempt.gitDirectory, "index")), index);
    assert.equal((await custody.listTaskCheckouts(binding.projectId)).length, 0, "completed archives do not consume future sweep batches");
    await custody.readWorkspaceWriter(binding.projectId, input.workItemId);
    assert.equal(existsSync(attempt.workspace), false, "status/custody metadata does not restore source");
    git(binding.workspaceRoot, ["worktree", "prune", "--expire=now"]);
    const restarted = new ExecutingGitCustody({ ...options, checkoutIdle: async () => true });
    await restarted.restoreAttempt(attempt);
    assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), branchHead);
    assert.deepEqual(await readFile(join(attempt.gitDirectory, "index")), index);
    assert.equal(git(attempt.workspace, ["status", "--porcelain=v1", "--untracked-files=all"]), beforeStatus);
    assert.equal(await readFile(join(attempt.workspace, "local-notes.txt"), "utf8"), "ignored saved notes\n");
    assert.equal(await readFile(join(dirname(attempt.workspace), "scratch.txt"), "utf8"), "Task-local saved scratch\n");
    assert.deepEqual(await readFile(join(attempt.workspace, "cache", "saved.bin")), Buffer.from([0, 255, 19, 88]));
    assert.equal(existsSync(join(attempt.gitDirectory, "locked")), false);
    assert.ok(root);
  }));
  await assertContractCase("P10CHECKOUTGC-01: shared custody restores before a new sibling joins without resetting unfinished files", () => fixture(async ({ options }) => {
    const custody = new ExecutingGitCustody({ ...options, checkoutIdle: async () => true });
    const binding = await custody.prepareProject({ projectId: "gc-shared", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const first = task(binding, "first", "builder"), second = task(binding, "second", "reviewer");
    first.git.sharedCheckout = "request-gc"; second.git.sharedCheckout = "request-gc";
    const a = await custody.allocateForExecution(first), b = await custody.allocateForExecution(second);
    assert.equal(a.workspace, b.workspace);
    await writeFile(join(a.workspace, "saved.txt"), "unfinished source\n");
    await writeFile(join(dirname(a.workspace), "review-evidence.txt"), "retained shared review evidence\n");
    const beforeHead = git(a.workspace, ["rev-parse", "HEAD"]), beforeIndex = await readFile(join(a.gitDirectory, "index"));
    const [group] = await custody.listTaskCheckouts(binding.projectId);
    assert.deepEqual(new Set(group.workItemIds), new Set([first.workItemId, second.workItemId]));
    assert.deepEqual(group.sharedCheckoutIds, ["request-gc"]);
    await custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId }, async () => {}, new AbortController().signal);
    const next = task(binding, "third", "builder"); next.git.sharedCheckout = "request-gc";
    const restarted = new ExecutingGitCustody({ ...options, checkoutIdle: async () => true });
    // Different Task identities all request the same archived physical group.
    // Without group-level hydration coalescing, later restores queue behind the
    // first restore and incorrectly reject its now-existing complete checkout.
    const hydration = [restarted.allocateForExecution(next), restarted.restoreAttempt(a), restarted.restoreAttempt(b), restarted.restoreAttempt(a)];
    let joined;
    try { [joined] = await Promise.all(hydration); }
    finally { await Promise.allSettled(hydration); }
    assert.equal(joined.workspace, a.workspace);
    assert.equal(await readFile(join(joined.workspace, "saved.txt"), "utf8"), "unfinished source\n");
    assert.equal(await readFile(join(dirname(joined.workspace), "review-evidence.txt"), "utf8"), "retained shared review evidence\n");
    assert.equal(git(joined.workspace, ["rev-parse", "HEAD"]), beforeHead);
    assert.deepEqual(await readFile(join(a.gitDirectory, "index")), beforeIndex);
    assert.equal(existsSync(join(a.gitDirectory, "locked")), false);
  }));
  await assertContractCase("P10CHECKOUTGC-01: unknown native use, fresh authority refusal and incoming junctions retain the checkout", () => fixture(async ({ options, root }) => {
    let idle = false;
    const custody = new ExecutingGitCustody({ ...options, checkoutIdle: async () => idle });
    const binding = await custody.prepareProject({ projectId: "gc-busy", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "busy", "builder"), attempt = await custody.allocateForExecution(input);
    await writeFile(join(attempt.workspace, "saved.txt"), "still active\n");
    const [group] = await custody.listTaskCheckouts(binding.projectId), archive = () => custody.archiveTaskCheckout(
      { projectId: binding.projectId, workspaceId: group.workspaceId }, async () => {}, new AbortController().signal);
    await assert.rejects(archive(), /TASK_CHECKOUT_ARCHIVE_IN_USE/u);
    idle = true;
    await assert.rejects(custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId },
      async () => { throw new Error("CURRENT_TASK_ACTIVE"); }, new AbortController().signal), /CURRENT_TASK_ACTIVE/u);
    const incoming = join(binding.workspaceRoot, "linked-saved-work");
    for (const target of new Set([attempt.workspace, toNamespacedPath(attempt.workspace)])) {
      await symlink(target, incoming, "junction");
      await assert.rejects(archive(), /TASK_CHECKOUT_ARCHIVE_REFERENCED/u);
      assert.equal(await readFile(join(attempt.workspace, "saved.txt"), "utf8"), "still active\n");
      await rm(incoming);
    }
    assert.ok(root);
  }));
  await assertContractCase("P10CHECKOUTGC-01: requested reuse cancels cleanup before a live attempt uses saved source", () => fixture(async ({ options }) => {
    const custody = new ExecutingGitCustody({ ...options, checkoutIdle: async () => true });
    const binding = await custody.prepareProject({ projectId: "gc-cancel", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = task(binding, "cancel", "builder"), attempt = await custody.allocateForExecution(input);
    await writeFile(join(attempt.workspace, "saved.txt"), "saved across reuse\n");
    const [group] = await custody.listTaskCheckouts(binding.projectId);
    let reused;
    await assert.rejects(custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId }, async () => {
      reused ??= custody.restoreAttempt(attempt);
    }, new AbortController().signal), /TASK_CHECKOUT_ARCHIVE_ABORTED/u);
    await reused;
    assert.equal(await readFile(join(attempt.workspace, "saved.txt"), "utf8"), "saved across reuse\n");
  }));
  await assertContractCase("P10CHECKOUTGC-01: requested reuse cancels an in-flight native use check before waiting for its deadline", () => fixture(async ({ options }) => {
    const entered = Promise.withResolvers();
    const custody = new ExecutingGitCustody({ ...options, checkoutIdle: async (_input, signal) => {
      assert.ok(signal, "the archive cancellation must reach the native observer");
      entered.resolve();
      return new Promise(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }));
    } });
    const binding = await custody.prepareProject({ projectId: "gc-probe-cancel", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const attempt = await custody.allocateForExecution(task(binding, "probe-cancel", "builder"));
    await writeFile(join(attempt.workspace, "saved.txt"), "probe cancellation preserves work\n");
    const [group] = await custody.listTaskCheckouts(binding.projectId);
    const archived = custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId },
      async () => {}, new AbortController().signal).then(() => assert.fail("a cancelled probe cannot remove source"), error => error);
    await Promise.race([entered.promise, archived.then(error => { throw error; })]);
    const reused = custody.restoreAttempt(attempt);
    assert.match((await archived).reasonCode, /TASK_CHECKOUT_ARCHIVE_IN_USE/u);
    await reused;
    assert.equal(await readFile(join(attempt.workspace, "saved.txt"), "utf8"), "probe cancellation preserves work\n");
  }));
  await assertContractCase("P10CHECKOUTGC-01/FR-RUNTIME-008: a busy independent checkout leaves old dirty checkout archival and roundtrip available", () => fixture(async ({ options }) => {
    const custody = new ExecutingGitCustody({ ...options, checkoutIdle: async () => true });
    const binding = await custody.prepareProject({ projectId: "gc-independent", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const oldInput = task(binding, "old-independent", "builder"), old = await custody.allocateForExecution(oldInput);
    await commit(old.workspace, ".gitignore", "local-cache/\n");
    await commit(old.workspace, "source.txt", "old committed source\n");
    await writeFile(join(old.workspace, "source.txt"), "old staged source\n");
    git(old.workspace, ["add", "--", "source.txt"]);
    await writeFile(join(old.workspace, "source.txt"), "old unstaged source\n");
    await mkdir(join(old.workspace, "local-cache"));
    await writeFile(join(old.workspace, "local-cache", "saved.bin"), Buffer.from([0, 81, 255]));
    await writeFile(join(old.workspace, "evidence.txt"), "local old evidence\n");
    const oldStatus = git(old.workspace, ["status", "--porcelain=v1", "--untracked-files=all"]);
    const oldHead = git(old.workspace, ["rev-parse", "HEAD"]), oldIndex = await readFile(join(old.gitDirectory, "index"));
    const activeInput = task(binding, "active-independent", "reviewer"), active = await custody.allocateForExecution(activeInput);
    await commit(active.workspace, "active-source.txt", "active committed source\n");
    await writeFile(join(active.workspace, "active-source.txt"), "active staged source\n");
    git(active.workspace, ["add", "--", "active-source.txt"]);
    await writeFile(join(active.workspace, "active-source.txt"), "active unstaged source\n");
    await writeFile(join(active.workspace, "active-evidence.txt"), "active untracked evidence\n");
    const next = await custody.allocate({ ...activeInput, attemptId: "active-independent-next", fence: 2, retainedWorkspace: active });
    const activeHead = git(active.workspace, ["rev-parse", "HEAD"]), activeIndex = await readFile(join(active.gitDirectory, "index"));
    const activeBytes = await snapshot(active.workspace, ["active-source.txt", "active-evidence.txt"]);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let finished = false;
    const foreground = custody.activateAttempt(next, async previousId => {
      assert.equal(previousId, active.attemptId);
      entered.resolve(); await release.promise;
    }).finally(() => { finished = true; });
    try {
      await Promise.race([entered.promise, foreground.then(() => assert.fail("foreground did not reach its post-hydration barrier"))]);
      const group = (await custody.listTaskCheckouts(binding.projectId)).find(item => item.workItemIds.includes(oldInput.workItemId));
      assert.ok(group);
      await custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId }, async () => {}, new AbortController().signal);
      assert.equal(existsSync(dirname(old.workspace)), false);
      assert.equal(finished, false, "an unrelated foreground operation continues throughout capture and detach");
      const usage = await custody.archivedCheckoutUsage(binding.projectId, new AbortController().signal);
      assert.equal(usage.entries, 1);
      assert.equal(usage.partial, false);
      assert.ok(usage.bytes >= 3);
      assert.equal(existsSync(dirname(old.workspace)), false, "measuring a saved archive cannot rehydrate it");
      await custody.restoreAttempt(old);
      assert.equal(finished, false, "restoring another checkout does not wait for or stop active work");
      assert.equal(git(old.workspace, ["rev-parse", "HEAD"]), oldHead);
      assert.deepEqual(await readFile(join(old.gitDirectory, "index")), oldIndex);
      assert.equal(git(old.workspace, ["status", "--porcelain=v1", "--untracked-files=all"]), oldStatus);
      assert.deepEqual(await readFile(join(old.workspace, "local-cache", "saved.bin")), Buffer.from([0, 81, 255]));
      assert.equal(await readFile(join(old.workspace, "source.txt"), "utf8"), "old unstaged source\n");
      assert.equal(await readFile(join(old.workspace, "evidence.txt"), "utf8"), "local old evidence\n");
      assert.equal(git(active.workspace, ["rev-parse", "HEAD"]), activeHead);
      assert.deepEqual(await readFile(join(active.gitDirectory, "index")), activeIndex);
      assert.deepEqual(await snapshot(active.workspace, ["active-source.txt", "active-evidence.txt"]), activeBytes,
        "independent archive and restoration preserve active staged, unstaged and untracked work");
    } finally { release.resolve(); await foreground; }
  }));
  await assertContractCase("P10CHECKOUTGC-01/NFR-REL-001: reuse cancels a stalled initial validator and its late success cannot start archive effects", { timeout: 20_000 }, async context => fixture(async ({ options }) => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), validationReturned = Promise.withResolvers();
    let idleObservations = 0, maintenanceGit = 0;
    const custody = new ExecutingGitCustody({ ...options, checkoutIdle: async () => { idleObservations++; return true; },
      spawnGit: (executable, args, spawnOptions) => {
        if (args.includes("write-tree") || args.includes("update-ref") && args.some(value => value.startsWith("refs/orchestra-checkout-archives/"))) maintenanceGit++;
        return spawn(executable, args, spawnOptions);
      } });
    const binding = await custody.prepareProject({ projectId: "gc-validator-cancel", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const attempt = await custody.allocateForExecution(task(binding, "validator-cancel", "builder"));
    await writeFile(join(attempt.workspace, "saved.txt"), "validator cancellation preserves saved source\n");
    const head = git(attempt.workspace, ["rev-parse", "HEAD"]), index = await readFile(join(attempt.gitDirectory, "index"));
    const [group] = await custody.listTaskCheckouts(binding.projectId);
    maintenanceGit = 0;
    const archived = custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId }, async () => {
      entered.resolve(); await release.promise; validationReturned.resolve();
    }, new AbortController().signal).then(() => assert.fail("cancelled validation cannot archive source"), error => error);
    let reused;
    context.after(async () => { release.resolve(); await Promise.allSettled([archived, reused]); });
    try {
      await Promise.race([entered.promise, archived.then(error => { throw error; })]);
      reused = custody.restoreAttempt(attempt);
      await reused;
      assert.equal((await archived).reasonCode, "TASK_CHECKOUT_ARCHIVE_ABORTED");
      assert.equal(idleObservations, 0, "reuse does not wait for the stalled validator or start its native probe");
      assert.equal(maintenanceGit, 0);
      release.resolve(); await validationReturned.promise;
      await new Promise(resolve => setImmediate(resolve));
      await custody.restoreAttempt(attempt);
      assert.equal(idleObservations, 0, "late validation success has no continuation into archival");
      assert.equal(maintenanceGit, 0, "late validation cannot pin, detach or remove the checkout");
      assert.equal(existsSync(dirname(attempt.workspace)), true);
      assert.equal(existsSync(join(options.stateRoot, "checkout-archives", "archives", group.workspaceId)), false);
      assert.equal(existsSync(join(attempt.gitDirectory, "locked")), false);
      assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), head);
      assert.deepEqual(await readFile(join(attempt.gitDirectory, "index")), index);
      assert.equal(await readFile(join(attempt.workspace, "saved.txt"), "utf8"), "validator cancellation preserves saved source\n");
    } finally { release.resolve(); await Promise.allSettled([archived, reused]); }
  }));
  await assertContractCase("P10CHECKOUTGC-01/FR-RUNTIME-008: a shared checkout stays claimed after hydration until its foreground operation ends", () => fixture(async ({ options }) => {
    const observations = [];
    const custody = new ExecutingGitCustody({ ...options, checkoutIdle: async input => { observations.push(input.workspaceRoot); return true; } });
    const binding = await custody.prepareProject({ projectId: "gc-held-shared", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const firstInput = task(binding, "held-first", "builder"), siblingInput = task(binding, "held-sibling", "reviewer");
    firstInput.git.sharedCheckout = "request:held"; siblingInput.git.sharedCheckout = "request:held";
    const first = await custody.allocateForExecution(firstInput), sibling = await custody.allocateForExecution(siblingInput);
    assert.equal(first.workspace, sibling.workspace);
    await writeFile(join(first.workspace, "shared-saved.txt"), "shared active source\n");
    const otherInput = task(binding, "unrelated-old", "builder"), other = await custody.allocateForExecution(otherInput);
    await writeFile(join(other.workspace, "old-saved.txt"), "unrelated closed source\n");
    const next = await custody.allocate({ ...siblingInput, attemptId: "held-sibling-next", fence: 2, retainedWorkspace: sibling });
    const groups = await custody.listTaskCheckouts(binding.projectId);
    const shared = groups.find(item => item.workItemIds.includes(firstInput.workItemId));
    const unrelated = groups.find(item => item.workItemIds.includes(otherInput.workItemId));
    assert.ok(shared); assert.ok(unrelated); assert.notEqual(shared.workspaceId, unrelated.workspaceId);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const foreground = custody.activateAttempt(next, async previousId => {
      assert.equal(previousId, sibling.attemptId); entered.resolve(); await release.promise;
    });
    const archive = group => custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId }, async () => {}, new AbortController().signal);
    try {
      await Promise.race([entered.promise, foreground.then(() => assert.fail("activation did not reach its post-hydration barrier"))]);
      await assert.rejects(archive(shared), error => error.reasonCode === "TASK_CHECKOUT_ARCHIVE_IN_USE");
      assert.deepEqual(observations, [], "the whole foreground action claims its physical group before another maintenance pass probes it");
      assert.equal(existsSync(join(sibling.gitDirectory, "locked")), false);
      await archive(unrelated);
      assert.equal(existsSync(dirname(other.workspace)), false);
      assert.ok(observations.length > 0);
      assert.ok(observations.every(path => path === dirname(other.workspace)), "an active shared group does not exclude another physical checkout");
      assert.equal(await readFile(join(first.workspace, "shared-saved.txt"), "utf8"), "shared active source\n");
    } finally { release.resolve(); await foreground; }
    observations.length = 0;
    await archive(shared);
    assert.equal(existsSync(dirname(first.workspace)), false, "the claim is released once the foreground action finishes");
    assert.ok(observations.some(path => path === dirname(first.workspace)));
    await custody.restoreAttempt(first);
    assert.equal(await readFile(join(first.workspace, "shared-saved.txt"), "utf8"), "shared active source\n");
  }));
  await verifyMaintenanceGitCancellationContract();
}

/** Maintenance must release its own Git child without waiting for the ordinary command deadline. */
export async function verifyMaintenanceGitCancellationContract() {
  await assertContractCase("NFR-REL-001: cancellation of an owned maintenance Git child keeps stop proof and releases signal listeners", async () => {
    for (const mode of ["cancel", "already-aborted", "unconfirmed", "success"]) {
      const child = new FakeGitProcess(), controller = new AbortController(), timers = new Map();
      let sequence = 0, closed = false, unconfirmed = false, released = false;
      if (mode === "already-aborted") controller.abort();
      const operation = observeOwnedGitCommand({ child, signal: controller.signal, maximum: 1024, timeoutMs: 60_000, stopTimeoutMs: 30_000,
        schedule: (callback, delay) => { const id = ++sequence; timers.set(id, { callback, delay }); return id; },
        unschedule: id => timers.delete(id), onClose: () => { closed = true; }, onUnconfirmed: () => { unconfirmed = true; } })
        .then(value => value, error => error).finally(() => { released = true; });
      if (mode === "success") {
        assert.equal(getEventListeners(controller.signal, "abort").length, 1);
        child.close(0); assert.equal((await operation).code, 0); assert.equal(child.kills, 0);
      } else {
        controller.abort(); assert.equal(child.kills, 1); assert.equal(timers.size, 1);
        assert.equal([...timers.values()][0].delay, 30_000, "cancellation replaces the operation timer with owned stop confirmation");
        await Promise.resolve(); assert.equal(released, false);
        if (mode === "unconfirmed") {
          const [id, timer] = timers.entries().next().value; timers.delete(id); timer.callback();
          const error = await operation;
          assert.equal(error.reasonCode, "PROJECT_GIT_OPERATION_CANCELLED"); assert.equal(error.terminationConfirmed, false);
          assert.equal(unconfirmed, true); assert.equal(closed, false); child.close();
        } else {
          child.close(); const error = await operation;
          assert.equal(error.reasonCode, "PROJECT_GIT_OPERATION_CANCELLED"); assert.equal(error.terminationConfirmed, true);
          assert.equal(unconfirmed, false);
        }
      }
      assert.equal(closed, true); assert.equal(timers.size, 0);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      controller.abort(); assert.equal(child.kills, mode === "success" ? 0 : 1);
    }
  });
  await assertContractCase("P10CHECKOUTGC-01/NFR-REL-001: cancellation stops each maintenance Git phase and preserves custody until owned close", async () => {
    for (const phase of ["write-tree", "pin", "head-check"]) await fixture(async ({ options }) => {
      const entered = Promise.withResolvers(), killed = Promise.withResolvers(), controller = new AbortController();
      const child = new FakeGitProcess(), timers = new Map(); let sequence = 0, armed = false, held = false, finished = false;
      child.kill = () => { child.kills++; killed.resolve(); return true; };
      const custody = new ExecutingGitCustody({ ...options, checkoutIdle: async () => true,
        schedule: (callback, delay) => { const id = ++sequence; timers.set(id, { callback, delay }); return id; },
        unschedule: id => timers.delete(id),
        spawnGit: (executable, args, spawnOptions) => {
          const selected = phase === "write-tree" ? args.includes("write-tree") : phase === "pin"
            ? args.includes("update-ref") && args.some(value => value.startsWith("refs/orchestra-checkout-archives/"))
            : args.includes("rev-parse") && args.includes("--verify") && args.some(value => value.startsWith("refs/heads/"));
          if (armed && !held && selected) { held = true; entered.resolve(); return child; }
          return spawn(executable, args, spawnOptions);
        } });
      const binding = await custody.prepareProject({ projectId: "gc-git-" + phase, repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
      const attempt = await custody.allocateForExecution(task(binding, phase, "builder"));
      await writeFile(join(attempt.workspace, "saved.txt"), "saved while maintenance Git stops\n");
      const index = await readFile(join(attempt.gitDirectory, "index")), head = git(attempt.workspace, ["rev-parse", "HEAD"]);
      const [group] = await custody.listTaskCheckouts(binding.projectId); armed = true;
      const archived = custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId }, async () => {}, controller.signal)
        .then(() => assert.fail("cancelled maintenance cannot detach the checkout"), error => error).finally(() => { finished = true; });
      try {
        await Promise.race([entered.promise, archived.then(error => { throw error; })]);
        controller.abort();
        assert.equal(child.kills, 1, phase + " is cancelled immediately without advancing a timeout");
        assert.equal(timers.size, 1, "only owned stop confirmation remains");
        await Promise.resolve(); assert.equal(finished, false, "reuse cannot race a still-owned Git child");
        const reused = custody.restoreAttempt(attempt);
        await killed.promise; child.close();
        const error = await archived;
        assert.equal(error.reasonCode, "PROJECT_GIT_OPERATION_CANCELLED"); assert.equal(error.terminationConfirmed, true);
        await reused;
        assert.equal(timers.size, 0); assert.equal(child.kills, 1);
        assert.equal(await readFile(join(attempt.workspace, "saved.txt"), "utf8"), "saved while maintenance Git stops\n");
        assert.deepEqual(await readFile(join(attempt.gitDirectory, "index")), index);
        assert.equal(git(attempt.workspace, ["rev-parse", "HEAD"]), head);
        assert.equal(existsSync(join(attempt.gitDirectory, "locked")), false);
      } finally { child.close(); await archived; }
    });
  });
  await assertContractCase("P10CHECKOUTGC-01: a cancellation before the copied-index command never launches maintenance Git", () => fixture(async ({ options, onCreateId }) => {
    const controller = new AbortController(); let armed = false, launches = 0;
    const custody = new ExecutingGitCustody({ ...options,
      checkoutIdle: async () => { if (armed) onCreateId(() => controller.abort()); return true; },
      spawnGit: (executable, args, spawnOptions) => {
        if (armed && args.includes("write-tree")) launches++;
        return spawn(executable, args, spawnOptions);
      } });
    const binding = await custody.prepareProject({ projectId: "gc-before-git", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const attempt = await custody.allocateForExecution(task(binding, "before-git", "builder"));
    const [group] = await custody.listTaskCheckouts(binding.projectId); armed = true;
    await assert.rejects(custody.archiveTaskCheckout({ projectId: binding.projectId, workspaceId: group.workspaceId }, async () => {}, controller.signal),
      error => error.reasonCode === "PROJECT_GIT_OPERATION_CANCELLED");
    assert.equal(launches, 0, "a cancelled maintenance setup cannot start another Git process");
    assert.equal(existsSync(attempt.workspace), true);
    assert.equal(existsSync(join(attempt.gitDirectory, "locked")), false);
  }));
}

// Builds a path with the requested physical length for boundary testing.
function pathAtLength(root, length) {
  assert.ok(root.length + 1 < length, "fixture root leaves room for the exact placement depth");
  const path = join(root, "d".repeat(length - root.length - 1));
  assert.equal(path.length, length);
  return path;
}

// Computes the fixture digest used for stable Git identities.
function hash(value) { return createHash("sha256").update(value).digest("hex"); }

// Asserts that a logical path maps to the expected physical key.
function assertPhysicalKey(key, identity) {
  assert.match(key, /^[0-9a-z]{19}$/u);
  const decoded = [...key].reduce((value, digit) => value * 36n + BigInt(parseInt(digit, 36)), 0n);
  assert.equal(decoded.toString(16).padStart(24, "0"), hash(identity).slice(0, 24), "physical spelling retains all 96 identity bits");
}

// Builds the consultant Task packet used by local execution cases.
function task(binding, attemptId, agentId, source) {
  return { projectId: binding.projectId, workItemId: "task:" + attemptId, agentId, attemptId, fence: 1,
    git: { repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration, baseCommit: binding.currentCommit,
      operation: source === undefined ? "work" : "integration",
      ...(source === undefined ? {} : { targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit,
        sourceCandidates: [{ candidateId: source.candidateId, commitSha: source.commitSha }] }) } };
}
// Most custody cases model an immediately executing owner. Reservation-only
// behavior is exercised separately with allocate and a controlled stop barrier.
class ExecutingGitCustody extends LocalProjectGitWorkspace {
  // Allocates and activates the fixture Git workspace for execution.
  async allocateForExecution(input) {
    const attempt = await this.allocate(input);
    await this.activateAttempt(attempt, async () => {});
    return attempt;
  }
}
/**
 * Wait for the crash boundary and report an early child exit as a test failure.
 */
async function publicationBoundary(child) {
  const exited = once(child, "exit");
  const [message] = await Promise.race([
    once(child, "message", { signal: AbortSignal.timeout(30_000) }),
    exited.then(([code]) => { throw new Error(`Publication worker exited (${code}) before the crash boundary`); }),
  ]);
  return { message, exited };
}

/** Run a Git fixture with bounded temporary-file cleanup. */
async function fixture(body) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-project-git-contract-"));
  // Cleanup workers deliberately do not keep the application alive. A standalone
  // native fixture still owns a live port until all requested work is complete.
  const keepAlive = new MessageChannel(); keepAlive.port1.on("message", () => {});
  const globalConfig = join(root, "global.gitconfig");
  await writeFile(globalConfig, "");
  let sequence = 0;
  let createIdHook;
  const options = { stateRoot: join(root, "private"), workspaceRoot: join(root, "workspaces"), now: () => NOW,
    parentEnvironment: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: globalConfig },
    createId: () => { const hook = createIdHook; createIdHook = undefined; hook?.(); return "id-" + ++sequence; } };
  try { await body({ root, options, custody: new ExecutingGitCustody(options), restart: () => new ExecutingGitCustody(options),
    onCreateId: (hook) => { createIdHook = hook; } }); }
  finally {
    keepAlive.port1.close(); keepAlive.port2.close();
    const actual = await realpath(root);
    const suffix = relative(await realpath(tmpdir()), actual);
    assert.ok(!isAbsolute(suffix) && /^orchestra-project-git-contract-[^\\/]+$/u.test(suffix));
    await rm(actual, { recursive: true, force: true });
  }
}

/** Exercise a native-proven directory rename without touching live data or sharing a source checkout. */
async function relocationFixture(body) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-git-move-"));
  const previousRoot = join(root, "before"), currentRoot = join(root, "after");
  const globalConfig = join(root, "global.gitconfig"); await writeFile(globalConfig, "");
  let sequence = 0;
  const options = (dataRoot, mapped = false) => ({ stateRoot: join(dataRoot, "private"), workspaceRoot: join(dataRoot, "workspaces"),
    now: () => NOW, createId: () => "id-" + ++sequence,
    parentEnvironment: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: globalConfig },
    ...(mapped ? { dataRootRelocation: { from: previousRoot, to: currentRoot } } : {}) });
  try { await mkdir(previousRoot); await body({ root, previousRoot, currentRoot,
    custody: new ExecutingGitCustody(options(previousRoot)), relocated: (mapped = true) => new ExecutingGitCustody(options(currentRoot, mapped)) }); }
  finally {
    const actual = await realpath(root), suffix = relative(await realpath(tmpdir()), actual);
    assert.ok(!isAbsolute(suffix) && /^orchestra-git-move-[^\\/]+$/u.test(suffix));
    await rm(actual, { recursive: true, force: true });
  }
}

// Runs the fixture Git command through the hardened process boundary.
function git(workspace, args, input, transport = "none") {
  // Fixture-authored commits bypass the deliberately hostile poison filter.
  // Production custody still reads the unchanged hostile source configuration.
  const result = spawnSync("git", hardenedGitArguments(["-c", "filter.poison.clean=", "-c", "filter.poison.smudge=",
    "-c", "filter.poison.process=", "-c", "filter.poison.required=false", "-C", workspace, ...args], transport), { cwd: dirname(process.execPath), windowsHide: true, shell: false, encoding: "utf8", input,
    env: { ...hardenedGitEnvironment(process.env), GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@orchestra.invalid",
      GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@orchestra.invalid", GIT_AUTHOR_DATE: NOW, GIT_COMMITTER_DATE: NOW } });
  assert.equal(result.status, 0, "fixture Git " + args[0] + " failed: " + result.stderr);
  return result.stdout.trim();
}

// Creates a fixture commit and returns its immutable identity.
async function commit(workspace, path, contents) {
  await writeFile(join(workspace, path), contents);
  git(workspace, ["add", "--", path]);
  git(workspace, ["commit", "--quiet", "-m", "contract fixture"]);
}

/** Build a retained independent Task that later gains a shared label and an exact source already merged into main. */
async function dependencyRepairFixture(custody, integrated = true) {
  let binding = await custody.prepareProject({ projectId: "dependency-repair", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
  await commit(binding.workspaceRoot, "base.txt", "base\n");
  binding = await custody.readProject(binding.projectId);
  const firstInput = task(binding, "repair-owner", "builder"), retained = await custody.allocateForExecution(firstInput);
  await commit(retained.workspace, "own.txt", "own result\n");
  const own = await custody.seal({ ...firstInput, workspace: retained.workspace });
  const dependency = await sealedResult(custody, binding, "dependency", "dependency.txt", "dependency\n");
  const sharedInput = { ...task(binding, "shared-peer", "peer"), git: { ...firstInput.git, sharedCheckout: "request:repair" } };
  const shared = await custody.allocateForExecution(sharedInput);
  git(binding.workspaceRoot, ["merge", "--no-ff", "--no-edit", own.commitSha]);
  const missing = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
  git(binding.workspaceRoot, ["merge", "--no-ff", "--no-edit", dependency.commitSha]);
  const target = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
  if (!integrated) git(binding.workspaceRoot, ["reset", "--hard", missing]);
  const input = { ...firstInput, attemptId: "repair-retry", fence: 2,
    git: { ...firstInput.git, sharedCheckout: "request:repair", sourceCandidates: [{ candidateId: dependency.candidateId, commitSha: dependency.commitSha }] } };
  const attempt = await custody.allocateForExecution({ ...input, retainedWorkspace: retained });
  return { binding, input, attempt, shared, target, previousCommit: own.commitSha };
}

/** Seal one Task's result that adds a file, from the project's current head. */
async function sealedResult(custody, binding, name, path, contents) {
  const input = task(await custody.readProject(binding.projectId), name, "builder"), attempt = await custody.allocateForExecution(input);
  await commit(attempt.workspace, path, contents);
  return custody.seal({ ...input, workspace: attempt.workspace });
}

/** Seal one result and merge it into the project branch as a finished Task's result is (ADR-300). */
async function mergedResult(custody, binding, name, path, contents) {
  const candidate = await sealedResult(custody, binding, name, path, contents);
  const target = git(binding.workspaceRoot, ["rev-parse", "HEAD"]);
  const merged = await custody.mergeCandidate({ operationId: "merge:" + name, projectId: binding.projectId, candidateId: candidate.candidateId,
    repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration, commitSha: candidate.commitSha,
    targetRef: binding.integrationRef, expectedTargetCommit: target, requestedAt: NOW }, async () => {});
  assert.equal(merged.status, "applied");
  return candidate;
}

/** The human's undo of a request whose Tasks submitted these results (ADR-343). */
function undoOperation(binding, operationId, results, expectedTargetCommit, title) {
  return { operationId, projectId: binding.projectId, repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration,
    candidates: results.map(({ candidateId, commitSha }) => ({ candidateId, commitSha })), targetRef: binding.integrationRef,
    expectedTargetCommit, title, requestedAt: NOW };
}

// Reads the fixture repository snapshot used by custody assertions.
async function snapshot(root, paths) {
  return Object.fromEntries(await Promise.all(paths.map(async (path) => [path, (await readFile(path.startsWith(".git/") ? gitPath(root, path.slice(5)) : join(root, ...path.split("/")))).toString("base64")])));
}

/** Resolve per-worktree metadata while refs/config remain shared. */
function gitPath(workspace, ...parts) { return resolve(workspace, git(workspace, ["rev-parse", "--git-path", parts.join("/")])); }
/** Git marks this file hidden on Windows; update the existing handle. */
async function overwriteGitPointer(workspace, bytes) {
  const handle = await open(join(workspace, ".git"), "r+");
  try { await handle.truncate(0); await handle.writeFile(bytes); } finally { await handle.close(); }
}

/** Actual native temp inheritance belongs to the existing command-custody scenario. */
export async function verifyNativeTaskScratchContract() {
  await assertContractCase("P10CHECKOUTGC-02/FR-RUNTIME-004/008: provider and Orchestra commands inherit only admitted marked Task scratch",
    { timeout: 150_000 }, () => verifyNativeTaskScratchEnvironment());
}
