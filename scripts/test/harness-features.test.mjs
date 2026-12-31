/** Regression fixtures for outcome grades and revision-bound offline browser replay. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gradeInteractions, replayAsset, replayDelivery } from "../harness-features.mjs";

const success = width => ({ width, status: "state", features: ["quiz-feedback", "quiz-score", "quiz-retry"].map(id => ({ id, status: "passed" })) });

test("a click, a duplicated phone or a self-reported score cannot stand in for verified multi-step results", () => {
  const rows = [success(1040), success(390)];
  const grade = () => gradeInteractions("quiz", rows);
  assert.equal(grade().interactions, "passed");
  rows[1].features[1].status = "failed";
  assert.equal(grade().interactions, "failed");
  assert.deepEqual(grade().featureResults.map(f => f.status), ["passed", "failed", "passed"]);
  rows[1].status = "missing";
  assert.equal(grade().featureResults[1].phone, "unsupported");
  assert.equal(grade().interactions, "inconclusive");
  rows.push(success(390));
  assert.equal(grade().featureResults[1].phone, "inconclusive");
  assert.equal(gradeInteractions("quiz", rows.map(({ width }) => ({ width, status: "state" })).slice(0, 2)).interactions, "unsupported");
  assert.equal(gradeInteractions("dog", [success(1040), success(390)]).interactions, "inconclusive");
});

test("only an unambiguous tested build can run and every companion must match its digest", async () => {
  const body = Buffer.from("<html>quiz</html>");
  const digest = "sha256:" + createHash("sha256").update(body).digest("hex");
  const files = ["output/index.html", "output/game.js", "output/.env.json", "tests/foo.js"];
  const row = { files };
  const page = { row, path: files[0], bound: new Map(files.map(p => [p, { digest }])), source: {outputRevision:"snapshot"}, witnessed:true };
  let calls = 0;
  const replay = async input => {
    calls++;
    assert.deepEqual(input.files.map(f => f[0]), ["index.html", "game.js"]);
    return [success(1040), success(390)];
  };
  const run = (pages, read = async () => body) => replayDelivery("quiz", pages, read, replay);
  assert.equal((await run([page])).interactions, "passed");
  assert.equal((await run([page,page])).interactions, "inconclusive");
  assert.equal((await run([page], async (_, path) => path.endsWith(".js") ? Buffer.from("changed") : body)).interactions, "inconclusive");
  assert.equal((await run([page], async () => {throw Error("missing");})).interactions, "inconclusive");
  assert.equal(calls,1);
  for (const path of ["../capture.js", ".secrets.json", "a/.cache/s.js", "output/../index.html", "output/screenshots/x.png", "C:\\test.js"])
    assert.equal(replayAsset(path), false);
});
