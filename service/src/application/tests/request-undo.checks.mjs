// Verifies the human's undo of a request: durable intent, one outcome per request, refusals and one announcement.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { RequestUndoService, REQUEST_UNDO_AGGREGATE_TYPE } from "../../../dist/application/index.js";
import { FakeEventStore, FakeRequestUndoGit } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Produce a valid fixture Git object ID. */
const sha = (letter) => letter.repeat(40);
/** Hash ledger identities and fingerprints. */
const digest = (value) => createHash("sha256").update(value).digest("hex");
const context = { title: "Add login", activeTaskIds: [], repositoryId: "repository", repositoryGeneration: 1,
  candidates: [{ candidateId: "candidate:one", commitSha: sha("b") }, { candidateId: "candidate:two", commitSha: sha("c") }],
  targetRef: "refs/heads/main", targetCommit: sha("d") };

/** Build the service around a scripted Git boundary, an in-memory ledger and recorded announcements. */
function fixture(git = new FakeRequestUndoGit(context), events = new FakeEventStore()) {
  let sequence = 0;
  const announcements = [];
  const dependencies = { tenantId: "tenant", actor: { kind: "human", id: "owner" }, events, now: () => "2026-10-03T12:00:00.000Z",
    createId: () => "id-" + ++sequence, digest, context: git.context, taskContext: git.taskContext, revert: git.revert,
    announce: async (record, wake) => { announcements.push({ record: structuredClone(record), wake }); } };
  return { git, events, announcements, dependencies, service: new RequestUndoService(dependencies) };
}

/** Every undo snapshot recorded for the project, oldest first. */
async function recorded(events) {
  return (await events.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events
    .filter((event) => event.aggregate.type === REQUEST_UNDO_AGGREGATE_TYPE).map((event) => event.payload.snapshot);
}

/** Run the request undo contracts. */
export async function verifyContract() {
  await assertContractCase("P10UNDO-01/ADR-343/FR-GIT-001: the undo records its intent before Git, runs once per request and is announced once", async () => {
    const { git, events, announcements, service } = fixture();
    assert.deepEqual(await service.read("project", "request:one"), { requestId: "request:one", status: "ready" });
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    git.beforeRevert = async () => { started.resolve(); await gate.promise; };
    const first = service.undo("project", "request:one"), second = service.undo("project", "request:one");
    assert.equal(first, second, "concurrent clicks share one undo");
    await started.promise;
    assert.equal((await service.read("project", "request:one")).status, "undoing");
    assert.deepEqual([...service.undoing("project")], ["request:one"]);
    assert.deepEqual([...service.undoing("other")], []);
    const intent = await recorded(events);
    assert.equal(intent.length, 1, "the intent is durable before Git changes anything");
    assert.equal(intent[0].phase, "pending");
    assert.deepEqual(intent[0].operation.candidates, context.candidates);
    assert.equal(intent[0].operation.expectedTargetCommit, sha("d"));
    assert.equal(intent[0].operation.title, "Add login");
    const feed = (await events.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events;
    assert.deepEqual(feed[0].actor, { kind: "human", id: "owner" }, "the undo is the human's own act");
    gate.resolve();
    assert.deepEqual(await first, { requestId: "request:one", status: "undone", commitSha: sha("e") });
    assert.equal(announcements.length, 1);
    assert.equal(announcements[0].wake, true, "the human's message wakes the Agent once");
    assert.equal(announcements[0].record.commitSha, sha("e"));
    assert.deepEqual(announcements[0].record.revertedCommits, [sha("b"), sha("c")]);
    assert.deepEqual((await recorded(events)).map(({ phase, announced }) => [phase, announced === true]),
      [["pending", false], ["completed", false], ["completed", true]]);
    assert.deepEqual(await service.undo("project", "request:one"), { requestId: "request:one", status: "undone", commitSha: sha("e") });
    assert.equal(git.calls.length, 1, "a request is undone once");
    assert.equal(announcements.length, 1, "and announced once");
    assert.deepEqual([...service.undoing("project")], []);
    assert.equal(await service.reconcile("project", (await events.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events), 0);
  });

  await assertContractCase("P10UNDO-01/ADR-343: the undo waits for the request's Tasks, needs a merged result and refuses without recording", async () => {
    const active = fixture(new FakeRequestUndoGit({ ...context, activeTaskIds: ["task:two"] }));
    await assert.rejects(active.service.undo("project", "request:one"), (error) => error.orchestraReasonCode === "REQUEST_UNDO_TASKS_ACTIVE" && error.statusCode === 409);
    const none = fixture(new FakeRequestUndoGit({ ...context, candidates: [] }));
    await assert.rejects(none.service.undo("project", "request:one"), (error) => error.orchestraReasonCode === "REQUEST_UNDO_NOTHING_MERGED");
    assert.equal(active.git.calls.length + none.git.calls.length, 0);
    assert.deepEqual([...await recorded(active.events), ...await recorded(none.events)], [], "a refused undo leaves no record");

    // A Task of the request restarts while the undo waits for Git: the recheck refuses before any change.
    const restarted = fixture();
    restarted.git.beforeRevert = async () => { restarted.git.snapshot = { ...restarted.git.snapshot, activeTaskIds: ["task:one"] }; };
    assert.deepEqual(await restarted.service.undo("project", "request:one"),
      { requestId: "request:one", status: "blocked", reasonCode: "REQUEST_UNDO_TASKS_ACTIVE" });
    assert.equal(restarted.announcements.length, 0);
    restarted.git.beforeRevert = undefined;
    restarted.git.snapshot = { ...restarted.git.snapshot, activeTaskIds: [], targetCommit: sha("f") };
    assert.equal((await restarted.service.undo("project", "request:one")).status, "undone");
    assert.notEqual(restarted.git.calls[1].operationId, restarted.git.calls[0].operationId, "a refused undo starts afresh on the next click");
    assert.equal(restarted.git.calls[1].expectedTargetCommit, sha("f"), "from the project branch as it is then");

    // A changed repository contract is caught by the recheck as well.
    const rebound = fixture();
    rebound.git.beforeRevert = async () => { rebound.git.snapshot = { ...rebound.git.snapshot, repositoryGeneration: 2 }; };
    assert.equal((await rebound.service.undo("project", "request:one")).reasonCode, "PROJECT_GIT_UNDO_CONTRACT_CHANGED");
  });

  await assertContractCase("P10UNDO-01/ADR-343/NFR-REL-001: Git refusals block safely, uncertain outcomes keep the same operation", async () => {
    // A refusal known to come before any change blocks with its reason; the next click is a fresh operation.
    const conflict = fixture();
    conflict.git.fail = "PROJECT_GIT_UNDO_CONFLICT";
    assert.deepEqual(await conflict.service.undo("project", "request:one"),
      { requestId: "request:one", status: "blocked", reasonCode: "PROJECT_GIT_UNDO_CONFLICT" });
    assert.deepEqual(await conflict.service.read("project", "request:one"),
      { requestId: "request:one", status: "blocked", reasonCode: "PROJECT_GIT_UNDO_CONFLICT" });
    conflict.git.fail = undefined;
    assert.equal((await conflict.service.undo("project", "request:one")).status, "undone");
    assert.notEqual(conflict.git.calls[0].operationId, conflict.git.calls[1].operationId);

    // A moved branch is a conflict receipt: blocked, and the next click observes the branch again.
    const moved = fixture();
    moved.git.conflict = sha("9");
    assert.equal((await moved.service.undo("project", "request:one")).reasonCode, "PROJECT_GIT_UNDO_TARGET_CHANGED");

    // An unknown failure may have changed something: the record stays pending and a retry reuses the exact operation.
    const uncertain = fixture();
    uncertain.git.fail = "fatal: could not write C:\\Users\\owner\\project";
    assert.deepEqual(await uncertain.service.undo("project", "request:one"),
      { requestId: "request:one", status: "blocked", reasonCode: "PROJECT_GIT_UNDO_UNCERTAIN" });
    const pending = (await recorded(uncertain.events)).at(-1);
    assert.equal(pending.phase, "pending");
    assert.equal(JSON.stringify(pending).includes("Users"), false, "command output and paths never reach the record");
    uncertain.git.fail = undefined;
    assert.equal((await uncertain.service.undo("project", "request:one")).status, "undone");
    assert.deepEqual(uncertain.git.calls[1], uncertain.git.calls[0], "the retry completes the same undo");

    // Git succeeds but the outcome is lost: a restart shows an interruption and the next click completes the same undo.
    const lost = fixture();
    const append = lost.events.append.bind(lost.events);
    let crash = true;
    lost.events.append = async (request) => {
      if (crash && request.event.payload.snapshot.phase === "completed") { crash = false; throw new Error("RECEIPT_CRASH"); }
      return append(request);
    };
    await assert.rejects(lost.service.undo("project", "request:one"), /RECEIPT_CRASH/u);
    const restarted = new RequestUndoService(lost.dependencies);
    assert.deepEqual(await restarted.read("project", "request:one"),
      { requestId: "request:one", status: "blocked", reasonCode: "PROJECT_GIT_UNDO_INTERRUPTED" });
    assert.equal((await restarted.undo("project", "request:one")).status, "undone");
    assert.deepEqual(lost.git.calls[1], lost.git.calls[0], "the interrupted operation keeps its identity");
  });

  await assertContractCase("P10UNDO-01/ADR-343: a failed announcement leaves the undo in place and startup announces it once without waking", async () => {
    const { events, announcements, dependencies } = fixture();
    let refuse = true;
    const announce = dependencies.announce;
    dependencies.announce = async (record, wake) => {
      if (refuse) { refuse = false; throw new Error("PROJECT_ROOM_MISSING"); }
      return announce(record, wake);
    };
    const service = new RequestUndoService(dependencies);
    assert.equal((await service.undo("project", "request:one")).status, "undone", "the undo stands even when its message fails");
    assert.equal(announcements.length, 0);
    const feed = async () => (await events.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events;
    assert.equal(await new RequestUndoService(dependencies).reconcile("other", await feed()), 0);
    assert.equal(await new RequestUndoService(dependencies).reconcile("project", await feed()), 1);
    assert.equal(announcements.length, 1);
    assert.equal(announcements[0].wake, false, "startup records the message; durable attention wakes the Agent");
    assert.equal(await new RequestUndoService(dependencies).reconcile("project", await feed()), 0);
    assert.equal(announcements.length, 1);
  });

  await assertContractCase("FR-GIT-001: a Task undo preview is read-only and expires with its Git selection", async () => {
    const { dependencies, events } = fixture();
    let current = context;
    const service = new RequestUndoService({ ...dependencies, taskContext: async () => current,
      preview: async operation => { assert.equal(operation.expectedTargetCommit, context.targetCommit); return ["a.ts"]; } });
    const preview = await service.previewTask("project", "task:one");
    assert.deepEqual(preview.files, ["a.ts"]);
    assert.deepEqual(await recorded(events), []);
    for (const changed of [{ targetCommit: sha("e") }, { candidates: context.candidates.slice(1) }]) {
      current = { ...context, ...changed };
      await assert.rejects(service.undoTask("project", "task:one", undefined, preview.previewKey),
        { orchestraReasonCode: "PROJECT_GIT_UNDO_TARGET_CHANGED" });
      assert.deepEqual(await recorded(events), []);
    }
    current = context;
    assert.equal((await service.undoTask("project", "task:one", undefined, preview.previewKey)).status, "undone");
  });

  await assertContractCase("ADR-497/FR-GIT-001: a Task's undo and a go-back each run once, record their scope and leave the request's undo alone", async () => {
    const git = new FakeRequestUndoGit(context);
    git.taskSnapshot = { ...context, title: "Build the login form", candidates: [context.candidates[1]] };
    const { events, announcements, service } = fixture(git);
    assert.deepEqual(await service.readTask("project", "task:one"), { workItemId: "task:one", status: "ready" });
    const first = service.undoTask("project", "task:one", "candidate:one"), second = service.undoTask("project", "task:one", "candidate:one");
    assert.deepEqual([...service.undoingTasks("project")], ["task:one"]);
    assert.deepEqual([...service.undoing("project")], [], "a Task's undo is not the request's");
    assert.deepEqual(await first, await second, "concurrent clicks share one go-back");
    assert.deepEqual(await first, { workItemId: "task:one", keepCandidateId: "candidate:one", status: "undone", commitSha: sha("e") });
    assert.deepEqual(git.taskCalls[0], ["task:one", "candidate:one"], "the kept result reaches the Task's context");
    const [intent] = await recorded(events);
    assert.equal(intent.workItemId, "task:one");
    assert.equal(intent.keepCandidateId, "candidate:one");
    assert.equal(intent.requestId, undefined, "a Task's record names no request, so the request's cards never read it as theirs");
    assert.deepEqual(intent.operation.candidates, [context.candidates[1]], "only the later result is reversed");
    assert.equal(intent.operation.title, "Build the login form");
    assert.equal(announcements.at(-1).record.keepCandidateId, "candidate:one");
    assert.deepEqual(await service.readTask("project", "task:one", "candidate:one"),
      { workItemId: "task:one", keepCandidateId: "candidate:one", status: "undone", commitSha: sha("e") });
    assert.deepEqual(await service.readTask("project", "task:one"), { workItemId: "task:one", status: "ready" },
      "undoing the whole Task is its own record");
    assert.deepEqual(await service.read("project", "request:one"), { requestId: "request:one", status: "ready" });

    git.taskSnapshot = { ...git.taskSnapshot, activeTaskIds: ["task:one"] };
    await assert.rejects(service.undoTask("project", "task:one"), { orchestraReasonCode: "REQUEST_UNDO_TASKS_ACTIVE" },
      "a Task still working is never undone");
    git.taskSnapshot = { ...git.taskSnapshot, activeTaskIds: [], candidates: [] };
    await assert.rejects(service.undoTask("project", "task:one"), { orchestraReasonCode: "REQUEST_UNDO_NOTHING_MERGED" });
    assert.equal((await recorded(events)).filter((record) => record.workItemId === "task:one" && record.keepCandidateId === undefined).length, 0,
      "a refused undo records nothing");
    assert.equal(await service.reconcile("project", (await events.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 100 })).events), 0,
      "an announced go-back is not announced again");
  });

  await assertContractCase("ADR-497: an undo whose results another undo reversed meanwhile stops before Git and starts afresh next time", async () => {
    const git = new FakeRequestUndoGit(context);
    git.taskSnapshot = { ...context, candidates: [...context.candidates] };
    const { events, service } = fixture(git);
    git.beforeRevert = async () => { git.taskSnapshot = { ...git.taskSnapshot, candidates: [context.candidates[0]] }; };
    assert.deepEqual(await service.undoTask("project", "task:one"),
      { workItemId: "task:one", status: "blocked", reasonCode: "PROJECT_GIT_UNDO_TARGET_CHANGED" });
    assert.equal((await recorded(events)).at(-1).phase, "blocked", "known to stop before any change");
    git.beforeRevert = undefined;
    const retried = await service.undoTask("project", "task:one");
    assert.equal(retried.status, "undone");
    assert.deepEqual(git.calls.at(-1).candidates, [context.candidates[0]], "the next click undoes what is left");
    const unavailable = fixture(new FakeRequestUndoGit(context));
    const { taskContext: _omit, ...withoutTasks } = unavailable.dependencies;
    await assert.rejects(new RequestUndoService(withoutTasks).undoTask("project", "task:one"), { orchestraReasonCode: "PROJECT_GIT_UNDO_UNAVAILABLE" });
  });
}
