/** Offline serial scheduling and failure coverage. No provider, service, persistent state or subprocess. */
import assert from "node:assert/strict";
import test from "node:test";
import { runSeries } from "../harness-series.mjs";

const basic = ["--provider", "codex", "--rounds", "2"];
const live = ["--live", ...basic, "--provider", "claude", "--cases", "dog,quiz"];
const value = (args, option) => args[args.indexOf(option) + 1];

function receipts(args) {
  const provider = value(args, "--provider"), project = value(args, "--cases");
  return [
    { stage: "brief", project },
    { stage: "runtime-cleanup", hosts: 1, unconfirmed: 0 },
    { stage: "closed", stopped: true },
    { project, provider, messages: 1, outcome: "delivery-verified", interactions: "passed" },
  ];
}

test("dry planning is the default even with the live environment enabled", async () => {
  const output = [];
  const result = await runSeries(basic, { optIn: "1", execute: assert.fail, emit: row => output.push(row) });
  assert.equal(result.status, "planned");
  assert.deepEqual(output, [{ stage: "series-plan", live: false, providers: ["codex"], rounds: 2,
    cases: ["dog", "quiz", "koi", "aquarium"], planned: 8, autoApprove: true }]);
});

test("reject the full schedule before spending on any earlier valid project", async () => {
  let launches = 0;
  const execute = async () => { launches++; };
  await assert.rejects(runSeries(live, { optIn: "0", execute }), /LIVE_OPT_IN_REQUIRED/u);
  for (const args of [
    ["--rounds", "2"], ["--provider", "codex"], [...basic, "--provider", "codex"],
    [...basic, "--provider", "unknown"], [...basic, "--cases", "dog,unknown"], [...basic, "--cases", "dog,dog"],
    [...basic, "--cases", ""], [...basic, "--rounds", "1"], [...basic, "--cases", "quiz", "--fish-name", "bad name"],
    [...basic, "--quiz-name", "x;y"], [...basic, "--prompt", "extra"], [...basic, "extra"],
    ...["0", "-1", "1.5", "1e2", "9007199254740992"].map(n => ["--provider", "muse", "--rounds", n]),
  ]) await assert.rejects(runSeries(["--live", ...args], { optIn: "1", execute }));
  assert.equal(launches, 0);
});

test("run one child per project in round and provider order, passing only validated options", async () => {
  const output = [], calls = [];
  const flags = ["--quiz-name", "EZTest", "--fish-name", "Kaede", "--no-auto-approve"];
  let active = 0;
  const result = await runSeries([...live, ...flags], {
    optIn: "1", emit: row => output.push(row),
    async execute(args, record) {
      assert.equal(output[0].stage, "series-plan");
      assert.equal(++active, 1);
      calls.push(args);
      for (const row of receipts(args)) record({ ...row, private: "do-not-forward" });
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return 0;
    },
  });
  const round = ["codex", "claude"].flatMap(provider => ["dog", "quiz"].map(project =>
    ["--live", "--provider", provider, "--cases", project, ...flags]));
  assert.deepEqual(calls, [...round, ...round]);
  assert.equal(result.status, "complete");
  assert.equal(result.attempted, 8);
  assert.equal(result.missing, 0);
  assert.ok(result.coverage.every(row => row.passed === 2 && row.delivered === 2 && row.missing === 0));
  assert.equal(output.length, 18);
  assert.equal(output[0].autoApprove, false);
  assert.doesNotMatch(JSON.stringify(output), /do-not-forward|EZTest|Kaede/u);
});

test("stop on process or cleanup failure, retain observed grades and include all missing projects", async () => {
  for (const corrupt of [
    () => 1, () => null, () => { throw Error("fixture failure"); },
    rows => { rows.splice(1, 1); }, rows => { rows[1].unconfirmed = 1; },
    rows => { rows.splice(2, 1); }, rows => { rows[2].stopped = false; },
    rows => { rows.push(rows[1]); }, rows => { rows[3].outcome = "incomplete"; },
    rows => { rows[3].interactions = "failed"; }, rows => { rows[3].messages = 2; },
    rows => { rows[3].provider = "muse"; }, rows => { rows.push(rows[3]); }, rows => { rows.pop(); },
  ]) {
    let calls = 0;
    const result = await runSeries(live, { optIn: "1", async execute(args, record) {
      const rows = receipts(args);
      const code = ++calls === 2 ? corrupt(rows) : 0;
      rows.forEach(record);
      return code === undefined ? 0 : code;
    } });
    assert.equal(calls, 2);
    assert.equal(result.status, "stopped");
    assert.equal(result.planned, 8);
    assert.equal(result.coverage[0].passed, 1);
    assert.equal(result.coverage[2].missing, 2);
    assert.equal(result.missing, result.coverage.reduce((sum, row) => sum + row.missing, 0));
    assert.ok([6, 7].includes(result.missing));
  }
});

test("a launch error stops before any later project and leaves the full missing count", async () => {
  const result = await runSeries(live, { optIn: "1", execute() { throw Error("private detail"); } });
  assert.equal(result.reason, "HARNESS_FAILED");
  assert.equal(result.attempted, 1);
  assert.equal(result.missing, 8);
  assert.doesNotMatch(JSON.stringify(result), /private detail/u);
});

test("unknown outcomes remain measured separately and do not trigger paid retries", async () => {
  const result = await runSeries(live, { optIn: "1", async execute(args, record) {
    const rows = receipts(args);
    rows[3].interactions = rows[3].project === "dog" ? "unsupported" : "inconclusive";
    rows.forEach(record);
    return 0;
  } });
  assert.equal(result.status, "inconclusive");
  assert.equal(result.attempted, 8);
  assert.equal(result.missing, 0);
  assert.equal(result.coverage[0].unsupported, 2);
  assert.equal(result.coverage[1].inconclusive, 2);
  assert.ok(result.coverage.every(row => !row.passed && !row.failed));
});

test("interruption waits for the active harness and prevents the next launch", async () => {
  const controller = new AbortController();
  const result = await runSeries(live, { optIn: "1", signal: controller.signal, async execute(args, record) {
    controller.abort();
    receipts(args).forEach(record);
    return 0;
  } });
  assert.equal(result.reason, "INTERRUPTED");
  assert.equal(result.attempted, 1);
  assert.equal(result.missing, 7);
});
