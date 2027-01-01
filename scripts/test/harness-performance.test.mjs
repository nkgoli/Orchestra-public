/** The offline gate checks processing cost and production operation counts independently. */
import assert from "node:assert/strict";
import test from "node:test";
import { checkSamples } from "../check-harness-performance.mjs";

const scenario = { name: "admission", ceilingMs: 10, expected: { launches: 1, ready: 32 } };
const samples = (...times) => times.map(ms => ({ ms, counts: { ...scenario.expected } }));

test("the median ignores occasional scheduler spikes and includes the exact ceiling", () => {
  const measured = checkSamples(scenario, samples(10, 90, 8, 100, 3, 9, 11));
  assert.equal(measured.medianMs, 10);
  assert.deepEqual(measured.counts, scenario.expected);
});

test("a sustained slowdown fails even if rounding would hide it", () => {
  assert.throws(() => checkSamples(scenario, samples(1, 11, 2, 10.0001, 9, 12, 15)), /admission median .* exceeds 10 ms/u);
});

test("one fast but incomplete or duplicated operation fails the whole workload", () => {
  for (const counts of [{ launches: 1, ready: 31 }, { launches: 2, ready: 32 }, undefined]) {
    const run = samples(1, 2, 3, 4, 5, 6, 7);
    run[0].counts = counts;
    assert.throws(() => checkSamples(scenario, run), assert.AssertionError);
  }
});

test("a short run and unusable timing samples cannot pass", () => {
  assert.throws(() => checkSamples(scenario, samples(1, 2, 3)), /requires 7 measurements/u);
  for (const bad of [0, -1, Infinity, NaN, undefined, "5"]) {
    assert.throws(() => checkSamples(scenario, samples(1, 2, 3, 4, 5, 6, bad)), /invalid measurement/u);
  }
});
