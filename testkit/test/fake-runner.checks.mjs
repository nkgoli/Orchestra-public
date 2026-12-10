/** Contract cases for scripted runner outcomes without starting a process. */

import assert from "node:assert/strict";
import {
  FakeCancellationError,
  FakeClock,
  FakeRunner,
  ScriptExhaustedError,
  ScriptedFault,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks progress duplication, required terminal results, fault certainty/retryability, and fake-clock cancellation. */
export async function verifyContract() {

  /** Requires a ScriptedFault with the exact code, retryability, and outcome-certainty fields for this case. */
  async function assertFault(promise, expected) {
    await assert.rejects(promise, (error) => {
      assert.ok(error instanceof ScriptedFault);
      assert.equal(error.code, expected.code);
      assert.equal(error.retryable, expected.retryable);
      assert.equal(error.outcomeKnown, expected.outcomeKnown);
      return true;
    });
  }
  await assertContractCase("baseline 22.2: FakeRunner scripts progress, duplicate delivery, and result", async () => {
    const runner = new FakeRunner({
      clock: new FakeClock(),
      scripts: [
        [
          {
            kind: "emit",
            event: { type: "progress", command: "test", state: "running" },
          },
          { kind: "duplicate" },
          {
            kind: "result",
            result: {
              exitCode: 0,
              isolation: "windows_job_object",
              diff: "diff --git a/a b/a",
            },
          },
        ],
      ],
    });
    const request = { attemptId: "attempt-1", fencingToken: 7 };
    const events = [];

    const result = await runner.run(request, {
      onEvent: (event) => events.push(event),
    });

    assert.deepEqual(events, [
      { type: "progress", command: "test", state: "running" },
      { type: "progress", command: "test", state: "running" },
    ]);
    assert.deepEqual(result, {
      exitCode: 0,
      isolation: "windows_job_object",
      diff: "diff --git a/a b/a",
    });
    assert.deepEqual(runner.requests, [request]);
  });

  await assertContractCase("baseline 22.2: FakeRunner scripts stale fence, lease loss, and crash semantics", async () => {
    const runner = new FakeRunner({
      clock: new FakeClock(),
      scripts: [
        [{ kind: "stale_fence" }],
        [{ kind: "lease_lost" }],
        [{ kind: "crash" }],
      ],
    });

    await assertFault(runner.run({ attemptId: "stale" }), {
      code: "STALE_FENCE",
      retryable: false,
      outcomeKnown: true,
    });
    await assertFault(runner.run({ attemptId: "lease" }), {
      code: "LEASE_LOST",
      retryable: true,
      outcomeKnown: true,
    });
    await assertFault(runner.run({ attemptId: "crash" }), {
      code: "RUNNER_CRASHED",
      retryable: false,
      outcomeKnown: false,
    });
  });

  await assertContractCase("baseline 22.2: FakeRunner scripts resource failures and requires terminal outcomes", async () => {
    const runner = new FakeRunner({
      clock: new FakeClock(),
      scripts: [
        [
          {
            kind: "fail",
            code: "DISK_EXHAUSTED",
            message: "scripted disk limit",
            retryable: false,
            outcomeKnown: true,
          },
        ],
        [{ kind: "emit", event: { type: "progress", state: "orphaned" } }],
      ],
    });

    await assertFault(runner.run({ attemptId: "disk" }), {
      code: "DISK_EXHAUSTED",
      retryable: false,
      outcomeKnown: true,
    });
    await assert.rejects(
      runner.run({ attemptId: "no-terminal" }),
      ScriptExhaustedError,
    );
  });

  await assertContractCase("baseline 22.2: FakeRunner waits and cancels only through FakeClock", async () => {
    const clock = new FakeClock();
    const runner = new FakeRunner({
      clock,
      scripts: [
        [
          { kind: "wait", durationMs: 40 },
          { kind: "result", result: { exitCode: 0 } },
        ],
        [
          { kind: "wait", durationMs: 40 },
          { kind: "result", result: { exitCode: 0 } },
        ],
      ],
    });

    const delayed = runner.run({ attemptId: "delayed" });
    assert.equal(clock.pendingSleeps, 1);
    clock.advanceBy(40);
    assert.deepEqual(await delayed, { exitCode: 0 });

    const controller = new AbortController();
    const cancelled = runner.run(
      { attemptId: "cancelled" },
      { signal: controller.signal },
    );
    controller.abort("budget stopped");
    await assert.rejects(cancelled, (error) => {
      assert.ok(error instanceof FakeCancellationError);
      assert.equal(error.reason, "budget stopped");
      return true;
    });
  });
}
