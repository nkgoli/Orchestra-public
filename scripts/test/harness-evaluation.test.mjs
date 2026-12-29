/** Offline checks for the One shot benchmark. No accounts or model turns. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { evaluateHarnessRun, harnessBudget } from "../harness-evaluation.mjs";

test("observation allows for concurrent and open permission waits, with an absolute ceiling", () => {
  const minute = 60_000;
  const event = (requestId, at, status) => ({
    requestId,
    observedAt: new Date(at * minute).toISOString(),
    code: "ACP_TOOL_PERMISSION_" + status,
  });
  const records = [
    event("a", 15, "ALLOWED"),
    event("b", 10, "WAITING"),
    event("a", 5, "WAITING"),
    event("b", 17, "STOPPED"),
    event("c", 39, "WAITING"),
  ];
  assert.deepEqual(harnessBudget(records, 0, 41 * minute, 12), { permissionMs: 14 * minute, exhausted: false });
  assert.equal(harnessBudget(records, 0, 60 * minute, 12).exhausted, true);
  assert.equal(harnessBudget(records, 0, 41 * minute, 49).exhausted, true);
  assert.equal(harnessBudget([], 0, 40 * minute, 1).exhausted, true);
  assert.equal(harnessBudget([{ ...records[0], durationMs: minute }], 0, 40 * minute, 1).permissionMs, minute);
});

const scenario = { id: "pond", blender: true };
const html = Buffer.from("<html><body><canvas></canvas></body></html>");
const data = { "output/index.html": html, "output/scene.blend": Buffer.from("BLENDER-v402-test") };
const proof = "scene-mcp:v1:" + "a".repeat(64);
const report = {
  taskId: "task:1",
  attemptId: "a",
  files: Object.entries(data).map(([path, bytes]) => ({
    path,
    referenceId: path,
    digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
  })),
  checks: [{ name: "creative-3d", referenceId: proof, outcome: "passed", required: true, files: Object.keys(data) }],
};
const run = {
  project: "pond",
  mode: "oneShot",
  openingMessages: 1,
  result: "settled",
  accepted: true,
  phases: ["done"],
  tasks: ["CLOSED"],
  receipts: [
    {
      id: report.taskId,
      policy: "projectOutput",
      report,
      checkRefs: [proof],
      evidenceRefs: Object.keys(data),
      files: Object.keys(data),
      source: { workItemId: report.taskId, submissionId: "s", outputRevision: "r" },
    },
  ],
};
const load = async (source, path) => (source.outputRevision === "r" ? data[path] : undefined);

test("the grader opens exact revisions and separates delivery from playtesting", async () => {
  const result = await evaluateHarnessRun(scenario, run, load);
  assert.equal(result.outcome, "delivery-verified");
  assert.equal(result.files, 2);
  assert.equal(result.sceneProofs, 1);
  assert.equal(result.interactions, "unverified");
  const unplanned = await evaluateHarnessRun(scenario, { ...run, phases: undefined }, load);
  assert.ok(unplanned.gaps.includes("missing-plan"));
});

test("workspace checks open the reported commit and refuse mismatched bytes", async () => {
  const copy = structuredClone(run);
  const commitSha = "b".repeat(40);
  const row = copy.receipts[0];
  row.policy = "workspaceChanges";
  row.report.repositoryChanges = { mode: "commit", commitSha };
  delete row.source;
  const score = await evaluateHarnessRun({ id: "pond" }, copy, async (source, path) => {
    assert.deepEqual(source, { commit: commitSha });
    return data[path];
  });
  assert.equal(score.outcome, "delivery-verified");
  delete row.report.repositoryChanges;
  const missing = await evaluateHarnessRun({ id: "pond" }, copy, load);
  assert.ok(missing.gaps.includes("missing-revision"));
  row.report.repositoryChanges = { mode: "commit", commitSha };
  const changed = await evaluateHarnessRun({ id: "pond" }, copy, async () => Buffer.from("modified"));
  assert.ok(changed.gaps.includes("changed-file"));
});

test("extra coaching, a stale revision, failed checks and unbacked claims cannot pass", async () => {
  for (const change of [
    (r) => r.openingMessages++,
    (r) => r.phases.push("active"),
    (r) => (r.receipts[0].source.outputRevision = "other"),
    (r) => (r.receipts[0].report.checks[0].outcome = "failed"),
    (r) => (r.receipts[0].report.files[0].digest = "wrong"),
    (r) => (r.receipts[0].report.checks[0].files = []),
    (r) => (r.receipts[0].report.taskId = "other"),
    (r) => r.receipts[0].evidenceRefs.pop(),
    (r) => r.receipts[0].checkRefs.pop(),
    (r) => r.receipts[0].files.pop(),
    (r) => (r.receipts[0].report.checks[0].referenceId = r.receipts[0].checkRefs[0] = "owner-check:unverified"),
  ]) {
    const copy = structuredClone(run);
    change(copy);
    assert.equal((await evaluateHarnessRun(scenario, copy, load)).outcome, "incomplete");
  }
});
