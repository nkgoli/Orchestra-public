/** Retained checkout maintenance stays scheduled, bounded, fair, fenced and independent of agent work. */
import assert from "node:assert/strict";
import { TaskCheckoutMaintenance, validateTaskCheckoutMaintenanceGuards } from "../../../dist/application/task-checkout-maintenance.js";
import { candidateTaskCheckouts } from "../../../dist/application/task-checkout-eligibility.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Deterministic injected clock; advancing a timer never waits on real time. */
function clock() {
  let milliseconds = Date.parse("2026-10-24T12:00:00.000Z"), next = 0;
  const timers = new Map();
  return {
    now: () => new Date(milliseconds).toISOString(),
    schedule: (run, delayMs) => { const id = ++next; timers.set(id, { run, at: milliseconds + delayMs }); return id; },
    unschedule: id => { timers.delete(id); },
    count: () => timers.size,
    nextDelay: () => Math.min(...[...timers.values()].map(timer => timer.at - milliseconds)),
    fire() {
      const [id, timer] = [...timers].sort((left, right) => left[1].at - right[1].at)[0] ?? [];
      assert.ok(timer, "a maintenance timer must be armed");
      timers.delete(id); milliseconds = timer.at; timer.run();
    },
  };
}

/** Narrow callback fixture; it owns no filesystem, provider or live project state. */
function fixture(overrides = {}) {
  const time = clock(), config = { retention: 24, batch: 2, interval: 1_000 };
  const reads = [], archived = [], validations = [], warnings = [];
  let projectReads = 0;
  const options = {
    now: time.now, schedule: time.schedule, unschedule: time.unschedule,
    retentionHours: () => config.retention, batchSize: () => config.batch, intervalMs: () => config.interval,
    projectIds: async () => { projectReads++; return ["p"]; },
    eligible: async (projectId, cutoff) => { reads.push([projectId, cutoff]); return [{ workspaceId: "one" }]; },
    validate: async (projectId, workspaceId, cutoff) => { validations.push([projectId, workspaceId, cutoff]); },
    archive: async (projectId, workspaceId, validate, signal) => {
      assert.equal(signal.aborted, false); await validate(); archived.push([projectId, workspaceId]);
    },
    warning: code => { warnings.push(code); },
    ...overrides,
  };
  const owner = new TaskCheckoutMaintenance(options);
  return { owner, time, config, reads, archived, validations, warnings, options, projectReads: () => projectReads,
    async pass() { time.fire(); await Promise.all(owner.pending()); } };
}

export async function verifyContract() {
  await assertContractCase("FR-GIT-001: automatic cleanup archives one physical feature workspace once, after its youngest Task ages out", async t => {
    const sharedCheckout = "feature-" + "a".repeat(32);
    const tasks = ["task:old", "task:new"].map((id, index) => ({
      id, lifecycle: "CLOSED", resolutionGeneration: 1, executionContract: { git: { sharedCheckout } },
      resolutions: [{ generation: 1, resolvedAt: index ? "2026-10-23T12:00:02Z" : "2026-10-20T10:00:00Z" }],
    }));
    const checkouts = [{ workspaceId: "shared", sharedCheckoutIds: [sharedCheckout], workItemIds: tasks.map(task => task.id) }];
    const eligible = async (_project, cutoffISO) => candidateTaskCheckouts({ tasks, checkouts, attention: [], cutoffISO });
    const f = fixture({ eligible, validate: async (project, id, cutoff) => {
      if (!(await eligible(project, cutoff)).some(group => group.workspaceId === id)) throw new Error("TASK_CHECKOUT_ARCHIVE_NOT_ELIGIBLE");
    } });
    t.after(() => f.owner.close());
    f.owner.start();
    await f.pass();
    assert.deepEqual(f.archived, []);
    await f.pass();
    assert.deepEqual(f.archived, [["p", "shared"]]);
    assert.deepEqual(f.warnings, []);
  });
  await assertContractCase("FR-GIT-001: a Settings cleanup pass stays on its requested project and still validates before archiving", async t => {
    const f = fixture({ projectIds: async () => ["first", "second"] });
    t.after(() => f.owner.close());
    f.owner.start();
    for (const projectId of ["second", "second", "missing"]) f.owner.requestSweep({ immediate: true, projectId });
    await f.pass();
    assert.deepEqual(f.archived, [["second", "one"]]);
    assert.deepEqual(f.validations.map(([project]) => project), ["second", "second"]);
    await f.pass();
    assert.deepEqual(f.archived, [["second", "one"]], "a removed project cannot fall through to another project");
    assert.equal(f.time.nextDelay(), 1_000);
    await f.pass();
    assert.equal(f.archived[1][0], "first", "the ordinary worker keeps its place");
  });
  await assertContractCase("NFR-REL-001: deferred cleanup identifies the checked workspace without exposing the thrown message", async t => {
    const seen = [];
    const f = fixture({ archive: async () => { throw Object.assign(new Error("private path"), { code: "TASK_CHECKOUT_PROBE_TIMEOUT" }); },
      warning: (...args) => { seen.push(args); } });
    t.after(() => f.owner.close()); f.owner.start(); await f.pass();
    assert.deepEqual(seen, [["TASK_CHECKOUT_PROBE_TIMEOUT", { projectId: "p", workspaceId: "one" }]]);
  });
  await assertContractCase("FR-GIT-001/NFR-PERF-001: explicit human cleanup moves only the idle timer forward and coalesces before the pass starts", async t => {
    const f = fixture(); t.after(() => f.owner.close());
    f.owner.start(); assert.equal(f.time.nextDelay(), 1_000);
    for (let i = 0; i < 20; i++) f.owner.requestSweep({ immediate: true });
    f.owner.requestSweep(); f.owner.start();
    assert.equal(f.time.count(), 1); assert.equal(f.time.nextDelay(), 0);
    assert.equal(f.projectReads(), 0); assert.deepEqual(f.reads, []); assert.deepEqual(f.archived, []);
    await f.pass();
    assert.deepEqual(f.archived, [["p", "one"]]);
    assert.equal(f.time.count(), 1); assert.equal(f.time.nextDelay(), 1_000, "one hint never creates a cleanup loop");
    const notStarted = fixture(); t.after(() => notStarted.owner.close());
    notStarted.owner.requestSweep({ immediate: true });
    assert.equal(notStarted.time.count(), 1); assert.equal(notStarted.time.nextDelay(), 0);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: a stalled pass remembers one human cleanup hint without overlap and then restores normal cadence", async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let calls = 0, running = 0, maximum = 0;
    const f = fixture({ archive: async (_project, _workspace, validate) => {
      calls++; running++; maximum = Math.max(maximum, running);
      try { if (calls === 1) { entered.resolve(); await release.promise; } await validate(); }
      finally { running--; }
    } }); t.after(() => f.owner.close());
    f.owner.start(); f.time.fire(); await entered.promise;
    for (let i = 0; i < 20; i++) f.owner.requestSweep({ immediate: true });
    assert.equal(f.owner.pending().length, 1); assert.equal(f.time.count(), 0); assert.equal(calls, 1);
    release.resolve(); await Promise.all(f.owner.pending());
    assert.equal(f.time.count(), 1); assert.equal(f.time.nextDelay(), 0);
    await f.pass();
    assert.equal(calls, 2); assert.equal(maximum, 1); assert.equal(f.time.count(), 1); assert.equal(f.time.nextDelay(), 1_000);
  });

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: replaced or closed immediate timers cannot start late work even if timer cancellation fails", async () => {
    const callbacks = [], reads = [], warnings = [];
    const f = fixture({
      schedule: run => { callbacks.push(run); return callbacks.length; },
      unschedule: () => { throw new Error("TIMER_CANCEL_FAILED"); },
      projectIds: async () => { reads.push("read"); return ["p"]; }, warning: reason => { warnings.push(reason); },
    });
    f.owner.start(); f.owner.requestSweep({ immediate: true });
    assert.equal(callbacks.length, 2);
    callbacks[0](); assert.deepEqual(reads, []); assert.deepEqual(f.owner.pending(), []);
    await f.owner.close(); callbacks[1]();
    f.owner.requestSweep({ immediate: true });
    assert.equal(callbacks.length, 2); assert.deepEqual(reads, []); assert.deepEqual(f.owner.pending(), []);
    assert.deepEqual(warnings, ["TIMER_CANCEL_FAILED"]);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: logical maintenance fences name shutdown, disabled retention and changed eligibility without claiming native use", async () => {
    for (const stage of ["before", "during"]) for (const reason of ["closed", "disabled"]) {
      let closed = stage === "before" && reason === "closed", retention = stage === "before" && reason === "disabled" ? 0 : 24;
      let eligibleReads = 0;
      await assert.rejects(validateTaskCheckoutMaintenanceGuards({
        stopped: () => closed, retentionHours: () => retention,
        eligible: async () => { eligibleReads++; if (reason === "closed") closed = true; else retention = 0; return true; },
      }), { message: reason === "closed" ? "TASK_CHECKOUT_MAINTENANCE_CLOSED" : "TASK_CHECKOUT_MAINTENANCE_DISABLED" });
      assert.equal(eligibleReads, stage === "before" ? 0 : 1);
    }
    await assert.rejects(validateTaskCheckoutMaintenanceGuards({
      stopped: () => false, retentionHours: () => 24, eligible: async () => false,
    }), { message: "TASK_CHECKOUT_ARCHIVE_NOT_ELIGIBLE" });
    const nativeBusy = Object.assign(new Error("private observation"), { reasonCode: "TASK_CHECKOUT_ARCHIVE_IN_USE" });
    await assert.rejects(validateTaskCheckoutMaintenanceGuards({
      stopped: () => false, retentionHours: () => 24, eligible: async () => { throw nativeBusy; },
    }), error => error === nativeBusy, "an adapter observation retains its original closed reason and identity");
    await validateTaskCheckoutMaintenanceGuards({
      stopped: () => false, retentionHours: () => 24, eligible: async () => true,
    });
  });

  await assertContractCase("FR-GIT-001/NFR-PERF-001: first maintenance is delayed, requests coalesce, and disabling retention reads no project state", async t => {
    const f = fixture(); t.after(() => f.owner.close());
    f.config.retention = 0;
    f.owner.start(); f.owner.start(); f.owner.requestSweep(); f.owner.requestSweep();
    assert.equal(f.time.count(), 1); assert.equal(f.time.nextDelay(), 1_000);
    assert.deepEqual(f.reads, []); assert.deepEqual(f.archived, []);
    await f.pass();
    assert.deepEqual(f.reads, []); assert.deepEqual(f.archived, []);
    assert.equal(f.projectReads(), 0, "disabled maintenance does not even discover projects");
    f.config.retention = 8;
    await f.pass();
    assert.deepEqual(f.reads, [["p", "2026-10-24T04:00:02.000Z"]]);
    assert.deepEqual(f.archived, [["p", "one"]]);
    assert.equal(f.projectReads(), 1);
    assert.equal(f.validations.length, 2, "preflight and the archive's final custody fence each reload guards");
    assert.equal(f.time.count(), 1);
  });

  await assertContractCase("FR-GIT-001/NFR-PERF-001: one global worker consumes one global batch and rotates projects without catch-up work", async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let running = 0, maximum = 0;
    const ran = [];
    const f = fixture({
      projectIds: async () => ["p", "p", "q", "r"],
      eligible: async projectId => ["a", "a", "b", "c"].map(id => ({ workspaceId: `${projectId}-${id}` })),
      archive: async (projectId, workspaceId, validate) => {
        running++; maximum = Math.max(maximum, running);
        if (ran.length === 0) { entered.resolve(); await release.promise; }
        await validate(); ran.push([projectId, workspaceId]); running--;
      },
    }); t.after(() => f.owner.close());
    f.owner.start(); f.time.fire(); await entered.promise;
    for (let i = 0; i < 20; i++) f.owner.requestSweep();
    assert.equal(f.owner.pending().length, 1); assert.equal(f.time.count(), 0);
    release.resolve(); await Promise.all(f.owner.pending());
    assert.deepEqual(ran, [["p", "p-a"], ["p", "p-b"]]);
    await f.pass(); await f.pass();
    assert.deepEqual(ran.map(([project]) => project), ["p", "p", "q", "q", "r", "r"]);
    assert.equal(maximum, 1); assert.equal(f.time.count(), 1);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: refusals consume the batch and rotate past uncertain siblings with one content-free warning", async t => {
    const attempts = [], warnings = [];
    const f = fixture({
      eligible: async () => ["one", "two", "three"].map(workspaceId => ({ workspaceId })),
      validate: async (_project, id) => { attempts.push(id); throw new Error("private path and tool output must not enter diagnostics"); },
      warning: code => { warnings.push(code); throw new Error("diagnostic sink failed"); },
    }); t.after(() => f.owner.close());
    f.owner.start(); await f.pass();
    assert.deepEqual(attempts, ["one", "two"]); assert.deepEqual(f.archived, []);
    assert.deepEqual(warnings, ["TASK_CHECKOUT_MAINTENANCE_SKIPPED"]);
    f.config.batch = 1; await f.pass();
    assert.deepEqual(attempts, ["one", "two", "three"], "a persistent refusal cannot starve the next retained checkout");
    assert.deepEqual(warnings, ["TASK_CHECKOUT_MAINTENANCE_SKIPPED", "TASK_CHECKOUT_MAINTENANCE_SKIPPED"]);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: source activity appearing during preservation refuses final removal and a later pass can continue", async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), removed = [];
    let protectedNow = false;
    const f = fixture({
      validate: async () => { if (protectedNow) throw Object.assign(new Error("not public"), { reasonCode: "CHECKOUT_IN_USE" }); },
      archive: async (project, workspace, validate) => { entered.resolve(); await release.promise; await validate(); removed.push([project, workspace]); },
    }); t.after(() => f.owner.close());
    f.owner.start(); f.time.fire(); await entered.promise;
    protectedNow = true; release.resolve(); await Promise.all(f.owner.pending());
    assert.deepEqual(removed, []); assert.deepEqual(f.warnings, ["CHECKOUT_IN_USE"]);
    protectedNow = false; await f.pass();
    assert.deepEqual(removed, [["p", "one"]]);
  });

  await assertContractCase("FR-GIT-001/NFR-REL-001: a stricter saved retention setting reaches final validation and disabling maintenance preserves the candidate", async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), cutoffs = [], removed = [];
    const f = fixture({
      validate: async (_project, _workspace, cutoff) => { cutoffs.push(cutoff); },
      archive: async (_project, _workspace, validate) => { entered.resolve(); await release.promise; await validate(); removed.push("removed"); },
    }); t.after(() => f.owner.close());
    f.owner.start(); f.time.fire(); await entered.promise;
    f.config.retention = 48; release.resolve(); await Promise.all(f.owner.pending());
    assert.deepEqual(cutoffs, ["2026-10-23T12:00:01.000Z", "2026-10-22T12:00:01.000Z"]);
    assert.deepEqual(removed, ["removed"], "the native guard decides eligibility using the stricter cutoff");
    f.options.archive = async (_project, _workspace, validate) => { f.config.retention = 0; await validate(); removed.push("should not remove"); };
    await f.pass();
    assert.deepEqual(removed, ["removed"]); assert.deepEqual(f.warnings, ["TASK_CHECKOUT_MAINTENANCE_DISABLED"]);
  });

  await assertContractCase("NFR-REL-001: discovery and candidate failures leave later projects available and never poison later passes", async t => {
    let discoverFails = true;
    const calls = [], archived = [], warnings = [];
    const f = fixture({
      projectIds: async () => { if (discoverFails) throw new Error("sensitive discovery failure"); return ["p", "q"]; },
      eligible: async project => { calls.push(project); if (project === "p") throw new Error("UNREADABLE_CUSTODY"); return [{ workspaceId: "kept" }]; },
      archive: async (project, workspace, validate) => { await validate(); archived.push([project, workspace]); },
      warning: async code => { warnings.push(code); throw new Error("async diagnostic sink failed"); },
    }); t.after(() => f.owner.close());
    f.owner.start(); await f.pass();
    assert.deepEqual(calls, []); assert.deepEqual(warnings, ["TASK_CHECKOUT_MAINTENANCE_SKIPPED"]);
    discoverFails = false; await f.pass();
    assert.deepEqual(calls, ["p", "q"]); assert.deepEqual(archived, [["q", "kept"]]);
    assert.deepEqual(warnings, ["TASK_CHECKOUT_MAINTENANCE_SKIPPED", "UNREADABLE_CUSTODY"]);
  });

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: shutdown never awaits stuck discovery, eligibility, validation or archives, and late outcomes cannot start more work", async () => {
    for (const stage of ["projectIds", "eligible", "validate", "archive"]) for (const outcome of ["resolve", "reject"]) {
      const entered = Promise.withResolvers(), release = Promise.withResolvers(), calls = [];
      let selectedSignal, lateValidationCalls = 0, closeFinished = false;
      const wait = async signal => { selectedSignal = signal; entered.resolve(); await release.promise; };
      const f = fixture({
        projectIds: async signal => { calls.push("projectIds"); if (stage === "projectIds") await wait(signal); return ["p", "q"]; },
        eligible: async (_project, _cutoff, signal) => {
          calls.push("eligible"); if (stage === "eligible") await wait(signal); return [{ workspaceId: "one" }, { workspaceId: "two" }];
        },
        validate: async (_project, _workspace, _cutoff, signal) => {
          calls.push("validate"); if (stage === "validate") await wait(signal);
        },
        archive: async (_project, _workspace, validate, signal) => {
          calls.push("archive"); if (stage === "archive") await wait(signal);
          await validate(); lateValidationCalls++;
        },
      });
      f.owner.start(); f.time.fire(); await entered.promise;
      const callsAtClose = [...calls], pending = [...f.owner.pending()];
      f.owner.requestSweep({ immediate: true }); f.owner.requestSweep({ immediate: true });
      const closing = f.owner.close().then(() => { closeFinished = true; });
      // No real sleep or timeout: close must settle in this microtask turn even
      // though the arbitrary callback above has not completed or rejected.
      await Promise.resolve();
      try {
        assert.equal(closeFinished, true, `${stage}/${outcome} cannot hold Quit`);
        assert.equal(selectedSignal.aborted, true); assert.equal(f.time.count(), 0);
        f.owner.start(); f.owner.requestSweep();
        assert.equal(f.time.count(), 0); assert.deepEqual(calls, callsAtClose);
      } finally {
        if (outcome === "reject") release.reject(new Error("late private maintenance failure"));
        else release.resolve();
        await closing; await Promise.all(pending);
      }
      assert.deepEqual(calls, callsAtClose, "late completion cannot begin another read, validation or archive");
      assert.equal(lateValidationCalls, 0); assert.deepEqual(f.archived, []); assert.deepEqual(f.warnings, []);
      assert.equal(f.time.count(), 0); assert.deepEqual(f.owner.pending(), []);
    }
  });

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: an unresponsive diagnostic sink and its late rejection do not delay shutdown or surface a user failure", async () => {
    const untouched = fixture(); untouched.owner.start(); await untouched.owner.close();
    assert.equal(untouched.time.count(), 0); assert.deepEqual(untouched.reads, []);
    const entered = Promise.withResolvers(), diagnostic = Promise.withResolvers(), warnings = [];
    const f = fixture({
      projectIds: async () => { throw new Error("private metadata could not be read"); },
      warning: code => { warnings.push(code); entered.resolve(); return diagnostic.promise; },
    });
    f.owner.start(); f.time.fire(); await entered.promise;
    await f.owner.close();
    assert.deepEqual(warnings, ["TASK_CHECKOUT_MAINTENANCE_SKIPPED"]); assert.equal(f.time.count(), 0);
    diagnostic.reject(new Error("late private diagnostic failure"));
    await Promise.all(f.owner.pending()); await Promise.resolve();
    assert.deepEqual(warnings, ["TASK_CHECKOUT_MAINTENANCE_SKIPPED"]); assert.deepEqual(f.archived, []);
    assert.equal(f.time.count(), 0); assert.deepEqual(f.owner.pending(), []);
  });
}
