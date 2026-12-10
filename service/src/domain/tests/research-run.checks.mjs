/** Checks research runs (ADR-354): specifications, typed steps for both methods, comparisons within an evaluator series, limits, the human's controls and replay. */

import assert from "node:assert/strict";
import {
  RESEARCH_RUN_EVENT_SCHEMA,
  ResearchRunError,
  latestResearchRuns,
  parseResearchOptions,
  parseResearchSpecification,
  parseResearchStep,
  pauseResearchRun,
  recordResearchStep,
  replayResearchRun,
  requestResearchFinish,
  researchElapsedMs,
  researchJournalEntry,
  researchRunAggregateId,
  researchRunPayload,
  researchStepSummary,
  researchTimeLimitReached,
  resumeResearchRun,
  startResearchRun,
  stopResearchRun,
  validateWorkItemExecutionContract,
} from "../../../dist/domain/index.js";
import { FakeResearchRunFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const owner = { kind: "agent", id: "researcher.sub-1a2b" };
const human = { kind: "human", id: "local-user" };
const START = Date.parse("2026-10-05T09:00:00.000Z");
const at = (minutes) => new Date(START + minutes * 60_000).toISOString();

/** Asserts a typed research rejection, and the limit it pauses at when one is named. */
function rejects(action, code, pause) {
  assert.throws(action, (error) => error instanceof ResearchRunError && error.code === code && error.pause === pause, code);
}

/** Starts a run at minute 0 and records each step a minute apart, returning every transition. */
function journal(specification, steps, minutesApart = 1) {
  const transitions = [startResearchRun({ aggregateId: researchRunAggregateId("project-1", "task:1"), tenantId: "tenant-1", projectId: "project-1",
    taskId: "task:1", specification: parseResearchSpecification(specification), actor: owner, at: at(0) })];
  steps.forEach((step, index) => transitions.push(recordResearchStep(transitions.at(-1).state,
    { step: parseResearchStep(step), actor: owner, at: at((index + 1) * minutesApart) })));
  return transitions;
}

/** Event-like records of transitions, as the event store returns them. */
const events = (transitions) => transitions.map((transition) => ({ schema: RESEARCH_RUN_EVENT_SCHEMA, aggregate: { type: "researchRun" },
  payload: JSON.parse(JSON.stringify(researchRunPayload(transition))) }));

/** Verifies the research run domain. */
export async function verifyContract() {
  const fixtures = new FakeResearchRunFactory();

  await assertContractCase("ADR-354: a specification names its method, objective and limits; anything else is refused", () => {
    assert.deepEqual(parseResearchSpecification(fixtures.specification({ objective: "  Compare caches  " })),
      { method: "sources", objective: "Compare caches", maxMinutes: 60, maxAttempts: 20 });
    assert.deepEqual(parseResearchOptions({ method: "both", maxMinutes: 5, maxAttempts: 500 }), { method: "both", maxMinutes: 5, maxAttempts: 500 });
    rejects(() => parseResearchOptions({ method: "survey", maxMinutes: 60, maxAttempts: 20 }), "RESEARCH_METHOD_INVALID");
    rejects(() => parseResearchOptions({ method: "sources", maxMinutes: 4, maxAttempts: 20 }), "RESEARCH_LIMITS_INVALID");
    rejects(() => parseResearchOptions({ method: "sources", maxMinutes: 60, maxAttempts: 501 }), "RESEARCH_LIMITS_INVALID");
    rejects(() => parseResearchSpecification({ ...fixtures.specification(), budget: 1 }), "RESEARCH_SPECIFICATION_INVALID");
    // A research run is a working Task with no room or review.
    const contract = { action: "work", artifactPolicy: "evidenceOnly", acceptanceCriteria: ["Answer it."], evidenceRequirements: ["Journal steps."],
      stopCondition: "Stop when answered.", research: fixtures.specification() };
    validateWorkItemExecutionContract(contract);
    assert.throws(() => validateWorkItemExecutionContract({ ...contract, research: { ...contract.research, maxMinutes: 0 } }), /research run is invalid/u);
    assert.throws(() => validateWorkItemExecutionContract({ ...contract, action: "verifyPreview", artifactPolicy: "projectOutput" }), /working Task/u);
  });

  await assertContractCase("ADR-354: a source research journal counts read, snippet-only and failed sources and keeps the checklist", () => {
    const transitions = journal(fixtures.specification(), fixtures.sourcesSteps());
    const state = transitions.at(-1).state;
    assert.equal(state.version, 9);
    assert.deepEqual(transitions.map(({ entry }) => entry.step), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal(transitions[0].entry.kind, "control");
    assert.equal(state.briefVersion, 1);
    assert.equal(state.findings, 2);
    assert.deepEqual(state.sources, { read: 1, snippet: 1, failed: 1 });
    assert.deepEqual(state.questions.map(({ id, status }) => [id, status]), [["write-through", "supported"], ["ttl", "unresolved"]]);
    assert.deepEqual(state.latestFinding, { step: 6, claim: transitions[5].entry.claim, standing: "inference", sources: 0 });
    assert.equal(state.latest.kind, "note");
    assert.match(state.latest.summary, /^Stopping: The remaining question/u);
    assert.equal(state.attempts, 0);
    assert.deepEqual(replayResearchRun(events(transitions)), state);
    assert.deepEqual(researchJournalEntry(events(transitions)[4]), transitions[4].entry);
  });

  await assertContractCase("ADR-354: a source's statement or a contradiction rests on a source that was read; a Sources run records no experiments", () => {
    const lead = { kind: "finding", claim: "TTL caching is the fastest.", standing: "source", sources: [{ title: "Search result", ref: "https://example.org/x", inspection: "snippet" }] };
    rejects(() => parseResearchStep(lead), "RESEARCH_SOURCE_NOT_READ");
    rejects(() => parseResearchStep({ ...lead, standing: "contradiction" }), "RESEARCH_SOURCE_NOT_READ");
    assert.equal(parseResearchStep({ ...lead, standing: "unresolved" }).standing, "unresolved");
    const [started] = journal(fixtures.specification(), []);
    rejects(() => recordResearchStep(started.state, { step: parseResearchStep(fixtures.experimentSteps()[1]), actor: owner, at: at(1) }), "RESEARCH_METHOD_MISMATCH");
    rejects(() => recordResearchStep(started.state, { step: parseResearchStep(fixtures.experimentSteps()[2]), actor: owner, at: at(1) }), "RESEARCH_METHOD_MISMATCH");
  });

  await assertContractCase("ADR-354: results compare within an evaluator series; the tolerance, a crash and a new series are never mistaken for progress", () => {
    const transitions = journal(fixtures.specification({ method: "experiments" }), fixtures.experimentSteps());
    const result = (step) => transitions[step - 1].entry;
    assert.deepEqual([result(5).comparison, result(5).value], ["baseline", 41]);
    assert.deepEqual([result(7).comparison, result(7).value], ["improved", 46]);
    assert.equal(result(9).comparison, "notImproved");
    assert.deepEqual([result(11).comparison, result(11).ineligible], ["ineligible", "outcome"]);
    assert.equal(result(7).elapsedMs, 60_000);
    // Before the new evaluator, the best was the buffer reuse, with its revision.
    assert.deepEqual(transitions[11].state.best, { attempt: 6, result: 7, value: 46, hypothesis: "Reuse the token buffer between lines", revision: "b2c3d4e" });
    assert.deepEqual(transitions[11].state.results, { valid: 3, ineligible: 1, improved: 1 });
    const state = transitions.at(-1).state;
    assert.equal(state.series, 2);
    assert.equal(state.baseline, undefined);
    assert.equal(state.best, undefined);
    assert.equal(state.attempts, 4);
    assert.deepEqual(state.open, []);
    assert.equal(researchStepSummary(result(7), transitions[5].state), "Result of #6: 46 MB/s — improved");
    assert.equal(researchStepSummary(result(11), transitions[9].state), "Result of #10: crashed — not ranked (outcome)");
    // An attempt left open across a new evaluator is not ranked against the new series.
    const open = journal(fixtures.specification({ method: "both" }), [...fixtures.experimentSteps().slice(0, 4),
      { kind: "attempt", role: "candidate", hypothesis: "Unroll the loop" }, fixtures.experimentSteps()[11]]);
    const late = recordResearchStep(open.at(-1).state, { step: parseResearchStep({ kind: "result", attempt: 6, outcome: "valid", values: [50, 50, 50],
      artifacts: ["bench/unroll.json"] }), actor: owner, at: at(7) });
    assert.deepEqual([late.entry.comparison, late.entry.ineligible, late.state.best], ["ineligible", "series", undefined]);
  });

  await assertContractCase("ADR-354: baselines come first, results answer open attempts, and a measured result names its evidence", () => {
    const steps = fixtures.experimentSteps();
    const [started] = journal(fixtures.specification({ method: "experiments" }), []);
    rejects(() => recordResearchStep(started.state, { step: parseResearchStep(steps[2]), actor: owner, at: at(1) }), "RESEARCH_EVALUATOR_REQUIRED");
    const evaluated = journal(fixtures.specification({ method: "experiments" }), steps.slice(0, 2)).at(-1).state;
    rejects(() => recordResearchStep(evaluated, { step: parseResearchStep(steps[4]), actor: owner, at: at(3) }), "RESEARCH_BASELINE_REQUIRED");
    rejects(() => recordResearchStep(evaluated, { step: parseResearchStep(steps[3]), actor: owner, at: at(3) }), "RESEARCH_ATTEMPT_NOT_OPEN");
    rejects(() => parseResearchStep({ kind: "result", attempt: 4, outcome: "valid", artifacts: ["bench/x.json"] }), "RESEARCH_RESULT_VALUES_REQUIRED");
    rejects(() => parseResearchStep({ kind: "result", attempt: 4, outcome: "valid", values: [1] }), "RESEARCH_EVALUATION_ARTIFACT_REQUIRED");
    rejects(() => parseResearchStep({ kind: "result", attempt: 4, outcome: "valid", values: [Number.NaN], artifacts: ["x"] }), "RESEARCH_RESULT_VALUE_INVALID");
    // Fewer values than the declared repeats, or a result past the per-attempt limit, is not ranked.
    const baseline = recordResearchStep(evaluated, { step: parseResearchStep(steps[2]), actor: owner, at: at(3) }).state;
    const short = recordResearchStep(baseline, { step: parseResearchStep({ ...steps[3], values: [40, 41] }), actor: owner, at: at(4) });
    assert.deepEqual([short.entry.comparison, short.entry.ineligible, short.state.baseline], ["ineligible", "repeats", undefined]);
    const overtime = recordResearchStep(baseline, { step: parseResearchStep(steps[3]), actor: owner, at: at(14) });
    assert.deepEqual([overtime.entry.comparison, overtime.entry.ineligible, overtime.entry.elapsedMs], ["ineligible", "overtime", 660_000]);
    // Lower is better when the evaluator says so.
    const latency = journal(fixtures.specification({ method: "experiments" }), [
      { kind: "evaluator", metric: "p95 latency", direction: "lower", units: "ms", command: "npm run load", evaluatorVersion: "load@2", attemptMinutes: 5, repeats: 1, tolerance: 1 },
      { kind: "attempt", role: "baseline", hypothesis: "Current service" },
      { kind: "result", attempt: 3, outcome: "valid", values: [120], artifacts: ["load/base.json"] },
      { kind: "attempt", role: "candidate", hypothesis: "Add an index" },
      { kind: "result", attempt: 5, outcome: "valid", values: [119.5], artifacts: ["load/index.json"] },
      { kind: "attempt", role: "candidate", hypothesis: "Cache the lookup" },
      { kind: "result", attempt: 7, outcome: "valid", values: [80], artifacts: ["load/cache.json"] },
    ]);
    assert.deepEqual(latency.slice(-3).filter((_, index) => index !== 1).map(({ entry }) => entry.comparison), ["notImproved", "improved"]);
    assert.equal(latency.at(-1).state.best.value, 80);
  });

  await assertContractCase("ADR-354: the first limit reached pauses the run; resuming continues with what remains unless a limit is raised", () => {
    const steps = fixtures.experimentSteps();
    const capped = journal(fixtures.specification({ method: "experiments", maxAttempts: 2 }), steps.slice(0, 6)).at(-1).state;
    assert.equal(capped.attempts, 2);
    rejects(() => recordResearchStep(capped, { step: parseResearchStep(steps[6]), actor: owner, at: at(7) }), "RESEARCH_ATTEMPT_LIMIT_REACHED", "attemptLimit");
    const pausedAtCap = pauseResearchRun(capped, { reason: "attemptLimit", actor: { kind: "system", id: "orchestra" }, at: at(7) }).state;
    rejects(() => resumeResearchRun(pausedAtCap, { actor: human, at: at(8) }), "RESEARCH_LIMIT_STILL_REACHED");
    assert.equal(resumeResearchRun(pausedAtCap, { maxAttempts: 4, actor: human, at: at(8) }).state.maxAttempts, 4);
    // Time counts only while running: a ten-minute run paused at minute 4 for an hour still has six minutes.
    const timed = journal(fixtures.specification({ method: "experiments", maxMinutes: 10 }), steps.slice(0, 2)).at(-1).state;
    assert.equal(researchTimeLimitReached(timed, at(9)), false);
    assert.equal(researchTimeLimitReached(timed, at(10)), true);
    rejects(() => recordResearchStep(timed, { step: parseResearchStep(steps[2]), actor: owner, at: at(10) }), "RESEARCH_TIME_LIMIT_REACHED", "timeLimit");
    const paused = pauseResearchRun(timed, { reason: "human", actor: human, at: at(4) });
    assert.deepEqual([paused.state.status, paused.state.activeMs, paused.state.activeSince, paused.entry.reason], ["paused", 240_000, undefined, "human"]);
    rejects(() => recordResearchStep(paused.state, { step: parseResearchStep(steps[2]), actor: owner, at: at(5) }), "RESEARCH_RUN_PAUSED");
    rejects(() => pauseResearchRun(paused.state, { reason: "human", actor: human, at: at(5) }), "RESEARCH_RUN_NOT_RUNNING");
    const resumed = resumeResearchRun(paused.state, { actor: human, at: at(64) }).state;
    assert.equal(researchElapsedMs(resumed, at(69)), 540_000);
    assert.equal(researchTimeLimitReached(resumed, at(70)), true);
    const overdue = pauseResearchRun(resumed, { reason: "timeLimit", actor: { kind: "system", id: "orchestra" }, at: at(70) }).state;
    rejects(() => resumeResearchRun(overdue, { maxMinutes: 10, actor: human, at: at(71) }), "RESEARCH_LIMIT_STILL_REACHED");
    rejects(() => resumeResearchRun(overdue, { maxMinutes: 2_000, actor: human, at: at(71) }), "RESEARCH_LIMITS_INVALID");
    assert.equal(resumeResearchRun(overdue, { maxMinutes: 30, actor: human, at: at(71) }).state.status, "running");
  });

  await assertContractCase("ADR-354: Finish asks for current findings with no new attempts; Stop ends the run and keeps its journal", () => {
    const steps = fixtures.experimentSteps();
    const ran = journal(fixtures.specification({ method: "experiments", maxMinutes: 10 }), steps.slice(0, 4)).at(-1).state;
    const paused = pauseResearchRun(ran, { reason: "timeLimit", actor: { kind: "system", id: "orchestra" }, at: at(10) }).state;
    const finishing = requestResearchFinish(paused, { actor: human, at: at(20) });
    assert.deepEqual([finishing.state.status, finishing.state.finishRequested, finishing.state.pauseReason, finishing.entry.action],
      ["running", true, undefined, "finishRequested"]);
    // A finishing run writes up past its limits but starts no new attempt.
    assert.equal(researchTimeLimitReached(finishing.state, at(60)), false);
    rejects(() => recordResearchStep(finishing.state, { step: parseResearchStep(steps[4]), actor: owner, at: at(21) }), "RESEARCH_FINISH_REQUESTED");
    assert.equal(recordResearchStep(finishing.state, { step: parseResearchStep({ kind: "note", noteKind: "stopping", text: "Writing up what was measured." }),
      actor: owner, at: at(21) }).entry.kind, "note");
    rejects(() => requestResearchFinish(finishing.state, { actor: human, at: at(22) }), "RESEARCH_FINISH_ALREADY_REQUESTED");
    const stopped = stopResearchRun(finishing.state, { actor: human, at: at(25) });
    assert.deepEqual([stopped.state.status, stopped.state.activeMs, stopped.state.attempts], ["stopped", 900_000, 1]);
    rejects(() => recordResearchStep(stopped.state, { step: parseResearchStep(steps[10]), actor: owner, at: at(26) }), "RESEARCH_RUN_STOPPED");
    rejects(() => stopResearchRun(stopped.state, { actor: human, at: at(26) }), "RESEARCH_RUN_STOPPED");
    rejects(() => requestResearchFinish(stopped.state, { actor: human, at: at(26) }), "RESEARCH_RUN_STOPPED");
  });

  await assertContractCase("ADR-354: steps are strict and bounded; references point back; the checklist and open attempts stay bounded", () => {
    rejects(() => parseResearchStep({ kind: "survey" }), "RESEARCH_STEP_KIND_INVALID");
    rejects(() => parseResearchStep({ ...fixtures.sourcesSteps()[0], extra: true }), "RESEARCH_STEP_INVALID");
    rejects(() => parseResearchStep({ kind: "note", noteKind: "decision", text: "bad\u0007bell" }), "RESEARCH_STEP_INVALID");
    rejects(() => parseResearchStep({ kind: "question", id: "Has Spaces", text: "Q?", status: "open" }), "RESEARCH_QUESTION_ID_INVALID");
    assert.equal(parseResearchStep({ kind: "note", noteKind: "decision", text: "  Two lines:\nkept  " }).text, "Two lines:\nkept");
    const started = journal(fixtures.specification(), []).at(-1).state;
    rejects(() => recordResearchStep(started, { step: parseResearchStep({ kind: "note", noteKind: "decision", text: "Ahead.", basedOn: [2] }), actor: owner, at: at(1) }),
      "RESEARCH_STEP_REFERENCE_UNKNOWN");
    rejects(() => recordResearchStep(started, { step: parseResearchStep({ ...fixtures.sourcesSteps()[3], questions: ["missing"] }), actor: owner, at: at(1) }),
      "RESEARCH_QUESTION_UNKNOWN");
    const full = journal(fixtures.specification(), Array.from({ length: 32 }, (_, index) => ({ kind: "question", id: `q-${index}`, text: `Question ${index}?`, status: "open" })), 0.1).at(-1).state;
    rejects(() => recordResearchStep(full, { step: parseResearchStep({ kind: "question", id: "q-32", text: "One more?", status: "open" }), actor: owner, at: at(5) }),
      "RESEARCH_QUESTION_LIMIT");
    assert.equal(recordResearchStep(full, { step: parseResearchStep({ kind: "question", id: "q-0", text: "Question 0?", status: "supported" }), actor: owner, at: at(5) })
      .state.questions[0].status, "supported");
    const evaluated = journal(fixtures.specification({ method: "experiments" }), fixtures.experimentSteps().slice(0, 4)).at(-1).state;
    let state = evaluated;
    for (let index = 0; index < 8; index++) {
      state = recordResearchStep(state, { step: parseResearchStep({ kind: "attempt", role: "candidate", hypothesis: `Idea ${index}` }), actor: owner, at: at(5) }).state;
    }
    rejects(() => recordResearchStep(state, { step: parseResearchStep({ kind: "attempt", role: "candidate", hypothesis: "Idea 8" }), actor: owner, at: at(5) }),
      "RESEARCH_OPEN_ATTEMPTS_LIMIT");
  });

  await assertContractCase("ADR-354: replay needs an unbroken journal, and the project's latest run of each Task is found", () => {
    const transitions = journal(fixtures.specification(), fixtures.sourcesSteps().slice(0, 3));
    const recorded = events(transitions);
    assert.throws(() => replayResearchRun([recorded[0], recorded[2]]), (error) => error.code === "RESEARCH_RUN_EVENT_INVALID");
    assert.throws(() => replayResearchRun([]), (error) => error.code === "RESEARCH_RUN_NOT_FOUND");
    const other = { ...recorded[1], payload: { ...recorded[1].payload, state: { ...recorded[1].payload.state, projectId: "project-2" } } };
    const latest = latestResearchRuns([...recorded.slice().reverse(), other, { schema: "other", aggregate: { type: "workItem" }, payload: {} }], "project-1");
    assert.deepEqual([...latest.keys()], ["task:1"]);
    assert.equal(latest.get("task:1").version, 4);
  });
}
