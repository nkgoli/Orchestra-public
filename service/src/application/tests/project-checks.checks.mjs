// Verifies the human's check list and each result's check run: intent before commands, merge gating and recorded outcomes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CandidateMergeService, ProjectCheckService, TaskResultMergeService, PROJECT_CHECK_RUN_AGGREGATE_TYPE } from "../../../dist/application/index.js";
import { DEFAULT_ENGINEERING_STANDARDS, parseProjectCheckSettings, projectChecksPassed, ProjectCheckError, EMPTY_PROJECT_CHECKS } from "../../../dist/domain/index.js";
import { FakeEventStore, FakeProjectCheckRunner, FakeProjectCheckCandidates } from "../../../../testkit/src/index.mjs";
import { FakeCandidateMergeGit } from "../../../../testkit/src/fake-candidate-merge.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const sha = (letter) => letter.repeat(40);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const human = { kind: "human", id: "owner" };
const candidates = { "candidate:one": { repositoryId: "repository", repositoryGeneration: 1, commitSha: sha("b"), workItemId: "task:one" } };
const tests = { name: "Tests", command: "npm test" }, lint = { name: "Lint", command: "npm run lint" };

/** Build the service over an in-memory ledger, a scripted runner and recorded settlements. */
function fixture(runner = new FakeProjectCheckRunner(), events = new FakeEventStore()) {
  let sequence = 0;
  const settled = [];
  const dependencies = { tenantId: "tenant", events, now: () => "2026-10-03T12:00:00.000Z", createId: () => "id-" + ++sequence, digest,
    runner, candidate: new FakeProjectCheckCandidates(candidates).candidate, settled: (projectId, workItemId) => settled.push([projectId, workItemId]) };
  return { runner, events, settled, dependencies, service: new ProjectCheckService(dependencies) };
}

/** Save a check list as the human. */
async function save(service, settings, expectedVersion = 0) {
  return service.update("project", { actor: human, correlationId: "correlation", idempotencyKey: "checks:" + expectedVersion,
    expectedVersion, settings });
}

/** Every run snapshot in the project feed, oldest first. */
async function runs(events) {
  return (await events.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events
    .filter((event) => event.aggregate.type === PROJECT_CHECK_RUN_AGGREGATE_TYPE);
}

/** A submitted result, the observed target, and the check service sharing real settlement and ledger code. */
function settlement() {
  const check = fixture();
  const candidate = { ...candidates["candidate:one"], candidateId: "candidate:one", projectId: "project", agentId: "agent",
    branch: "orchestra/work", baseCommit: sha("a"), treeSha: sha("e"), changedPaths: ["src/app.ts"] };
  const task = { id: candidate.workItemId, projectId: "project", submissions: [{ artifactRefs: ["artifact:git-candidate:candidate:one"] }] };
  const git = new FakeCandidateMergeGit({ projectRevision: 1, candidate, targetRef: "refs/heads/main",
    targetCommit: candidate.baseCommit, containsCandidate: false });
  const merges = new CandidateMergeService({ ...check.dependencies, actor: { kind: "service", id: "orchestra-sidecar" },
    context: () => git.context(), merge: git.merge });
  const previews = [];
  const results = new TaskResultMergeService({ candidate: async () => candidate, merges, checks: check.service,
    preview: async (projectId, candidateId, targetRef, targetCommit) => {
      assert.equal(projectId, task.projectId);
      assert.equal(candidateId, candidate.candidateId);
      assert.equal(targetRef, git.snapshot.targetRef);
      previews.push(targetCommit);
      await git.beforePreview?.();
      if (git.conflict) throw Object.assign(new Error("PROJECT_GIT_MERGE_CONFLICT"), { mergeConflict: git.conflict });
      return git.tree ?? sha("f");
    } });
  return { ...check, candidate, git, previews, prepare: () => results.prepare(task),
    apply: (retryBlocked = false, afterChecks = false) => results.merge(task, { retryBlocked, afterChecks }) };
}

/** Model changes to project work between reading a submission and applying its prospective merge. */
function featureSettlement() {
  const writer = (name, owned) => ({
    id: "task:" + name, tenantId: "tenant", projectId: "project", kind: "implementation", version: 2,
    lifecycle: "VERIFYING", links: [], waitKind: "NONE",
    executionContract: { action: "work", artifactPolicy: "workspaceChanges", git: {
      operation: "work", repositoryId: "repository", repositoryGeneration: 1, baseCommit: sha("a"),
      sharedCheckout: "feature-" + "a".repeat(32), ownedPaths: [owned],
    } },
    submissions: [{ artifactRefs: ["artifact:git-candidate:candidate:" + name] }],
  });
  const first = writer("one", "ui/"), peer = writer("two", "server");
  const states = [first, peer], automatic = new Set(states.map(item => item.id)), writes = [];
  const current = { targetRef: "refs/heads/main", targetCommit: sha("a") };
  const setup = { first, peer, states, automatic, writes, paths: ["ui/page.ts"], tip: "candidate:two" };
  const service = new TaskResultMergeService({
    candidate: async (_, candidateId) => setup.missing === candidateId ? undefined :
      { baseCommit: sha("a"), commitSha: sha("b"), treeSha: sha("e"), changedPaths: ["ui/page.ts"] },
    featureWork: async () => ({ states, automatic }),
    combinedTip: async () => setup.tip,
    prospectiveChanges: async () => {
      setup.beforeApply?.();
      return { treeSha: sha("e"), paths: setup.paths };
    },
    merges: {
      read: async () => ({ ...current, status: "ready" }),
      submit: async (_project, candidateId, fence) => {
        writes.push({ candidateId, fence });
        return { ...current, status: "merged", candidateId };
      },
    },
    checks: { gate: async (_project, candidateId) => candidateId === setup.failed
      ? { status: "failed", results: [{ name: "Tests", command: "npm test", status: "failed" }] } : { status: "pass" } },
  });
  setup.apply = (task = first, retryBlocked = false) => service.merge(task, { retryBlocked });
  return setup;
}

/** Run the check contracts. */
export async function verifyContract() {
  await assertContractCase("Feature settlement: dependent and inactive writers never hold their prerequisite or lend paths", async () => {
    for (const state of [
      { lifecycle: "CLAIMED" }, { lifecycle: "CANCELLED" }, { lifecycle: "CLOSED" },
      { lifecycle: "IN_PROGRESS", waitKind: "DEPENDENCY" },
      { lifecycle: "IN_PROGRESS", links: [{ kind: "depends_on", hard: true, targetId: "task:one" }] },
    ]) {
      const feature = featureSettlement();
      Object.assign(feature.peer, state);
      feature.paths.push("server/other.ts");
      assert.equal((await feature.apply()).reasonCode, "PROJECT_GIT_UNOWNED_CHANGES");
      assert.equal(feature.writes.length, 0);
      feature.paths.pop();
      assert.equal((await feature.apply()).status, "merged");
      assert.equal(feature.writes[0].candidateId, "candidate:one");
    }
  });

  await assertContractCase("Feature settlement: check exact ownership of the entire target diff and fall back for divergent heads", async () => {
    const feature = featureSettlement();
    feature.missing = "candidate:two";
    assert.equal((await feature.apply(feature.peer)).reasonCode, "PROJECT_GIT_CANDIDATE_MISSING");
    delete feature.missing;
    feature.paths.push("server/api.ts", "ui-extra/page.ts");
    assert.equal((await feature.apply(feature.peer)).reasonCode, "PROJECT_GIT_UNOWNED_CHANGES");
    feature.paths.pop();
    feature.tip = undefined;
    assert.equal((await feature.apply()).reasonCode, "PROJECT_GIT_UNOWNED_CHANGES");
    assert.equal(feature.writes.length, 0);
    feature.paths.pop();
    assert.equal((await feature.apply()).status, "merged");
    assert.equal(feature.writes[0].candidateId, "candidate:one");
    assert.equal(feature.writes[0].fence.expectedTreeSha, sha("e"));
  });

  await assertContractCase("Feature settlement: pending review, changed membership and stale work prevent a target update", async () => {
    for (const change of [
      ({ states, peer }) => states.push({ lifecycle: "IN_PROGRESS",
        executionContract: { reviewTask: { kind: "consolidatedReview", subjectWorkItemId: peer.id } } }),
      ({ automatic, first }) => automatic.delete(first.id),
      ({ states, peer }) => { states[1] = { ...peer, version: peer.version + 1 }; },
      ({ states }) => states.pop(),
    ]) {
      const feature = featureSettlement();
      feature.beforeApply = () => change(feature);
      assert.equal((await feature.apply()).status, "waiting");
      assert.equal(feature.writes.length, 0);
    }
    const manual = featureSettlement();
    manual.automatic.delete(manual.first.id);
    assert.equal((await manual.apply()).status, "waiting");
    manual.paths.push("server/api.ts");
    assert.equal((await manual.apply(manual.first, true)).reasonCode, "PROJECT_GIT_UNOWNED_CHANGES");
    assert.equal(manual.writes.length, 0, "explicit acceptance only covers the selected writer");
  });

  await assertContractCase("Feature settlement: both earlier and combined check failures hold the batch and reach their owner", async () => {
    for (const name of ["first", "peer"]) {
      const feature = featureSettlement();
      feature.failed = name === "first" ? "candidate:one" : "candidate:two";
      const owner = feature[name], other = owner === feature.first ? feature.peer : feature.first;
      assert.equal((await feature.apply(other)).status, "waiting");
      assert.equal((await feature.apply(owner)).reasonCode, "PROJECT_CHECKS_FAILED");
      assert.equal(feature.writes.length, 0);
    }
  });

  await assertContractCase("P10CHECKS-01/ADR-344: the check list is bounded, named once each and timed within its range", () => {
    assert.deepEqual(parseProjectCheckSettings({ commands: [{ name: "  Unit   tests ", command: " npm test " }], holdMerge: true }),
      { commands: [{ name: "Unit tests", command: "npm test" }], holdMerge: true, timeoutMinutes: 10 });
    for (const [value, code] of [
      [{ commands: [], holdMerge: "yes" }, "PROJECT_CHECKS_INVALID"],
      [{ commands: [], holdMerge: false, extra: 1 }, "PROJECT_CHECKS_INVALID"],
      [{ commands: Array.from({ length: 9 }, (_, index) => ({ name: "c" + index, command: "true" })), holdMerge: false }, "PROJECT_CHECKS_TOO_MANY"],
      [{ commands: [{ name: "", command: "true" }], holdMerge: false }, "PROJECT_CHECKS_NAME_INVALID"],
      [{ commands: [{ name: "x".repeat(61), command: "true" }], holdMerge: false }, "PROJECT_CHECKS_NAME_INVALID"],
      [{ commands: [{ name: "Tests", command: " " }], holdMerge: false }, "PROJECT_CHECKS_COMMAND_INVALID"],
      [{ commands: [{ name: "Tests", command: "x".repeat(2001) }], holdMerge: false }, "PROJECT_CHECKS_COMMAND_INVALID"],
      [{ commands: [tests, { name: "tests", command: "npm run test:unit" }], holdMerge: false }, "PROJECT_CHECKS_NAME_REPEATED"],
      [{ commands: [], holdMerge: false, timeoutMinutes: 0 }, "PROJECT_CHECKS_TIMEOUT_INVALID"],
      [{ commands: [], holdMerge: false, timeoutMinutes: 121 }, "PROJECT_CHECKS_TIMEOUT_INVALID"],
    ]) assert.throws(() => parseProjectCheckSettings(value), (error) => error instanceof ProjectCheckError && error.code === code, code);
    assert.equal(projectChecksPassed([{ status: "passed" }, { status: "passed" }]), true);
    assert.equal(projectChecksPassed([{ status: "failed" }, { status: "skipped" }]), false);
    assert.equal(projectChecksPassed([{ status: "error" }]), false);
    assert.equal(projectChecksPassed([]), true);
  });

  await assertContractCase("P10CHECKS-01: engineering standards persist per project and changes preserve valid checks", async () => {
    const { service, runner, dependencies } = fixture();
    assert.deepEqual(DEFAULT_ENGINEERING_STANDARDS, {
      enabled: true, documentation: true, observability: true, regressionTests: true, autoFormat: true, selfReview: true,
    });
    const original = await save(service, { commands: [tests], holdMerge: true });
    assert.equal("engineering" in original.settings, false);
    assert.equal((await service.gate("project", "candidate:one", { rerun: false })).status, "waiting");
    await service.idle();

    const engineering = { ...DEFAULT_ENGINEERING_STANDARDS, enabled: false, autoFormat: false };
    const settings = { ...original.settings, engineering };
    assert.deepEqual(await save(service, settings, original.version), { version: 2, settings });
    const replay = { ...settings, engineering: Object.fromEntries(Object.entries(engineering).reverse()) };
    assert.deepEqual(await save(service, replay, original.version), { version: 2, settings });
    await assert.rejects(save(service, { ...settings, engineering: DEFAULT_ENGINEERING_STANDARDS }, original.version),
      error => error.orchestraReasonCode === "PROJECT_CHECKS_CHANGED");
    const restarted = new ProjectCheckService(dependencies);
    assert.deepEqual(await restarted.settings("project"), { version: 2, settings });
    assert.deepEqual(await restarted.settings("other"), { version: 0, settings: EMPTY_PROJECT_CHECKS });
    assert.equal((await restarted.gate("project", "candidate:one", { rerun: true })).status, "pass");
    assert.equal(runner.calls.length, 1, "the same submitted source and commands retain the passing result");
  });

  await assertContractCase("P10CHECKS-01/ADR-344/NFR-SEC-001: only a fenced human change saves the checks; no checks means every result passes", async () => {
    const { service, runner, events } = fixture();
    assert.deepEqual(await service.settings("project"), { version: 0, settings: EMPTY_PROJECT_CHECKS });
    assert.deepEqual(await service.gate("project", "candidate:one", { rerun: false }), { status: "pass" });
    assert.equal(runner.calls.length, 0, "no checks, no runs");
    const saved = await save(service, { commands: [tests], holdMerge: true, timeoutMinutes: 15 });
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.settings, { commands: [tests], holdMerge: true, timeoutMinutes: 15 });
    await assert.rejects(save(service, { commands: [], holdMerge: false }, 0), (error) => error.orchestraReasonCode === "PROJECT_CHECKS_CHANGED" && error.statusCode === 409);
    await assert.rejects(save(service, { commands: [{ name: "Tests" }], holdMerge: false }, 1), ProjectCheckError);
    const feed = (await events.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events;
    assert.deepEqual(feed.map((event) => event.actor), [human], "the human's own change");
  });

  await assertContractCase("P10CHECKS-01/ADR-344/NFR-REL-001: with hold on, the merge waits for one run whose intent is recorded first; its outcome settles the result", async () => {
    const { service, runner, events, settled } = fixture();
    await save(service, { commands: [tests, lint], holdMerge: true });
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    runner.beforeRun = async () => { started.resolve(); await gate.promise; };
    assert.deepEqual(await service.gate("project", "candidate:one", { rerun: false }), { status: "waiting" });
    await started.promise;
    assert.deepEqual(await service.gate("project", "candidate:one", { rerun: false }), { status: "waiting" }, "a second ask shares the run");
    assert.deepEqual([...service.running("project")], ["candidate:one"]);
    const intent = await runs(events);
    assert.equal(intent.length, 1, "the run is recorded before any command");
    assert.equal(intent[0].payload.snapshot.phase, "running");
    assert.deepEqual(intent[0].payload.snapshot.checks, [{ name: "Tests", status: "pending" }, { name: "Lint", status: "pending" }]);
    assert.equal(runner.calls.length, 1);
    assert.deepEqual(runner.calls[0].commands, [tests, lint]);
    assert.equal(runner.calls[0].timeoutMs, 600_000);
    assert.equal(runner.calls[0].commitSha, sha("b"));
    gate.resolve();
    await service.idle();
    assert.deepEqual(settled, [["project", "task:one"]], "the end of the run settles the result it held");
    assert.deepEqual(await service.gate("project", "candidate:one", { rerun: false }), { status: "pass" });
    assert.equal(runner.calls.length, 1, "a passed run is not repeated");
    const completed = (await runs(events)).at(-1).payload.snapshot;
    assert.equal(completed.passed, true);
    assert.equal(JSON.stringify(completed).includes("npm test"), false, "commands and output stay out of the project feed");
    assert.equal(JSON.stringify(completed).includes(" ok"), false);
    const detail = await service.detail("project", "candidate:one");
    assert.deepEqual(detail.results.map(({ name, command, status, output }) => [name, command, status, output]),
      [["Tests", "npm test", "passed", "Tests ok\n"], ["Lint", "npm run lint", "passed", "Lint ok\n"]]);
  });

  await assertContractCase("P10CHECKS-01/ADR-344: a failure holds the merge only with hold on; accepting again runs the checks once more", async () => {
    const held = fixture();
    held.runner.outcomes = { Tests: "failed" };
    await save(held.service, { commands: [tests, lint], holdMerge: true });
    assert.equal((await held.service.gate("project", "candidate:one", { rerun: false })).status, "waiting");
    await held.service.idle();
    const failed = await held.service.gate("project", "candidate:one", { rerun: false });
    assert.equal(failed.status, "failed");
    assert.deepEqual(failed.results.map(({ name, status }) => [name, status]), [["Tests", "failed"], ["Lint", "skipped"]]);
    assert.match(failed.results[0].output, /expected 2, got 3/u);
    assert.equal(held.runner.calls.length, 1, "automatic settlement does not rerun a failed run");
    held.runner.outcomes = {};
    assert.equal((await held.service.gate("project", "candidate:one", { rerun: true })).status, "waiting", "the Agent accepting again reruns them");
    await held.service.idle();
    assert.equal((await held.service.gate("project", "candidate:one", { rerun: false })).status, "pass");
    const versions = (await runs(held.events)).map((event) => event.payload.snapshot);
    assert.deepEqual(versions.map(({ version, phase }) => [version, phase]), [[1, "running"], [2, "completed"], [3, "running"], [4, "completed"]]);
    assert.notEqual(versions[0].runId, versions[2].runId);

    const reported = fixture();
    reported.runner.outcomes = { Tests: "failed" };
    await save(reported.service, { commands: [tests], holdMerge: false });
    assert.equal((await reported.service.gate("project", "candidate:one", { rerun: false })).status, "pass", "without hold the merge goes ahead");
    await reported.service.idle();
    assert.equal((await reported.service.read("project", "candidate:one")).passed, false, "the failure is recorded for the card");
    assert.equal((await reported.service.gate("project", "candidate:one", { rerun: false })).status, "pass");
    // Turning hold on later holds a result whose recorded run failed.
    await save(reported.service, { commands: [tests], holdMerge: true }, 1);
    assert.equal((await reported.service.gate("project", "candidate:one", { rerun: false })).status, "failed");
  });

  await assertContractCase("P10CHECKS-01/ADR-344/NFR-REL-001: checks that cannot run fail with a typed reason, and an interrupted run runs again", async () => {
    const refused = fixture();
    refused.runner.refuse = "PROJECT_CHECKS_FOLDER_UNAVAILABLE";
    await save(refused.service, { commands: [tests, lint], holdMerge: true });
    await refused.service.gate("project", "candidate:one", { rerun: false });
    await refused.service.idle();
    assert.deepEqual((await refused.service.detail("project", "candidate:one")).results.map(({ status, reasonCode }) => [status, reasonCode]),
      [["error", "PROJECT_CHECKS_FOLDER_UNAVAILABLE"], ["skipped", undefined]]);
    assert.equal((await refused.service.gate("project", "candidate:one", { rerun: false })).status, "failed");

    const missing = fixture(undefined);
    const noRunner = new ProjectCheckService({ ...missing.dependencies, runner: undefined });
    await save(noRunner, { commands: [tests], holdMerge: true });
    await noRunner.gate("project", "candidate:one", { rerun: false });
    await noRunner.idle();
    assert.equal((await noRunner.detail("project", "candidate:one")).results[0].reasonCode, "PROJECT_CHECKS_UNAVAILABLE");

    const leaky = fixture();
    leaky.runner.refuse = "fatal: C:\\Users\\owner\\secret";
    await save(leaky.service, { commands: [tests], holdMerge: true });
    await leaky.service.gate("project", "candidate:one", { rerun: false });
    await leaky.service.idle();
    assert.equal((await leaky.service.detail("project", "candidate:one")).results[0].reasonCode, "PROJECT_CHECKS_FAILED_TO_RUN",
      "paths and output never become a reason");

    // The process stops mid-run: a new service sees the recorded intent with no run behind it and runs the checks again.
    const interrupted = fixture();
    await save(interrupted.service, { commands: [tests], holdMerge: true });
    const never = new Promise(() => {});
    interrupted.runner.beforeRun = () => never;
    await interrupted.service.gate("project", "candidate:one", { rerun: false });
    const restarted = fixture(new FakeProjectCheckRunner(), interrupted.events);
    assert.equal((await restarted.service.read("project", "candidate:one")).phase, "running");
    assert.deepEqual([...restarted.service.running("project")], []);
    assert.equal((await restarted.service.gate("project", "candidate:one", { rerun: false })).status, "waiting");
    await restarted.service.idle();
    assert.equal((await restarted.service.read("project", "candidate:one")).passed, true);
    assert.equal(restarted.runner.calls.length, 1);
    await assert.rejects(restarted.service.gate("project", "candidate:unknown", { rerun: false }),
      (error) => error.orchestraReasonCode === "PROJECT_CHECKS_RESULT_NOT_FOUND");
  });

  await assertContractCase("P10CHECKS-01/FR-GIT-001: held checks follow the combined tree, failures persist and only an explicit retry reruns them", async () => {
    const { service, runner, git, apply, prepare } = settlement();
    await save(service, { commands: [tests], holdMerge: true });
    await prepare();
    await service.idle();
    assert.equal(runner.calls[0].merge, undefined);
    git.snapshot.targetCommit = sha("d");
    runner.outcomes = { Tests: "failed" };
    assert.equal((await apply()).status, "waiting");
    await service.idle();
    const mergedTree = { targetRef: git.snapshot.targetRef, targetCommit: sha("d"), treeSha: sha("f") };
    assert.deepEqual(runner.calls[1].merge, mergedTree);
    assert.deepEqual((await service.read("project", "candidate:one")).merge, mergedTree);
    const refusal = await apply();
    assert.equal(refusal.reasonCode, "PROJECT_CHECKS_FAILED");
    assert.ok(refusal.detail.includes(mergedTree.targetCommit) && refusal.detail.includes(mergedTree.treeSha));
    assert.equal((await apply()).reasonCode, "PROJECT_CHECKS_FAILED");
    assert.equal(git.calls.length, 0, "the candidate's passing checks did not admit the combined tree");
    assert.equal(runner.calls.length, 2);
    runner.outcomes = {};
    assert.equal((await apply(true)).status, "waiting");
    await service.idle();
    assert.equal((await apply()).status, "merged");
    assert.equal(git.calls[0].expectedTreeSha, mergedTree.treeSha);
    assert.equal(git.calls[0].expectedTargetCommit, mergedTree.targetCommit);
    assert.equal(runner.calls.length, 3);
  });

  await assertContractCase("P10CHECKS-01/FR-GIT-001: a move before intent or during publication invalidates proof even when the combined tree repeats", async () => {
    for (const during of ["intent", "publication"]) {
      const { service, runner, git, apply, prepare } = settlement();
      git.snapshot.targetCommit = sha("d");
      await save(service, { commands: [tests], holdMerge: true });
      await prepare();
      await service.idle();
      assert.equal(runner.calls[0].merge.targetCommit, sha("d"));
      if (during === "intent") {
        const context = git.context;
        let reads = 0;
        git.context = async () => {
          if (++reads === 2) git.snapshot.targetCommit = sha("1");
          return context();
        };
      } else git.beforeMerge = async () => { git.snapshot.targetCommit = sha("1"); };
      assert.equal((await apply()).status, "waiting", during);
      assert.equal(git.calls.length, during === "intent" ? 0 : 1);
      assert.equal(git.snapshot.containsCandidate, false);
      await service.idle();
      assert.equal(runner.calls[1].merge.targetCommit, sha("1"));
      assert.equal(runner.calls[1].merge.treeSha, runner.calls[0].merge.treeSha);
      assert.equal((await apply()).status, "merged", "settlement may continue after the fresh checks");
      assert.equal(git.calls.at(-1).expectedTargetCommit, sha("1"));
    }
  });

  await assertContractCase("P10CHECKS-01/FR-GIT-001: a move during preview re-observes once and does not reuse the previous head's pass", async () => {
    const { service, runner, git, previews, apply } = settlement();
    git.snapshot.targetCommit = sha("d");
    await save(service, { commands: [tests], holdMerge: true });
    git.beforePreview = () => {
      git.beforePreview = undefined;
      git.snapshot.targetCommit = sha("1");
      throw new Error("PROJECT_GIT_MERGE_TARGET_CHANGED");
    };
    assert.equal((await apply()).status, "waiting");
    await service.idle();
    assert.deepEqual(previews, [sha("d"), sha("1")]);
    assert.equal(runner.calls[0].merge.targetCommit, sha("1"));
    git.beforePreview = () => { git.snapshot.targetCommit = sha("2"); };
    assert.equal((await apply()).status, "waiting", "a silent move while calculating the previous preview is caught before writing");
    assert.equal(git.calls.length, 0);
    await service.idle();
    assert.equal(runner.calls[1].merge.targetCommit, sha("2"));
    assert.equal((await apply()).status, "merged");
    assert.equal(git.calls[0].expectedTargetCommit, sha("2"));
  });

  await assertContractCase("P10CHECKS-01/FR-GIT-001: the latest check list runs after a head move mid-check, without overlapping or reusing stale evidence", async () => {
    const { service, runner, git, apply, prepare } = settlement();
    const held = Promise.withResolvers();
    runner.beforeRun = () => held.promise;
    git.snapshot.targetCommit = sha("d");
    await save(service, { commands: [tests], holdMerge: true });
    await prepare();
    git.snapshot.targetCommit = sha("1");
    assert.equal((await apply()).status, "waiting");
    assert.equal(runner.calls.length, 1);
    held.resolve();
    await service.idle();
    assert.equal((await apply()).status, "waiting");
    await service.idle();
    await save(service, { commands: [lint], holdMerge: true }, 1);
    assert.equal((await apply()).status, "waiting");
    await service.idle();
    assert.deepEqual(runner.calls.map(({ merge, commands }) => [merge.targetCommit, commands[0].name]),
      [[sha("d"), "Tests"], [sha("1"), "Tests"], [sha("1"), "Lint"]]);
    assert.equal((await apply()).status, "merged");
  });

  await assertContractCase("P10CHECKS-01/FR-GIT-001: a moved target queues only the latest advisory check without holding the merge", async () => {
    for (const [change, patch, followUp] of [
      ["unchanged", undefined, true],
      ["engineering only", { engineering: { ...DEFAULT_ENGINEERING_STANDARDS, enabled: false } }, true],
      ["disabled", { commands: [] }, false],
      ["replaced command", { commands: [{ ...tests, command: "npm run test:unit" }] }, false],
      ["changed timeout", { timeoutMinutes: 15 }, false],
      ["now holds the merge", { holdMerge: true }, false],
    ]) {
      const { service, runner, git, prepare, apply } = settlement();
      const saved = await save(service, { commands: [tests], holdMerge: false });
      const held = Promise.withResolvers();
      runner.beforeRun = () => held.promise;
      try {
        await prepare();
        git.snapshot.targetCommit = sha("d");
        await prepare();
        git.snapshot.targetCommit = sha("1");
        assert.equal((await apply()).status, "merged");
        assert.equal(git.calls[0].expectedTargetCommit, sha("1"));
        assert.equal(runner.calls.length, 1, "only one command owns the check folder");
        if (patch) await save(service, { ...saved.settings, ...patch }, saved.version);
      } finally {
        held.resolve();
        await service.idle();
      }
      assert.equal(runner.calls.length, followUp ? 2 : 1, change);
      if (followUp) {
        assert.equal(runner.calls[1].merge.targetCommit, sha("1"));
        const latest = await service.read("project", "candidate:one");
        assert.equal(latest.merge.treeSha, git.calls[0].expectedTreeSha);
        assert.equal(latest.merge.targetCommit, sha("1"));
        assert.equal(latest.phase, "completed");
        const gate = await service.gate("project", "candidate:one", { rerun: true, preview: async () => latest.merge });
        assert.equal(gate.status, "pass");
        await service.idle();
        assert.equal(runner.calls.length, 2, "the queued result remains reusable");
      }
    }
  });

  await assertContractCase("P10CHECKS-01/FR-GIT-001: preview conflicts retain the exact files and target without checks, a writer or automatic replay", async () => {
    const { service, runner, git, candidate, previews, apply } = settlement();
    await save(service, { commands: [tests], holdMerge: true });
    git.snapshot.targetCommit = sha("d");
    git.conflict = { targetRef: git.snapshot.targetRef, targetCommit: sha("d"), candidateCommit: candidate.commitSha,
      conflictingPaths: ["src/app.ts"] };
    assert.deepEqual((await apply()).mergeConflict, git.conflict);
    assert.equal((await apply()).reasonCode, "PROJECT_GIT_MERGE_CONFLICT");
    assert.deepEqual(previews, [sha("d")]);
    assert.equal(git.calls.length, 0);
    assert.equal(runner.calls.length, 0);
    git.conflict = undefined;
    git.snapshot.targetCommit = sha("1");
    assert.equal((await apply(true)).status, "waiting", "the Agent explicitly retries the resolved conflict");
    await service.idle();
    assert.equal((await apply(true, true)).status, "merged", "the same acceptance continues once checks finish");
    assert.equal(git.calls[0].expectedTargetCommit, sha("1"));
    assert.equal(runner.calls.length, 1);
  });

  await assertContractCase("P10CHECKS-01/FR-GIT-001: equivalent results reuse checks, disabled and integrated ones do no work and advisory checks stay advisory", async () => {
    const same = settlement();
    await save(same.service, { commands: [tests], holdMerge: true });
    await same.prepare(); await same.service.idle();
    same.git.snapshot.targetCommit = sha("d");
    same.git.tree = same.candidate.treeSha;
    assert.equal((await same.apply()).status, "merged");
    assert.equal(same.runner.calls.length, 1);
    assert.equal(same.git.calls[0].expectedTreeSha, same.candidate.treeSha);
    assert.equal(same.git.calls[0].expectedTargetCommit, sha("d"));
    for (const integrated of [true, false]) {
      const idle = settlement();
      if (integrated) await save(idle.service, { commands: [tests], holdMerge: true });
      idle.git.snapshot.containsCandidate = integrated;
      idle.git.snapshot.targetCommit = sha("d");
      await idle.prepare();
      assert.equal((await idle.apply()).status, "merged");
      assert.deepEqual(idle.previews, []);
      assert.equal(idle.runner.calls.length, 0);
    }
    const advisory = settlement();
    advisory.git.snapshot.targetCommit = sha("d");
    await save(advisory.service, { commands: [tests], holdMerge: false });
    advisory.runner.outcomes = { Tests: "failed" };
    assert.equal((await advisory.apply()).status, "merged");
    await advisory.service.idle();
    assert.equal(advisory.runner.calls[0].merge.targetCommit, sha("d"));
    assert.equal((await advisory.service.read("project", "candidate:one")).passed, false);
  });

  await assertContractCase("P10CHECKS-01/ADR-344/FR-GIT-001: a result merges only after its held checks pass, and a failure names what failed", async () => {
    const context = { projectRevision: 1, candidate: { candidateId: "candidate:one", projectId: "project", repositoryId: "repository",
      repositoryGeneration: 1, agentId: "agent", workItemId: "task:one", branch: "orchestra/work", baseCommit: sha("a"), commitSha: sha("b") },
      targetRef: "refs/heads/main", targetCommit: sha("a"), containsCandidate: false };
    const build = (git, checks) => {
      let sequence = 0;
      const merges = new CandidateMergeService({ tenantId: "tenant", actor: { kind: "service", id: "orchestra-sidecar" }, events: new FakeEventStore(),
        now: () => "2026-10-03T12:00:00.000Z", createId: () => "merge-" + ++sequence, digest, context: git.context, merge: git.merge });
      return new TaskResultMergeService({ candidate: async () => ({ baseCommit: sha("a"), commitSha: sha("b"), changedPaths: ["src/app.ts"] }),
        merges, checks });
    };
    const task = { id: "task:one", projectId: "project", submissions: [{ artifactRefs: ["artifact:git-candidate:candidate:one"] }] };
    const passing = fixture(), git = new FakeCandidateMergeGit(context), results = build(git, passing.service);
    await save(passing.service, { commands: [tests], holdMerge: true });
    await results.prepare(task);
    assert.equal(passing.runner.calls.length, 1, "checks start at submission, before any merge");
    assert.equal(git.calls.length, 0);
    await passing.service.idle();
    assert.equal((await results.merge(task, { retryBlocked: false })).status, "merged");
    assert.equal(git.calls.length, 1);
    assert.equal(passing.runner.calls.length, 1);

    const failing = fixture(), blockedGit = new FakeCandidateMergeGit(context), blocked = build(blockedGit, failing.service);
    failing.runner.outcomes = { Tests: "failed" };
    await save(failing.service, { commands: [tests], holdMerge: true });
    assert.deepEqual(await blocked.merge(task, { retryBlocked: false }), { status: "waiting", candidateId: "candidate:one" });
    await failing.service.idle();
    const outcome = await blocked.merge(task, { retryBlocked: false });
    assert.equal(outcome.status, "blocked");
    assert.equal(outcome.reasonCode, "PROJECT_CHECKS_FAILED");
    assert.match(outcome.detail, /^Check "Tests" \(npm test\) failed with exit code 1\. Output ends:\nTests failed: expected 2, got 3/u);
    assert.equal(blockedGit.calls.length, 0, "a held result never merges");

    // Changes already in the branch need no checks.
    const arrived = fixture(), arrivedGit = new FakeCandidateMergeGit({ ...context, containsCandidate: true });
    await save(arrived.service, { commands: [tests], holdMerge: true });
    assert.equal((await build(arrivedGit, arrived.service).merge(task, { retryBlocked: false })).status, "merged");
    assert.equal(arrived.runner.calls.length, 0);
  });
}
