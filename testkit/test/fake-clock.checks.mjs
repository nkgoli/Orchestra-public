/** Contract cases for advancing and cancelling fake sleeps without waiting for wall-clock time. */

import assert from "node:assert/strict";
import { FakeCancellationError, FakeClock } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks deadline ordering, cancellation cleanup, and rejection of backwards or invalid clock advances. */
export async function verifyContract() {
  await assertContractCase("baseline 22.2: FakeClock advances sleeps without wall-clock time", async () => {
    const clock = new FakeClock(1_000);
    let firstResolved = false;
    let secondResolved = false;

    const first = clock.sleep(20).then(() => {
      firstResolved = true;
    });
    const second = clock.sleep(10).then(() => {
      secondResolved = true;
    });

    assert.equal(clock.nowMs(), 1_000);
    assert.equal(clock.pendingSleeps, 2);

    clock.advanceBy(9);
    await Promise.resolve();
    assert.equal(firstResolved, false);
    assert.equal(secondResolved, false);

    clock.advanceBy(1);
    await second;
    assert.equal(secondResolved, true);
    assert.equal(firstResolved, false);
    assert.equal(clock.now().toISOString(), "1970-01-01T00:00:01.010Z");

    clock.advanceTo(1_020);
    await first;
    assert.equal(firstResolved, true);
    assert.equal(clock.pendingSleeps, 0);
  });

  await assertContractCase("baseline 22.2: FakeClock cancellation is deterministic", async () => {
    const clock = new FakeClock();
    const controller = new AbortController();
    const sleep = clock.sleep(50, { signal: controller.signal });

    controller.abort("test cancellation");

    await assert.rejects(sleep, (error) => {
      assert.ok(error instanceof FakeCancellationError);
      assert.equal(error.code, "CANCELLED");
      assert.equal(error.reason, "test cancellation");
      return true;
    });
    assert.equal(clock.pendingSleeps, 0);
    assert.equal(clock.nowMs(), 0);
  });

  await assertContractCase("baseline 22.2: FakeClock rejects backwards and invalid advances", () => {
    const clock = new FakeClock(10);
    assert.throws(() => clock.advanceTo(9), /cannot move backwards/);
    assert.throws(() => clock.advanceBy(-1), /non-negative safe integer/);
    assert.throws(() => new FakeClock(0.5), /safe integer/);
  });
}
