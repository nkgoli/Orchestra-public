/** Checks research run persistence and views (ADR-354): idempotent steps and controls, limits that pause, journal pages, cards, the Task summary and the executor gate. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  RESEARCH_RUN_PAUSED,
  ResearchRunService,
  researchJournalPageView,
  researchRunCard,
  researchRunCards,
  researchRunGate,
  researchTaskContext,
  withResearchRuns,
} from "../../../dist/application/index.js";
import { ResearchRunError, latestResearchRuns, parseResearchStep } from "../../../dist/domain/index.js";
import { ExecutionFailureError } from "../../../dist/ports/index.js";
import { FakeEventStore, FakeResearchRunFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const START = Date.parse("2026-10-05T09:00:00.000Z");
const owner = { actor: { kind: "agent", id: "researcher.sub-1a2b", agentAttemptId: "attempt:1" }, correlationId: "correlation:research", classification: ["internal"] };
const human = { actor: { kind: "user", id: "local-user" }, correlationId: "correlation:human", classification: ["internal"] };

/** Asserts a typed research rejection. */
async function rejects(promise, code) {
  await assert.rejects(promise, (error) => error instanceof ResearchRunError && error.code === code, code);
}

/** A service over a fresh store with a clock the test moves, in minutes since the start. */
function fixture(events = new FakeEventStore()) {
  const clock = { minutes: 0 };
  let id = 0;
  return {
    events, clock,
    service: new ResearchRunService({ events, clock: { now: () => new Date(START + clock.minutes * 60_000).toISOString() },
      eventIds: { nextId: () => `event:research:${id += 1}` }, digest: (value) => createHash("sha256").update(value).digest("hex") }),
  };
}

/** Verifies the research run service and its views. */
export async function verifyContract() {
  const fixtures = new FakeResearchRunFactory();
  const scope = { tenantId: "tenant-1", projectId: "project-1", taskId: "task:research" };
  const record = (service, step, key) => service.record(scope, { step: parseResearchStep(step), idempotencyKey: key }, owner);

  await assertContractCase("ADR-354: a run starts once, and a retried step returns the entry it recorded", async () => {
    const { service, clock } = fixture();
    await rejects(record(service, fixtures.sourcesSteps()[0], "step-1"), "RESEARCH_RUN_NOT_FOUND");
    const started = await service.ensureStarted(scope, fixtures.specification(), owner);
    assert.deepEqual(await service.ensureStarted(scope, fixtures.specification({ maxMinutes: 30 }), owner), started);
    assert.equal(started.maxMinutes, 60);
    clock.minutes = 1;
    const first = await record(service, fixtures.sourcesSteps()[0], "step-1");
    assert.deepEqual([first.status, first.entry.step, first.entry.kind, first.state.briefVersion], ["appended", 2, "brief", 1]);
    const again = await record(service, fixtures.sourcesSteps()[0], "step-1");
    assert.deepEqual([again.status, again.entry, again.state.version], ["deduplicated", first.entry, 2]);
    await rejects(record(service, fixtures.sourcesSteps()[1], "step-1"), "RESEARCH_IDEMPOTENCY_CONFLICT");
    assert.equal((await service.read(scope)).version, 2);
  });

  await assertContractCase("ADR-354: past the time limit a step is kept and then pauses the run; an attempt past a limit is refused and pauses it", async () => {
    const { service, clock } = fixture();
    await service.ensureStarted(scope, fixtures.specification({ method: "experiments", maxMinutes: 10, maxAttempts: 1 }), owner);
    const steps = fixtures.experimentSteps();
    clock.minutes = 1; await record(service, steps[0], "brief");
    clock.minutes = 2; await record(service, steps[1], "evaluator");
    clock.minutes = 3; await record(service, steps[2], "baseline");
    clock.minutes = 4; await record(service, steps[3], "baseline-result");
    clock.minutes = 5;
    await rejects(record(service, steps[4], "candidate"), "RESEARCH_ATTEMPT_LIMIT_REACHED");
    let state = await service.read(scope);
    assert.deepEqual([state.status, state.pauseReason, state.attempts], ["paused", "attemptLimit", 1]);
    await rejects(record(service, steps[10], "note"), "RESEARCH_RUN_PAUSED");
    // The human raises the limit; time keeps counting from where it paused.
    clock.minutes = 30;
    await service.control(scope, { action: "resume", maxAttempts: 5, idempotencyKey: "resume-1" }, human);
    clock.minutes = 37;
    const late = await record(service, { kind: "note", noteKind: "decision", text: "Keep the buffer change." }, "late-note");
    assert.deepEqual([late.status, late.entry.kind, late.pausedAt, late.state.status, late.state.pauseReason], ["appended", "note", "timeLimit", "paused", "timeLimit"]);
    state = await service.read(scope);
    assert.equal(state.activeMs, 12 * 60_000);
    assert.equal(await service.pauseAtTimeLimit(scope), undefined, "a paused run is not paused again");
  });

  await assertContractCase("ADR-354: the sweep pauses a running run at its time limit, once", async () => {
    const { service, clock } = fixture();
    await service.ensureStarted(scope, fixtures.specification({ maxMinutes: 5 }), owner);
    clock.minutes = 4;
    assert.equal(await service.pauseAtTimeLimit(scope), undefined);
    clock.minutes = 5;
    const paused = await service.pauseAtTimeLimit(scope);
    assert.deepEqual([paused.status, paused.pauseReason, paused.version], ["paused", "timeLimit", 2]);
    assert.equal(await service.pauseAtTimeLimit(scope), undefined);
    assert.equal(await service.pauseAtTimeLimit({ ...scope, taskId: "task:none" }), undefined);
  });

  await assertContractCase("ADR-354: the human's controls are keyed; a retried control returns its result and a reused key is refused", async () => {
    const { service, clock } = fixture();
    await service.ensureStarted(scope, fixtures.specification(), owner);
    clock.minutes = 2;
    const paused = await service.control(scope, { action: "pause", idempotencyKey: "pause-1" }, human);
    assert.deepEqual([paused.status, paused.state.status, paused.state.pauseReason], ["appended", "paused", "human"]);
    assert.equal((await service.control(scope, { action: "pause", idempotencyKey: "pause-1" }, human)).status, "deduplicated");
    await rejects(service.control(scope, { action: "finish", idempotencyKey: "pause-1" }, human), "RESEARCH_IDEMPOTENCY_CONFLICT");
    await rejects(service.control(scope, { action: "pause", idempotencyKey: "pause-2" }, human), "RESEARCH_RUN_NOT_RUNNING");
    const finishing = await service.control(scope, { action: "finish", idempotencyKey: "finish-1" }, human);
    assert.deepEqual([finishing.state.status, finishing.state.finishRequested], ["running", true]);
    const stopped = await service.control(scope, { action: "stop", idempotencyKey: "stop-1" }, human);
    assert.equal(stopped.state.status, "stopped");
    await rejects(service.control(scope, { action: "resume", idempotencyKey: "resume-1" }, human), "RESEARCH_RUN_NOT_PAUSED");
    await rejects(service.control({ ...scope, taskId: "task:none" }, { action: "pause", idempotencyKey: "pause-x" }, human), "RESEARCH_RUN_NOT_FOUND");
  });

  await assertContractCase("ADR-354: the journal pages oldest first with a cursor, and the newest entries come with the run", async () => {
    const { service, clock, events } = fixture();
    await service.ensureStarted(scope, fixtures.specification(), owner);
    for (const [index, step] of fixtures.sourcesSteps().entries()) { clock.minutes = index + 1; await record(service, step, `source-${index}`); }
    const first = await service.page(scope, 0, 4);
    assert.deepEqual([first.entries.map(({ step }) => step), first.nextAfter], [[1, 2, 3, 4], 4]);
    const last = await service.page(scope, 8, 4);
    assert.deepEqual([last.entries.map(({ step }) => step), last.nextAfter], [[9], undefined]);
    assert.deepEqual((await service.page(scope, 9, 4)).entries, []);
    await rejects(service.page(scope, -1, 4), "RESEARCH_JOURNAL_PAGE_INVALID");
    assert.equal(await service.page({ ...scope, taskId: "task:none" }), undefined);
    const recent = await service.recent(scope, 3);
    assert.deepEqual(recent.entries.map(({ step }) => step), [7, 8, 9]);
    assert.equal(recent.state.version, 9);
    // The page the app reads names who recorded each entry, never their identities.
    const view = researchJournalPageView(scope.taskId, first);
    assert.deepEqual(view.entries.map(({ by, kind }) => [by, kind]), [["agent", "control"], ["agent", "brief"], ["agent", "question"], ["agent", "question"]]);
    assert.deepEqual([view.total, view.brief.version, view.questions.length, view.nextAfter], [9, 1, 2, 4]);
    // Each Task's latest run is found in the project feed.
    const runs = latestResearchRuns((await events.readProjectFeed({ tenantId: "tenant-1", projectId: "project-1", limit: 100 })).events, "project-1");
    assert.equal(runs.get(scope.taskId).version, 9);
  });

  await assertContractCase("ADR-354: a card shows where a run stands, stops its clock when the Task stops running, and offers only fitting controls", async () => {
    const { service, clock } = fixture();
    const specification = fixtures.specification({ method: "experiments" });
    await service.ensureStarted(scope, specification, owner);
    for (const [index, step] of fixtures.experimentSteps().slice(0, 6).entries()) { clock.minutes = index + 1; await record(service, step, `experiment-${index}`); }
    const run = await service.read(scope);
    const task = { id: scope.taskId, version: 3, title: "Parser speed", state: "IN_PROGRESS", research: specification, sourceMessageId: "message:1",
      owner: { id: "researcher.sub-1a2b", label: "Researcher" } };
    const running = researchRunCard(task, run, new Date(START + 12 * 60_000).toISOString());
    assert.deepEqual([running.status, running.attempts, running.minutes, running.steps], ["running", { used: 2, limit: 20 }, { used: 12, limit: 60 }, 7]);
    assert.deepEqual(running.best, { metric: "throughput", direction: "higher", units: "MB/s", value: 46, baseline: 41, attempt: 6, revision: "b2c3d4e" });
    assert.match(running.currentAction, /^Result of #6: 46 MB\/s — improved/u);
    assert.deepEqual(running.controls, { pause: true, resume: false, finish: true, stop: true });
    assert.deepEqual(researchRunCard(task, undefined, new Date(START).toISOString()).controls, { pause: false, resume: false, finish: false, stop: true });
    assert.equal(researchRunCard(task, undefined, new Date(START).toISOString()).status, "starting");
    const submitted = researchRunCard({ ...task, state: "VERIFYING" }, run, new Date(START + 90 * 60_000).toISOString(), new Date(START + 20 * 60_000).toISOString());
    assert.deepEqual([submitted.status, submitted.minutes.used, submitted.controls], ["submitted", 20, { pause: false, resume: false, finish: false, stop: false }]);
    assert.equal(researchRunCard({ ...task, state: "CLOSED" }, run, new Date(START).toISOString()).status, "done");
    assert.equal(researchRunCard({ ...task, state: "CANCELLED" }, run, new Date(START).toISOString()).status, "stopped");
    clock.minutes = 13;
    const paused = (await service.control(scope, { action: "pause", idempotencyKey: "pause-card" }, human)).state;
    assert.deepEqual([researchRunCard(task, paused, new Date(START + 80 * 60_000).toISOString()).status, researchRunCard(task, paused, new Date(START).toISOString()).pauseReason,
      researchRunCard(task, paused, new Date(START).toISOString()).minutes.used], ["paused", "human", 13]);
    assert.deepEqual(researchRunCard(task, paused, new Date(START).toISOString()).controls, { pause: false, resume: true, finish: true, stop: true });
    clock.minutes = 14;
    const finishing = (await service.control(scope, { action: "finish", idempotencyKey: "finish-card" }, human)).state;
    assert.equal(researchRunCard(task, finishing, new Date(START).toISOString()).status, "finishing");
    // Cards come from the Work items that carry a run, newest first, with the owner's name.
    const items = [
      { id: "task:plain", version: 1, level: "task", title: "Plain", state: "IN_PROGRESS", assignedTo: null, executionContract: { action: "work" } },
      { id: scope.taskId, version: 3, level: "task", title: "Parser speed", state: "IN_PROGRESS", assignedTo: { kind: "agent", id: "researcher.sub-1a2b" },
        executionContract: { action: "work", research: specification, humanDirection: { actorId: "local-user", sourceMessageId: "message:1" } } },
    ];
    const cards = researchRunCards(items, new Map([[scope.taskId, finishing]]), { now: new Date(START).toISOString(),
      ownerLabel: (id) => id === "researcher.sub-1a2b" ? "Researcher #1a2b" : undefined, stateSince: new Map() });
    assert.deepEqual(cards.map(({ workItemId, owner, sourceMessageId }) => [workItemId, owner.label, sourceMessageId]), [[scope.taskId, "Researcher #1a2b", "message:1"]]);
  });

  await assertContractCase("ADR-354: a Task's turn carries where its run stands, or its specification before the run starts", async () => {
    const { service, clock } = fixture();
    const specification = fixtures.specification({ method: "experiments" });
    assert.deepEqual(researchTaskContext(specification, undefined, new Date(START).toISOString()), { method: "experiments", objective: specification.objective,
      status: "running", finishRequested: false, minutes: { used: 0, limit: 60 }, attempts: { used: 0, limit: 20 }, cursor: 0, openAttempts: [], questions: [],
      counts: { findings: 0, sources: { read: 0, snippet: 0, failed: 0 }, results: { valid: 0, ineligible: 0, improved: 0 } } });
    await service.ensureStarted(scope, specification, owner);
    for (const [index, step] of fixtures.experimentSteps().slice(0, 5).entries()) { clock.minutes = index + 1; await record(service, step, `turn-${index}`); }
    const summary = researchTaskContext(specification, await service.read(scope), new Date(START + 5 * 60_000).toISOString());
    assert.deepEqual([summary.cursor, summary.minutes.used, summary.evaluator.series, summary.baseline.value, summary.openAttempts.map(({ step }) => step)],
      [6, 5, 1, 41, [6]]);
    assert.match(summary.latest, /^Attempt #6 \(candidate\)/u);
  });

  await assertContractCase("ADR-354: no automatic path starts a turn for a paused or stopped run; a Task's first turn starts its run", async () => {
    const { service, clock } = fixture();
    const calls = [];
    const executor = {
      execute: async (input) => { calls.push(["execute", input.workItemId]); return { status: "completed" }; },
      continue: async (input) => { calls.push(["continue", input.workItemId]); return { status: "completed" }; },
      recover: async (input) => { calls.push(["recover", input.workItem.id]); return undefined; },
      prepareRetry: async (input) => { calls.push(["prepareRetry", input.workItem.id]); },
      assign: async () => ({}),
    };
    const started = [];
    const gated = withResearchRuns(executor, researchRunGate(service, "tenant-1", () => owner, (coordinates) => started.push(coordinates)));
    const specification = fixtures.specification();
    const research = { workItemId: scope.taskId, projectId: "project-1", taskContext: { executionContract: { research: specification } } };
    await gated.execute(research);
    assert.deepEqual(started, [{ projectId: "project-1", taskId: scope.taskId }]);
    assert.equal((await service.read(scope)).status, "running");
    await gated.execute(research);
    assert.equal(started.length, 1, "the run starts once");
    await gated.execute({ workItemId: "task:plain", projectId: "project-1" });
    clock.minutes = 2;
    await service.control(scope, { action: "pause", idempotencyKey: "gate-pause" }, human);
    const paused = (error) => error instanceof ExecutionFailureError && error.failure.cause === RESEARCH_RUN_PAUSED && error.failure.recovery === "none";
    await assert.rejects(gated.execute(research), paused);
    const workItem = { id: scope.taskId, executionContract: { research: specification } };
    await assert.rejects(gated.continue({ projectId: "project-1", workItemId: scope.taskId, workItem }), paused);
    await assert.rejects(gated.recover({ projectId: "project-1", workItem }), paused);
    await gated.prepareRetry({ projectId: "project-1", workItem, executionStarted: true });
    await service.control(scope, { action: "resume", idempotencyKey: "gate-resume" }, human);
    await gated.continue({ projectId: "project-1", workItemId: scope.taskId, workItem });
    assert.deepEqual(calls, [["execute", scope.taskId], ["execute", scope.taskId], ["execute", "task:plain"], ["prepareRetry", scope.taskId], ["continue", scope.taskId]]);
  });
}
