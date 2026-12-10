/** P10QUEUES-01/ADR-382: Orchestra's settlement queue runs a project's follow-up work in order, and no caller waits for it. */
import assert from "node:assert/strict";
import { ProjectSettlementQueue } from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Let queued promise continuations run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Run every settlement-queue contract. */
export async function verifyContract() {
  await assertContractCase("P10QUEUES-01/ADR-382/NFR-REL-001: a project's follow-up jobs run one at a time in order while other projects go ahead", async () => {
    const queue = new ProjectSettlementQueue();
    const ran = [];
    const gate = Promise.withResolvers();
    // The caller never awaits the job: queue() returns at once while the job still waits for its gate.
    const first = queue.queue("p", async () => { ran.push("p1"); await gate.promise; ran.push("p1 done"); });
    const second = queue.queue("p", async () => { ran.push("p2"); });
    const other = queue.queue("q", async () => { ran.push("q1"); });
    assert.equal(queue.busy("p"), true);
    await other;
    await settle();
    assert.deepEqual(ran, ["p1", "q1"], "another project's job runs while this project's first job waits");
    assert.equal(queue.busy("q"), false);
    assert.equal(queue.pending().length, 2);
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(ran, ["p1", "q1", "p1 done", "p2"], "the project's next job starts only after the one before it ended");
    await settle();
    assert.equal(queue.busy("p"), false);
    assert.deepEqual(queue.pending(), []);
  });

  await assertContractCase("P10QUEUES-01/ADR-382/NFR-REL-001: a job that throws is reported and the next job still runs", async () => {
    const failures = [];
    const queue = new ProjectSettlementQueue({ failed: (projectId, error) => failures.push([projectId, error.message]) });
    const ran = [];
    await queue.queue("p", async () => { throw new Error("SETTLEMENT_FAILED"); });
    await queue.queue("p", async () => { ran.push("next"); });
    assert.deepEqual(failures, [["p", "SETTLEMENT_FAILED"]]);
    assert.deepEqual(ran, ["next"]);
  });

  await assertContractCase("P10QUEUES-01/ADR-382: a pass that has not started yet takes in a later one; a started pass does not", async () => {
    const queue = new ProjectSettlementQueue();
    const ran = [];
    const head = Promise.withResolvers();
    const passGate = Promise.withResolvers();
    void queue.queue("p", async () => { await head.promise; });
    const pass = queue.queue("p", async () => { ran.push("pass 1"); await passGate.promise; }, "managedPass");
    const joined = queue.queue("p", async () => { ran.push("pass 2"); }, "managedPass");
    assert.equal(joined, pass, "the waiting pass reads current state when it runs, so it covers the later request");
    head.resolve();
    await settle();
    assert.deepEqual(ran, ["pass 1"]);
    // The running pass may already have read the state the next request changed, so that request queues behind it.
    const later = queue.queue("p", async () => { ran.push("pass 3"); }, "managedPass");
    assert.notEqual(later, pass);
    passGate.resolve();
    await later;
    assert.deepEqual(ran, ["pass 1", "pass 3"]);
  });
}
