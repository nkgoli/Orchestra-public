// Verifies the human's check list and each result's check run: intent before commands, merge gating and recorded outcomes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CandidateMergeService, ProjectCheckService, TaskResultMergeService, PROJECT_CHECK_RUN_AGGREGATE_TYPE } from "../../../dist/application/index.js";
import { parseProjectCheckSettings, projectChecksPassed, ProjectCheckError, EMPTY_PROJECT_CHECKS } from "../../../dist/domain/index.js";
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

/** Run the check contracts. */
export async function verifyContract() {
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
