import assert from "node:assert/strict";
import test from "node:test";
import { benchmark, summarize } from "../benchmark-outcomes.mjs";

test("performance counts failures but never credits them as fast completions", () => {
  assert.deepEqual(summarize([
    { mode: "direct", accepted: true, elapsedMs: 8 },
    { mode: "direct", accepted: true, elapsedMs: 2 },
    { mode: "direct", accepted: false, elapsedMs: 1 },
    { mode: "orchestra", accepted: false },
  ]), {
    direct: { attempted: 3, accepted: 2, medianAcceptedMs: 5 },
    orchestra: { attempted: 1, accepted: 0, medianAcceptedMs: null },
  });
});

test("invalid sizes fail before creating a repository", async () => {
  for (const options of [{ rounds: 0 }, { rounds: 101 }, { files: -1 }, { files: 1.25 }, { files: 10001 }]) {
    await assert.rejects(benchmark(options), { benchmarkCode: "INVALID_BENCHMARK_OPTIONS" });
  }
});

test("identical initial commits produce the same verified result via CLI and settled Task", async () => {
  const { runs: [direct, task] } = await benchmark({ files: 4 });
  assert.equal(direct.accepted, true, direct.reason);
  assert.equal(task.accepted, true, task.reason);
  assert.match(task.tree, /^[a-f0-9]{40,64}$/u);
  assert.equal(task.base, direct.base);
  assert.equal(task.tree, direct.tree);
  for (const sample of [direct, task]) {
    assert.ok(sample.firstResultMs <= sample.verifiedEditMs);
    assert.ok(sample.verifiedEditMs <= sample.committedMs);
    assert.ok(sample.committedMs <= sample.elapsedMs);
  }
  assert.ok(task.directoryMs >= 0 && task.checkoutMs > 0);
  assert.ok(task.dispatchMs <= task.firstResultMs);
  assert.ok(task.committedMs <= task.receiptMs && task.receiptMs <= task.closedMs && task.closedMs <= task.elapsedMs);
});

test("a worker exit alone cannot count as a verified outcome", async () => {
  const { runs } = await benchmark({ worker: async () => {} });
  for (const run of runs) {
    assert.equal(run.accepted, false);
    assert.equal(run.reason, "WRONG_RESULT");
  }
});

test("checkout probe exercises joining and resuming with an uncommitted edit", async () => {
  const { runs: [run] } = await benchmark({ files: 4, checkouts: true });
  assert.equal(run.accepted, true, run.reason);
  assert.ok(run.freshMs >= 0 && run.joinMs >= 0 && run.resumeMs >= 0);
});
