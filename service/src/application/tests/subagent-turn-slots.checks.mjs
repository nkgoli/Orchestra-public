/** ADR-276: at most six subagent Task turns run at once per project; queued turns keep their durable not-started state. */
import assert from "node:assert/strict";
import { ConsultantResponseOwner, SubagentTurnSlots, TaskActivationOwner } from "../../../dist/application/index.js";
import { projectExecutionPlan } from "../../../dist/application/project-execution-plan.js";
import { dependentCounts, dependencyRanks, projectTaskRanks, taskDurationHistory, taskResources } from "../../../dist/application/task-scheduling.js";
import { runHelperPlan } from "../../../dist/application/task-helper-plan.js";
import { MAX_PARALLEL_SUBAGENTS } from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Let queued promise continuations run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const timestamp = minutes => new Date(Date.UTC(2026, 1, 1) + minutes * 60_000).toISOString();

/** Simulate two admitted lanes with the production planning view, a virtual
 * clock and fixed Task durations. Permission for the integration is given at
 * minute 13. The comparison changes only whether history is available. */
function mixedWorkload(weighted) {
  const jobs = [
    ["a1", "investigation", 2], ["a2", "test", 2, "a1"], ["a3", "documentation", 2, "a2"],
    ["b1", "investigation", 2], ["b2", "test", 2, "b1"], ["b3", "documentation", 2, "b2"],
    ["render", "design", 12], ["integrate", "implementation", 8, "render"],
  ];
  const started = new Map(), running = new Map(), completed = new Map();
  const tasks = jobs.map(([id, kind, minutes, prior]) => ({
    ...sampleTask(id, kind, minutes), dependencyWorkItemIds: prior ? [prior] : [],
    executionContract: ["render", "integrate"].includes(id)
      ? { action: "work", artifactPolicy: "workspaceChanges", git: { operation: "implementation", ownedPaths: [id] } }
      : { action: "work", artifactPolicy: "evidenceOnly" },
  }));
  const history = tasks.map(task => ({ ...task, id: "previous-" + task.id }));
  const open = tasks.map(task => ({ ...task, lifecycle: "CLAIMED", submissions: [], resolutions: [] }));
  const durations = weighted ? taskDurationHistory("p", [...history, ...open]) : undefined;
  let now = 0, idle = 0;
  while (completed.size < tasks.length) {
    const items = tasks.map(task => ({
      ...task, key: task.id, level: "task", title: task.id, priority: "P1", attention: "NORMAL",
      state: completed.has(task.id) ? "CLOSED" : running.has(task.id) ? "IN_PROGRESS" : "CLAIMED",
      latestResolution: completed.has(task.id) ? { code: "COMPLETED" } : null,
      waitKind: task.id === "integrate" && now < 13 ? "APPROVAL" : "NONE",
      assignedTo: task.assignments[0].owner,
    }));
    const plan = projectExecutionPlan({ jira: { items, truncated: false }, subagentTurns: {
      limit: 2, queued: [], running: running.size, planning: { active: true, holds: {}, durations },
      attempts: [...running.keys()].map(workItemId => ({ workItemId, agentId: "artist" })),
    } }, true);
    for (const task of plan.items.filter(item => item.group === "together")) {
      const [, , minutes, prior] = jobs.find(([id]) => id === task.id);
      assert.ok(!started.has(task.id));
      if (prior) assert.ok(completed.get(prior) <= now, "prerequisite must be complete");
      if (task.id === "integrate") assert.ok(now >= 13, "permission is still pending");
      started.set(task.id, now);
      running.set(task.id, now + minutes);
    }
    assert.ok(running.size <= 2);
    const next = Math.min(...running.values(), now < 13 ? 13 : Infinity);
    assert.ok(Number.isFinite(next) && next > now, "the plan must advance");
    idle += (2 - running.size) * (next - now);
    now = next;
    for (const [id, end] of running) if (end === now) {
      running.delete(id);
      completed.set(id, now);
    }
  }
  return { elapsedMinutes: now, idleSlotMinutes: idle, renderAt: started.get("render"), integrateAt: started.get("integrate") };
}

function sampleTask(id, kind, minutes) {
  const owner = { kind: "agent", id: "artist" };
  return {
    projectId: "p", id, kind, lifecycle: "CLOSED", executionContract: { action: "work" },
    assignments: [{ owner, assignedAt: timestamp(0) }], submissions: [{ submittedBy: owner, submittedAt: timestamp(minutes) }],
    resolutions: [{ code: "COMPLETED" }], links: [], reopens: [],
  };
}

/** Run every subagent slot contract. */
export async function verifyContract() {
  await assertContractCase("PM-125: priority, direct dependents and stable ties govern queued starts, behind resumes", async () => {
    const slots = new SubagentTurnSlots({ limit: 1 }), gate = Promise.withResolvers(), started = [];
    const holding = slots.run("p", "busy", "start", () => gate.promise, "host-work:gpu");
    const turn = (name, dependents, priority = "P1", lane = "start") =>
      slots.run("p", name, lane, async () => { started.push(name); }, undefined, { dependents, priority });
    const waiting = [turn("docs", 0), turn("model", 3), turn("layout", 3), turn("urgent", 0, "P0"),
      turn("less urgent", 20, "P2"), turn("resume", 0, "P1", "resume")];
    const expected = ["resume", "urgent", "model", "layout", "docs", "less urgent"];
    assert.deepEqual(slots.observe("p").queued, expected);
    gate.resolve();
    await Promise.all([holding, ...waiting]);
    assert.deepEqual(started, expected);
    assert.equal(dependentCounts([["a", "a"], ["a", "b"]]).get("a"), 2);
  });

  await assertContractCase("PM-125: queued work favors the longest remaining chain without double-counting joins", async () => {
    const ranks = dependencyRanks([["wide", []], ["left", ["wide"]], ["right", ["wide"]],
      ["deep", []], ["step", ["deep", "deep"]], ["tail", ["step"]], ["join", ["left", "right", "tail"]]]);
    assert.deepEqual(ranks.get("wide"), { depth: 2, dependents: 2 });
    assert.deepEqual(ranks.get("deep"), { depth: 3, dependents: 1 });
    const slots = new SubagentTurnSlots({ limit: 1 }), gate = Promise.withResolvers(), started = [];
    const holding = slots.run("p", "busy", "start", () => gate.promise);
    const waiting = ["wide", "deep"].map(id => slots.run("p", id, "start", async () => started.push(id), [], ranks.get(id)));
    gate.resolve();
    await Promise.all([holding, ...waiting]);
    assert.deepEqual(started, ["deep", "wide"]);
    assert.equal(dependencyRanks([["a", ["b"]], ["b", ["a"]]]).get("a").depth, 0);
    const linear = Array.from({ length: 10000 }, (_, i) => [String(i), i ? [String(i - 1)] : []]);
    assert.equal(dependencyRanks(linear).get("0").depth, linear.length - 1);
  });

  await assertContractCase("PM-125: two planning lanes with independent checks, rendering and an explicit approval", async () => {
    assert.deepEqual(mixedWorkload(false), { elapsedMinutes: 24, idleSlotMinutes: 16, renderAt: 4, integrateAt: 16 });
    assert.deepEqual(mixedWorkload(true), { elapsedMinutes: 21, idleSlotMinutes: 10, renderAt: 0, integrateAt: 13 });
  });

  await assertContractCase("PM-125: use comparable completed owners, omit upstream time and flag missing estimates", async () => {
    const past = sampleTask("completed", "implementation", 10);
    const live = { ...past, id: "live", lifecycle: "CLAIMED", submissions: [], resolutions: [] };
    const unknown = { ...live, id: "new", kind: "review" };
    const prior = sampleTask("upstream", "investigation", 8);
    const after = { ...past, id: "dependent", links: [{ kind: "depends_on", sourceId: "dependent", targetId: prior.id, hard: true }] };
    const invalid = sampleTask("invalid", "implementation", 60);
    const history = taskDurationHistory("p", [past, prior, after, live, unknown,
      { ...invalid, projectId: "unrelated", id: "foreign" }, { ...invalid, id: "failure", resolutions: [{ code: "CANCELLED" }] },
      { ...invalid, id: "reopened", reopens: [{}] }, { ...invalid, id: "lost", reconciliationRequired: true },
      { ...invalid, id: "generation", assignments: [...past.assignments, ...invalid.assignments] },
      { ...invalid, id: "mismatch", submissions: [{ submittedBy: { kind: "agent", id: "someone" }, submittedAt: timestamp(90) }] },
      sampleTask("negative", "implementation", -20), sampleTask("zero", "implementation", 0),
      { ...invalid, id: "remote", executionContract: { action: "work", remoteExecution: {} } },
    ]);
    assert.equal(history.matches.live.samples, 2);
    assert.equal(history.matches.live.ms, 6 * 60_000, "median of 10 and (10 - 8)");
    assert.equal(history.matches.new, undefined);
    assert.equal(taskDurationHistory("p", [unknown, past]), undefined);
    const plan = failures => projectExecutionPlan({
      jira: { truncated: false, items: [live, unknown].map(task => ({
        ...task, title: task.id, key: task.id, version: 1, level: "task", assignedTo: task.assignments[0].owner,
        state: task.lifecycle, waitKind: "NONE", attention: "NORMAL", dependencyWorkItemIds: task === unknown ? ["live"] : [],
      })) }, workActivationFailures: failures,
      subagentTurns: { limit: 1, running: 0, queued: [], planning: { active: true, holds: {}, durations: history } },
    }, true);
    assert.match(plan([]).items[0].reason, /Chain ~15m \(1 unmatched\)/u);
    const failed = plan([{ workItemId: "new", workItemVersion: 1 }]);
    assert.match(failed.items[0].reason, /Chain ~6m \(min 2 samples\/step\)/u);
    assert.equal(failed.items.find(item => item.id === "new").group, "inspect");
    assert.match(plan([{ workItemId: "new", workItemVersion: 0 }]).items[0].reason, /Chain ~15m/u);
  });

  await assertContractCase("PM-125: a failed prerequisite removes its whole tail and reprices queued starts without dispatch", async () => {
    const task = (id, kind, ...dependencies) => ({ ...sampleTask(id, kind, 1), lifecycle: "CLAIMED",
      links: dependencies.map(targetId => ({ sourceId: id, targetId, hard: true, kind: "depends_on" })) });
    const tasks = [task("a", "test"), task("b", "design"), task("c", "test"), task("join", "design", "a", "c"), task("tail", "test", "join"),
      sampleTask("past-test", "test", 1), sampleTask("past-design", "design", 10)];
    const ranks = projectTaskRanks("p", tasks);
    assert.equal(ranks.get("a").chain.ms, 12 * 60_000);
    const slots = new SubagentTurnSlots({ limit: 1 }), gate = Promise.withResolvers(), starts = [];
    const hold = slots.run("p", "busy", "start", () => gate.promise);
    const waiting = ["a", "b", "resume", "urgent"].map(id => slots.run("p", id, id === "resume" ? "resume" : "start",
      async () => starts.push(id), [], id === "urgent" ? { priority: "P0" } : ranks.get(id)));
    assert.deepEqual(slots.observe("p").queued, ["resume", "urgent", "a", "b"]);
    const updated = projectTaskRanks("p", tasks.map(task => task.id === "c" ? { ...task, lifecycle: "CANCELLED" } : task));
    assert.equal(updated.get("a").chain.ms, 60_000);
    slots.refreshStartRanks("p", updated);
    assert.deepEqual(starts, []);
    assert.deepEqual(slots.observe("p").queued, ["resume", "urgent", "b", "a"]);
    gate.resolve();
    await Promise.all([hold, ...waiting]);
    assert.deepEqual(starts, ["resume", "urgent", "b", "a"]);
  });

  await assertContractCase("PM-125: local resource waits leave independent verification free and never reserve a partial set", async () => {
    const slots = new SubagentTurnSlots({ limit: 2 }), gate = Promise.withResolvers();
    const endpoint = "local-model:loopback:8042";
    const gpu = taskResources(undefined, "Render a turntable in Blender");
    const both = taskResources(endpoint, "Run local image-to-3D");
    assert.deepEqual(gpu, ["host-work:gpu"]);
    assert.deepEqual(both, [endpoint, "host-work:gpu", "host-work:memory"]);
    assert.deepEqual(taskResources(undefined, "Check the Blender controls"), []);
    assert.deepEqual(taskResources(endpoint, "GPU-intensive render", { remoteExecution: {} }), [endpoint]);
    assert.deepEqual(taskResources(undefined, "Run a clean build"), ["host-work:cpu"]);
    const render = slots.run("render", "asset", "start", () => gate.promise, gpu);
    const pending = slots.run("build", "scene", "start", async () => "completed", both);
    assert.equal(slots.progress("build").get("scene").kind, "resource");
    assert.equal(slots.tryHelper("build", "blocked", gpu, async () => {}), undefined);
    const verify = slots.tryHelper("build", "owner", [], async () => "passed");
    assert.equal(await verify, "passed");
    const independent = slots.run("other", "unrelated", "start", async () => "finished", [endpoint, "host-work:memory"]);
    assert.equal((await independent).value, "finished");
    assert.equal(slots.progress("build").get("scene").kind, "resource");
    gate.resolve();
    await render;
    assert.equal((await pending).value, "completed");
  });

  await assertContractCase("PM-125: the sole spare helper slot starts the shared prerequisite first and keeps authored result order", async () => {
    const slots = new SubagentTurnSlots({ limit: 2 }), calls = [];
    const jobs = ["notes", "model", "verify"].map(id => ({ id, profileId: "p", mode: "investigate",
      after: id === "verify" ? ["model"] : [], instructions: id, paths: [], context: [] }));
    const engine = {
      timeoutMs: () => 5000, workspaces: { run: async input => ({ edits: new Map(), value: await input.execute(".") }) },
      execute: async input => { calls.push(input.position); return { answer: "ok" }; },
    };
    const owner = { projectId: "p", projectRevision: 1, workItemId: "task", assertCurrent() {}, revoked: new AbortController().signal };
    const plan = { jobs, validate: async () => ({ projectRevision: 1 }) };
    const result = await slots.run("p", "task", "start", () => runHelperPlan(slots, engine, owner, plan));
    assert.deepEqual(calls, [1, 0, 2]);
    assert.deepEqual(result.value.map(job => [job.id, job.status]), jobs.map(job => [job.id, "done"]));
  });

  await assertContractCase("ADR-276: six turns run per project; later starts wait in order and resumed work goes first", async () => {
    assert.equal(MAX_PARALLEL_SUBAGENTS, 6);
    const changes = [];
    const slots = new SubagentTurnSlots({ changed: (projectId) => changes.push(projectId) });
    const started = [];
    const gates = Array.from({ length: 6 }, () => Promise.withResolvers());
    const running = gates.map((gate, index) => slots.run("p", `t${index}`, "start", async () => {
      started.push(`t${index}`);
      await gate.promise;
    }));
    const later = ["t6", "t7"].map((id) => slots.run("p", id, "start", async () => { started.push(id); }));
    const resumed = slots.run("p", "r1", "resume", async () => { started.push("r1"); });
    await settle();
    assert.deepEqual(started, ["t0", "t1", "t2", "t3", "t4", "t5"]);
    assert.deepEqual(slots.observe("p"), { limit: 6, running: 6, queued: ["r1", "t6", "t7"] });
    assert.deepEqual(slots.observe("other"), { limit: 6, running: 0, queued: [] }, "projects are independent");
    assert.ok(changes.length >= 9 && changes.every((projectId) => projectId === "p"));
    gates[0].resolve();
    await Promise.all([running[0], resumed, ...later]);
    assert.deepEqual(started.slice(6), ["r1", "t6", "t7"], "one freed slot serves the resume first, then starts in order");
    for (const gate of gates) gate.resolve();
    await Promise.all(running);
    assert.deepEqual(slots.observe("p"), { limit: 6, running: 0, queued: [] });
  });

  // ADR-356 retired the Conserve tokens writer key; the exclusive key itself remains for local model servers (ADR-293).
  await assertContractCase("ADR-293: turns that share an exclusive key run one at a time without holding up other turns", async () => {
    let instant = "2026-12-10T11:00:00.000Z";
    const slots = new SubagentTurnSlots({ now: () => instant });
    const started = [];
    const gate = Promise.withResolvers();
    const first = slots.run("p", "writer-a", "start", async () => { started.push("writer-a"); await gate.promise; }, "local-model:loopback:11434");
    instant = "2026-12-10T11:00:15.000Z";
    const second = slots.run("p", "writer-b", "start", async () => { started.push("writer-b"); }, "local-model:loopback:11434");
    const reader = slots.run("p", "reader", "start", async () => { started.push("reader"); });
    const otherRequest = slots.run("p", "writer-c", "start", async () => { started.push("writer-c"); }, "local-model:192.168.1.5:11434");
    await Promise.all([reader, otherRequest]);
    assert.deepEqual(started, ["writer-a", "reader", "writer-c"], "the second turn on the same server waits; unrelated turns pass it");
    assert.deepEqual(slots.observe("p"), { limit: 6, running: 1, queued: ["writer-b"] });
    assert.deepEqual([...slots.progress("p")], [["writer-b", { kind: "localModel", since: instant }],
      ["writer-a", { kind: "admitted", since: "2026-12-10T11:00:00.000Z" }]]);
    assert.equal(slots.progress("another-project").size, 0);
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(started, ["writer-a", "reader", "writer-c", "writer-b"]);
    assert.deepEqual(slots.observe("p"), { limit: 6, running: 0, queued: [] });
    assert.equal(slots.progress("p").size, 0);
  });

  await assertContractCase("ADR-293: turns on one local model server run one at a time, whichever profile or request they come from", async () => {
    const slots = new SubagentTurnSlots();
    const started = [];
    const gate = Promise.withResolvers();
    const first = slots.run("p", "local-a", "start", async () => { started.push("local-a"); await gate.promise; }, [undefined, "local-model:loopback:11434"]);
    const second = slots.run("p", "local-b", "start", async () => { started.push("local-b"); }, ["request-9", "local-model:loopback:11434"]);
    const cloud = slots.run("p", "cloud", "start", async () => { started.push("cloud"); }, [undefined, undefined]);
    await cloud;
    assert.deepEqual(started, ["local-a", "cloud"], "the second local turn waits; a cloud turn does not");
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(started, ["local-a", "cloud", "local-b"]);
    // A human-directed turn on the server runs at once and still holds it.
    const humanGate = Promise.withResolvers();
    const human = slots.run("p", "human", "immediate", () => humanGate.promise, "local-model:loopback:11434");
    const agentTurn = slots.run("p", "after-human", "resume", async () => "ran", "local-model:loopback:11434");
    await settle();
    assert.deepEqual(slots.observe("p").queued, ["after-human"]);
    humanGate.resolve();
    await human;
    assert.deepEqual(await agentTurn, { status: "ran", value: "ran" });
  });

  await assertContractCase("ADR-293: one local model is shared across projects, including helpers and human turns", async () => {
    const key = "local-model:loopback:11434";
    const starts = [], changes = [];
    const slots = new SubagentTurnSlots({ limit: 2, changed: project => changes.push(project) });
    const hold = Promise.withResolvers(), manual = Promise.withResolvers();
    const run = (project, id, lane, gate, resource = key) => slots.run(project, id, lane, async () => {
      starts.push(id);
      if (gate) await gate.promise;
    }, resource);
    const first = run("one", "a", "start", hold);
    const earlier = run("two", "b", "start");
    const later = run("one", "c", "start");
    const resume = run("three", "d", "resume");
    const distinct = run("two", "e", "start", undefined, "local-model:loopback:11435");
    await distinct;
    assert.deepEqual(starts, ["a", "e"]);
    assert.deepEqual(slots.observe("two").queued, ["b"]);
    assert.equal(slots.progress("two").get("b").kind, "localModel");
    assert.equal(slots.tryHelper("four", "helper", key, async () => assert.fail("busy server")), undefined);
    const human = run("four", "human", "immediate", manual);
    await settle();
    assert.deepEqual(starts, ["a", "e", "human"]);
    hold.resolve();
    await first;
    assert.deepEqual(starts, ["a", "e", "human"], "immediate work still consumes server capacity");
    changes.length = 0;
    manual.resolve();
    await Promise.all([human, earlier, later, resume]);
    assert.deepEqual(starts, ["a", "e", "human", "d", "b", "c"]);
    assert.ok(changes.includes("two") && changes.includes("three"));
    const helper = slots.tryHelper("one", "helper", key, () => Promise.reject(new Error("helper failed")));
    const after = run("two", "f", "start");
    assert.deepEqual(slots.observe("two").queued, ["f"]);
    await assert.rejects(helper, /helper failed/u);
    await after;
    assert.equal(starts.at(-1), "f");
  });

  await assertContractCase("ADR-293/398: a raised server limit admits across projects without sharing other keys", async () => {
    let capacity = 1;
    const slots = new SubagentTurnSlots({ limit: 1, keyCapacity: key => key.startsWith("local-model:") ? capacity : 1 });
    const gate = Promise.withResolvers();
    const local = "local-model:loopback:11434";
    const turns = ["one", "two", "three"].map(project => slots.run(project, "owner", "start", () => gate.promise, [local, "request"]));
    assert.equal(slots.fullWithout("two", new Set()), false, "other projects retain local capacity in the projection");
    capacity = 2;
    slots.admitQueued();
    assert.equal(slots.observe("two").running, 1, "an unrelated project's request key does not block this project");
    assert.equal(slots.observe("three").running, 0);
    slots.pause("three", new Set(["owner"]));
    gate.resolve();
    assert.equal((await Promise.all(turns))[2].status, "closed");
    assert.equal(slots.observe("three").running, 0);
  });

  await assertContractCase("ADR-327: the human's limit is read live; a raise admits queued turns and a lowered one lets running turns finish", async () => {
    let limit = 2;
    const changes = [];
    const slots = new SubagentTurnSlots({ limit: () => limit, changed: (projectId) => changes.push(projectId) });
    const started = [];
    const gates = Array.from({ length: 4 }, () => Promise.withResolvers());
    const runs = gates.map((gate, index) => slots.run("p", `t${index}`, "start", async () => { started.push(`t${index}`); await gate.promise; }));
    await settle();
    assert.deepEqual(slots.observe("p"), { limit: 2, running: 2, queued: ["t2", "t3"] });
    assert.equal(slots.progress("p").get("t2").kind, "projectSlot");
    limit = 3;
    changes.length = 0;
    slots.admitQueued();
    await settle();
    assert.deepEqual(started, ["t0", "t1", "t2"], "a raised limit admits a queued turn without waiting for a release");
    assert.equal(slots.progress("p").get("t2").kind, "admitted");
    assert.deepEqual(changes, ["p"]);
    limit = 1;
    gates[0].resolve();
    gates[1].resolve();
    await Promise.all(runs.slice(0, 2));
    await settle();
    assert.deepEqual(slots.observe("p"), { limit: 1, running: 1, queued: ["t3"] }, "running turns finish; none starts above the lowered limit");
    gates[2].resolve();
    gates[3].resolve();
    await Promise.all(runs);
    assert.deepEqual(started, ["t0", "t1", "t2", "t3"]);
    limit = 0;
    assert.equal(slots.observe("p").limit, 6, "an invalid limit reads as the default");
  });

  await assertContractCase("ADR-327/ADR-293: a local model server admits as many turns at once as the human allows", async () => {
    let capacity = 2;
    const slots = new SubagentTurnSlots({ keyCapacity: (key) => key.startsWith("local-model:") ? capacity : 1 });
    const started = [];
    const gate = Promise.withResolvers();
    const key = "local-model:loopback:11434";
    const turns = ["a", "b", "c"].map((id) => slots.run("p", id, "start", async () => { started.push(id); await gate.promise; }, [undefined, key]));
    await settle();
    assert.deepEqual(started, ["a", "b"], "two share the server; the third waits");
    assert.deepEqual(slots.observe("p").queued, ["c"]);
    capacity = 0;
    const writerGate = Promise.withResolvers();
    const writers = ["w1", "w2"].map((id) => slots.run("p", id, "start", async () => { started.push(id); await writerGate.promise; }, "request-1"));
    await settle();
    assert.deepEqual(started, ["a", "b", "w1"], "other exclusive keys still hold one turn");
    gate.resolve();
    await Promise.all(turns);
    assert.deepEqual(started, ["a", "b", "w1", "c"]);
    writerGate.resolve();
    await Promise.all(writers);
    assert.deepEqual(started, ["a", "b", "w1", "c", "w2"]);
  });

  await assertContractCase("ADR-398: every slot stays taken when queued turns take the slots finished Tasks free", async () => {
    const slots = new SubagentTurnSlots({ limit: 2 });
    const gates = new Map();
    const run = (id, key) => slots.run("p", id, "start", () => {
      const gate = Promise.withResolvers();
      gates.set(id, gate);
      return gate.promise;
    }, key);
    assert.equal(slots.fullWithout("p", new Set(["a"])), false, "an idle project has free slots");
    const a = run("a"), b = run("b");
    await settle();
    assert.equal(slots.fullWithout("p", new Set()), true);
    assert.equal(slots.fullWithout("p", new Set(["a"])), false, "a's slot frees and no turn waits for it");
    const c = run("c");
    await settle();
    assert.equal(slots.fullWithout("p", new Set(["a"])), true, "c waits for a's slot");
    assert.equal(slots.fullWithout("p", new Set(["a", "b"])), false, "c takes one of the two freed slots");
    assert.equal(slots.fullWithout("p", new Set(["a", "c"])), false, "a finished Task's own queued turn takes no slot");
    gates.get("a").resolve();
    await a;
    assert.deepEqual(slots.observe("p"), { limit: 2, running: 2, queued: [] });
    assert.equal(slots.fullWithout("p", new Set(["a"])), true, "a's turn ended first and c already took its slot");
    gates.get("b").resolve();
    await b;
    // A queued turn held back by another running turn's exclusive key takes no slot.
    const key = "local-model:loopback:11434";
    const first = run("local-1", key), second = run("local-2", key);
    await settle();
    assert.deepEqual(slots.observe("p"), { limit: 2, running: 2, queued: ["local-2"] });
    assert.equal(slots.fullWithout("p", new Set(["c"])), false, "local-2 cannot use c's slot while local-1 holds the server");
    assert.equal(slots.fullWithout("p", new Set(["local-1"])), true, "local-2 takes the slot and the server local-1 frees");
    for (const id of ["c", "local-1"]) gates.get(id).resolve();
    await Promise.all([c, first]);
    await settle();
    gates.get("local-2").resolve();
    await second;
    assert.deepEqual(slots.observe("p"), { limit: 2, running: 0, queued: [] });
  });

  await assertContractCase("ADR-276: a human-directed turn never waits but counts; a failed turn frees its slot", async () => {
    const slots = new SubagentTurnSlots({ limit: 1 });
    const gate = Promise.withResolvers();
    const first = slots.run("p", "agent-task", "start", () => gate.promise);
    const human = await slots.run("p", "human-task", "immediate", async () => slots.observe("p").running);
    assert.deepEqual(human, { status: "ran", value: 2 }, "admitted over the limit and counted while it ran");
    const queued = slots.run("p", "next", "start", async () => "ran");
    await settle();
    assert.deepEqual(slots.observe("p").queued, ["next"]);
    gate.reject(new Error("TURN_FAILED"));
    await assert.rejects(first, /TURN_FAILED/u);
    assert.deepEqual(await queued, { status: "ran", value: "ran" });
  });

  await assertContractCase("ADR-276: shutdown ends queued turns without running them; running and human-directed turns proceed", async () => {
    const slots = new SubagentTurnSlots({ limit: 1 });
    const gate = Promise.withResolvers();
    const running = slots.run("p", "a", "start", () => gate.promise.then(() => "done"));
    let ran = false;
    const queued = slots.run("p", "b", "resume", async () => { ran = true; });
    slots.close();
    assert.deepEqual(await queued, { status: "closed" });
    gate.resolve();
    assert.deepEqual(await running, { status: "ran", value: "done" });
    assert.equal(ran, false);
    assert.deepEqual(await slots.run("p", "c", "start", async () => "late"), { status: "closed" }, "no new Agent-delegated start");
    assert.deepEqual(await slots.run("p", "d", "immediate", async () => "human"), { status: "ran", value: "human" },
      "a human-directed turn keeps its pre-limit shutdown behavior");
  });

  await assertContractCase("ADR-276: an Agent-delegated start waits for a slot before its activation journal entry", async () => {
    const slots = new SubagentTurnSlots({ limit: 1 });
    const project = { id: "p", revision: 1, team: { manager: { id: "m" }, consultants: [{ id: "a" }] } };
    const journaled = [], gates = new Map();
    const owner = new TaskActivationOwner({ tenantId: "t", now: () => "2026-09-24T12:00:00Z", digest: (value) => value,
      commands: { automatedWorkGroups: async () => [{ managerId: "m", sourceMessageId: "request", workItemIds: ["one", "two"] }],
        activate: async () => assert.fail("the fake activation journal owns execution") },
      managedTaskActivations: { run: async (input) => {
        journaled.push(input.workItemId);
        const gate = Promise.withResolvers();
        gates.set(input.workItemId, gate);
        await gate.promise;
        return { status: "completed" };
      } },
      slots, interruptedWorkItems: { read: async () => undefined },
      managerAttention: { recordPending: async () => assert.fail("no activation failure") },
      managerJiraAuthority: () => ({}), managerAttentionAuthority: () => ({}), refreshTaskContext: async (value) => value,
      project: async () => project, active: () => true, recordHumanCommandReceipt: async () => assert.fail("not a human command"),
      queueManagerTurn: () => {}, safeReasonCode: (error) => error.message, diagnostic: async () => {},
    });
    const activation = (id) => ({ dispatch: { targetAgentId: "a.sub-000000000001", workItemId: id }, authority: {},
      taskContext: { workItemVersion: 1, workItemId: id, assignmentGeneration: 1, scope: { planVersionId: "plan", taskId: id },
        requirementRefs: [], acceptanceCriteriaRefs: [], executionContract: { action: "work" } } });
    owner.queue({ project, sourceMessageId: "request", activation: activation("one") });
    owner.queue({ project, sourceMessageId: "request", activation: activation("two") });
    await settle();
    assert.deepEqual(journaled, ["one"], "the queued start has no activation journal entry");
    assert.equal(owner.active("p", "two", 1), true, "recovery still sees the queued start as this process's activation");
    assert.deepEqual(slots.observe("p"), { limit: 1, running: 1, queued: ["two"] });
    gates.get("one").resolve();
    await settle();
    assert.deepEqual(journaled, ["one", "two"]);
    gates.get("two").resolve();
    await Promise.all(owner.pending());
    assert.equal(owner.busy("p"), false);
    assert.deepEqual(slots.observe("p"), { limit: 1, running: 0, queued: [] });
  });

  await assertContractCase("ADR-276: an Agent reply waits for a slot before validation; a human reply never waits", async () => {
    const slots = new SubagentTurnSlots({ limit: 1 });
    const gate = Promise.withResolvers();
    const holding = slots.run("p", "other", "start", () => gate.promise);
    const order = [], receipts = new Map();
    const owner = new ConsultantResponseOwner({ tenantId: "t", subjectId: "u", slots,
      workExecutor: { continue: async (input) => { order.push(`continue:${input.workItemId}`); } },
      consultantResponseDeliveries: { read: async (id) => receipts.get(id), settle: async (receipt) => { receipts.set(receipt.sourceMessageId, receipt); } },
      interruptedWorkItems: { read: async () => undefined }, managerAttention: { recordPending: async () => assert.fail("no delivery failure") },
      managerJiraAuthority: () => ({}), consultantResponseDeliveryAuthority: () => ({}), managerAttentionAuthority: () => ({}),
      validateManagerConsultantResponse: async (input) => {
        order.push(`validate:${input.response.workItemId}`);
        return { id: input.response.workItemId, assignments: [] };
      },
      recordHumanCommandReceipt: async () => assert.fail("no human rejection"), queueManagerTurn: () => {},
      safeReasonCode: () => "FAILED", diagnostic: async () => {},
    });
    const reply = (id, human = false) => ({ project: { id: "p" }, sourceMessageId: `source-${id}`, responseMessageId: `reply-${id}`,
      content: "continue", ...(human ? { decisionAuthority: "human" } : {}),
      response: { agentId: `a.sub-${id}`, workItemId: id, clientRef: "ref", expectedVersion: 1 } });
    owner.queue(reply("agent-task"));
    owner.queue(reply("human-task", true));
    await settle();
    assert.deepEqual(order, ["validate:human-task", "continue:human-task"], "the Agent reply waits before validation");
    assert.deepEqual(slots.observe("p").queued, ["agent-task"]);
    gate.resolve();
    await holding;
    await Promise.all(owner.pending());
    assert.deepEqual(order.slice(2), ["validate:agent-task", "continue:agent-task"]);
    assert.equal(receipts.get("reply-agent-task").status, "delivered");
  });
}
