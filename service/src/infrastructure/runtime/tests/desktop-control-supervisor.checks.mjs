/** Checks exclusive desktop lease ownership, bounded waiting, and release/expiry recovery. */

import assert from "node:assert/strict";
import {
  DesktopControlSupervisor,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const ACQUIRE = {
  attemptId: "attempt:aaaaaaaa-0000-4000-8000-000000000001",
  agentId: "agent-one",
  idempotencyKey: "desktop-lease-1",
};

const SECOND = {
  attemptId: "attempt:bbbbbbbb-0000-4000-8000-000000000002",
  agentId: "agent-two",
  idempotencyKey: "desktop-lease-2",
};

/** Exercises lease state only; these cases neither launch Windows-MCP nor interact with the desktop. */
export async function verifyContract() {
  await assertContractCase("FR-DESKTOP: one controlling agent holds the desktop lease and re-acquire is idempotent", async () => {
    let milliseconds = 0;
    const supervisor = new DesktopControlSupervisor({
      now: () => new Date(milliseconds).toISOString(),
      nowMs: () => milliseconds,
    });
    const granted = await supervisor.acquire({ ...ACQUIRE, taskTitle: "TASK-1" });
    assert.equal(granted.granted, true);
    assert.equal(granted.waiters, 0);
    const repeated = await supervisor.acquire({ ...ACQUIRE, idempotencyKey: "desktop-lease-1b" });
    assert.equal(repeated.granted, true);
    assert.equal(repeated.leaseEpoch, granted.leaseEpoch);
    const observed = supervisor.observe();
    assert.equal(observed.state, "controlled");
    assert.equal(observed.controller?.agentId, "agent-one");
    assert.equal(observed.controller?.attemptId, ACQUIRE.attemptId);
    assert.equal(observed.controller?.taskTitle, "TASK-1");
    assert.equal(observed.waiters, 0);
  });

  await assertContractCase("FR-DESKTOP: a second controlling agent queues and takes over only after release", async () => {
    const supervisor = new DesktopControlSupervisor();
    const first = await supervisor.acquire(ACQUIRE);
    assert.equal(first.granted, true);
    const queued = await supervisor.acquire(SECOND);
    assert.equal(queued.granted, false);
    assert.equal(queued.waiters, 1);
    assert.equal(supervisor.observe().controller?.agentId, "agent-one");
    const released = await supervisor.release({ attemptId: ACQUIRE.attemptId });
    assert.equal(released.released, true);
    const takeover = await supervisor.acquire(SECOND);
    assert.equal(takeover.granted, true);
    assert.notEqual(takeover.leaseEpoch, first.leaseEpoch);
    assert.equal(supervisor.observe().controller?.agentId, "agent-two");
    assert.equal(supervisor.observe().waiters, 0);
  });

  await assertContractCase("FR-DESKTOP: a crashed controller is recovered by lease expiry", async () => {
    let milliseconds = 0;
    const supervisor = new DesktopControlSupervisor({
      now: () => new Date(milliseconds).toISOString(),
      nowMs: () => milliseconds,
    });
    const granted = await supervisor.acquire(ACQUIRE);
    assert.equal(granted.granted, true);
    milliseconds += 10_000;
    const renewed = await supervisor.renew({ attemptId: ACQUIRE.attemptId });
    assert.equal(renewed.granted, true);
    milliseconds += 10_000;
    assert.equal(supervisor.observe().state, "controlled");
    milliseconds += 31_000;
    assert.equal(supervisor.observe().state, "free");
    assert.equal(supervisor.observe().controller, undefined);
    const takeover = await supervisor.acquire(SECOND);
    assert.equal(takeover.granted, true);
  });

  await assertContractCase("FR-DESKTOP: renew without control stays denied and release only frees the holder", async () => {
    const supervisor = new DesktopControlSupervisor();
    await supervisor.acquire(ACQUIRE);
    assert.equal((await supervisor.renew({ attemptId: SECOND.attemptId })).granted, false);
    assert.equal((await supervisor.release({ attemptId: SECOND.attemptId })).released, false);
    assert.equal(supervisor.observe().controller?.agentId, "agent-one");
    await supervisor.release({ attemptId: ACQUIRE.attemptId });
    assert.equal(supervisor.observe().state, "free");
  });

  await assertContractCase("FR-DESKTOP: the waiter queue is bounded and stop frees the desktop for everyone", async () => {
    const supervisor = new DesktopControlSupervisor();
    await supervisor.acquire(ACQUIRE);
    for (let index = 0; index < 8; index += 1) {
      const queued = await supervisor.acquire({
        attemptId: `attempt:cccccccc-0000-4000-8000-${String(index).padStart(12, "0")}`,
        agentId: `agent-${index}`,
        idempotencyKey: `desktop-lease-${index}`,
      });
      assert.equal(queued.granted, false);
    }
    await assert.rejects(
      supervisor.acquire({
        attemptId: "attempt:dddddddd-0000-4000-8000-000000000009",
        agentId: "agent-nine",
        idempotencyKey: "desktop-lease-9",
      }),
      /DESKTOP_CONTROL_QUEUE_FULL/u,
    );
    const stopped = await supervisor.stop();
    assert.equal(stopped.state, "free");
    assert.equal(stopped.waiters, 0);
    assert.equal(supervisor.observe().waiters, 0);
  });

  await assertContractCase("FR-DESKTOP: malformed lease requests are rejected before any state changes", async () => {
    const supervisor = new DesktopControlSupervisor();
    for (const attemptId of ["local-", "local-forged", "agent-attempt:local-e0000000-0000-4000-8000-000000000004"]) {
      await assert.rejects(supervisor.acquire({ ...ACQUIRE, attemptId }), /DESKTOP_CONTROL_REQUEST_INVALID/u);
    }
    await assert.rejects(
      supervisor.acquire({ ...ACQUIRE, attemptId: "not-an-attempt-id" }),
      /DESKTOP_CONTROL_REQUEST_INVALID/u,
    );
    await assert.rejects(
      supervisor.acquire({ ...ACQUIRE, agentId: "" }),
      /DESKTOP_CONTROL_REQUEST_INVALID/u,
    );
    await assert.rejects(
      supervisor.acquire({ ...ACQUIRE, idempotencyKey: "has space" }),
      /DESKTOP_CONTROL_REQUEST_INVALID/u,
    );
    await assert.rejects(
      supervisor.acquire({ ...ACQUIRE, taskTitle: "" }),
      /DESKTOP_CONTROL_REQUEST_INVALID/u,
    );
    assert.equal(supervisor.observe().state, "free");
  });

  // Supervisor timers are unref'd so they never hold the sidecar open; keep these cases alive.
  const keepAlive = setInterval(() => undefined, 1_000);
  try {
  await assertContractCase("ADR-255: control passes to waiters in arrival order when it frees", async () => {
    const supervisor = new DesktopControlSupervisor();
    const agent = (index) => ({ attemptId: `attempt:eeeeeeee-0000-4000-8000-${String(index).padStart(12, "0")}`,
      agentId: `agent-${index}`, idempotencyKey: `lease-${index}` });
    assert.equal((await supervisor.acquire(agent(0))).granted, true);
    const order = [];
    const first = supervisor.waitForLease({ ...agent(1), timeoutMs: 5_000 }).then((lease) => { order.push(1); return lease; });
    const second = supervisor.waitForLease({ ...agent(2), timeoutMs: 5_000 }).then((lease) => { order.push(2); return lease; });
    // A late polling caller cannot jump the queue when control frees.
    assert.equal((await supervisor.acquire(agent(3))).granted, false);
    assert.equal(supervisor.observe().waiters, 3);
    await supervisor.release({ attemptId: agent(0).attemptId });
    const granted = await first;
    assert.equal(granted.granted, true);
    assert.equal(supervisor.observe().controller?.agentId, "agent-1");
    assert.equal((await supervisor.acquire(agent(3))).granted, false, "the polling caller keeps its later place");
    await supervisor.release({ attemptId: agent(1).attemptId });
    assert.equal((await second).granted, true);
    await supervisor.release({ attemptId: agent(2).attemptId });
    assert.equal((await supervisor.acquire(agent(3))).granted, true, "the promoted polling waiter holds control");
    assert.deepEqual(order, [1, 2]);
  });

  await assertContractCase("ADR-255: a wait ends on timeout or cancellation and leaves the queue", async () => {
    const supervisor = new DesktopControlSupervisor();
    await supervisor.acquire(ACQUIRE);
    await assert.rejects(supervisor.waitForLease({ ...SECOND, timeoutMs: 20 }), /DESKTOP_CONTROL_WAIT_TIMEOUT/u);
    assert.equal(supervisor.observe().waiters, 0);
    const controller = new AbortController();
    const cancelled = supervisor.waitForLease({ ...SECOND, timeoutMs: 5_000, signal: controller.signal });
    assert.equal(supervisor.observe().waiters, 1);
    controller.abort();
    await assert.rejects(cancelled, /DESKTOP_CONTROL_WAIT_CANCELLED/u);
    assert.equal(supervisor.observe().waiters, 0);
    await supervisor.release({ attemptId: ACQUIRE.attemptId });
    assert.equal(supervisor.observe().state, "free", "a departed waiter is never granted control");
  });

  await assertContractCase("ADR-410: a wait that keeps its place stays queued after its timeout and resumes in the same position", async () => {
    let milliseconds = 0;
    const supervisor = new DesktopControlSupervisor({ now: () => new Date(milliseconds).toISOString(), nowMs: () => milliseconds });
    const THIRD = { attemptId: "attempt:cccccccc-0000-4000-8000-000000000003", agentId: "agent-three", idempotencyKey: "desktop-lease-3" };
    await supervisor.acquire(ACQUIRE);
    await assert.rejects(supervisor.waitForLease({ ...SECOND, timeoutMs: 20, keepPlace: true }), /DESKTOP_CONTROL_WAIT_TIMEOUT/u);
    assert.equal(supervisor.observe().waiters, 1, "the timed-out caller keeps its place");
    const third = supervisor.waitForLease({ ...THIRD, timeoutMs: 5_000 });
    const resumed = supervisor.waitForLease({ ...SECOND, timeoutMs: 5_000, keepPlace: true });
    assert.equal(supervisor.observe().waiters, 2, "waiting again resumes the kept place rather than queueing twice");
    await supervisor.release({ attemptId: ACQUIRE.attemptId });
    assert.equal((await resumed).granted, true, "the kept place is served before the later caller");
    assert.equal(supervisor.observe().controller?.agentId, "agent-two");
    await supervisor.release({ attemptId: SECOND.attemptId });
    assert.equal((await third).granted, true);
    // A kept place nobody resumes within the heartbeat window leaves the queue rather than taking control.
    await assert.rejects(supervisor.waitForLease({ ...SECOND, timeoutMs: 20, keepPlace: true }), /DESKTOP_CONTROL_WAIT_TIMEOUT/u);
    assert.equal(supervisor.observe().waiters, 1);
    milliseconds += 20_000;
    await supervisor.renew({ attemptId: THIRD.attemptId });
    milliseconds += 20_000;
    await supervisor.release({ attemptId: THIRD.attemptId });
    assert.deepEqual([supervisor.observe().state, supervisor.observe().waiters], ["free", 0]);
  });

  await assertContractCase("ADR-255: polling waiters that stop asking leave the queue", async () => {
    let milliseconds = 0;
    const supervisor = new DesktopControlSupervisor({ now: () => new Date(milliseconds).toISOString(), nowMs: () => milliseconds });
    await supervisor.acquire(ACQUIRE);
    for (let index = 0; index < 8; index += 1) {
      await supervisor.acquire({ attemptId: `attempt:ffffffff-0000-4000-8000-${String(index).padStart(12, "0")}`,
        agentId: `agent-${index}`, idempotencyKey: `lease-${index}` });
    }
    milliseconds += 20_000;
    await supervisor.renew({ attemptId: ACQUIRE.attemptId });
    milliseconds += 20_000;
    await supervisor.release({ attemptId: ACQUIRE.attemptId });
    assert.equal(supervisor.observe().state, "free", "stale waiters are dropped rather than granted");
    assert.equal(supervisor.observe().waiters, 0);
    assert.equal((await supervisor.acquire(SECOND)).granted, true, "a full queue of departed agents no longer blocks new ones");
  });

  await assertContractCase("ADR-255: a crashed holder hands control to a waiting agent", async () => {
    const supervisor = new DesktopControlSupervisor();
    await supervisor.acquire(ACQUIRE);
    // Real clock: the holder never renews; the waiter is woken at its heartbeat deadline.
    const started = Date.now();
    const lease = await supervisor.waitForLease({ ...SECOND, timeoutMs: 40_000 });
    assert.equal(lease.granted, true);
    assert.ok(Date.now() - started >= 29_000, "control passed only after the heartbeat window");
    assert.equal(supervisor.observe().controller?.agentId, "agent-two");
  });

  await assertContractCase("ADR-255: stop ends every wait and notifies stop listeners", async () => {
    const supervisor = new DesktopControlSupervisor();
    await supervisor.acquire(ACQUIRE);
    let stopped = 0;
    supervisor.onStop(() => { stopped += 1; });
    const waiting = supervisor.waitForLease({ ...SECOND, timeoutMs: 5_000 });
    await supervisor.stop();
    await assert.rejects(waiting, /DESKTOP_CONTROL_STOPPED/u);
    assert.equal(stopped, 1);
    assert.equal(supervisor.observe().state, "free");
  });
  } finally {
    clearInterval(keepAlive);
  }
}
