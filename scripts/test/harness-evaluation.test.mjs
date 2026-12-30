/** Offline checks for the One shot benchmark. No accounts or model turns. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { collectNativeDesignEvidence, evaluateHarnessRun, harnessBudget } from "../harness-evaluation.mjs";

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

test("permission timing excludes delayed collection of a decision and still merges overlapping waits", () => {
  const events = [
    { requestId: "a", observedAt: new Date(1120).toISOString(), code: "ACP_TOOL_PERMISSION_ALLOWED", durationMs: 27 },
    { requestId: "b", observedAt: new Date(370).toISOString(), code: "ACP_TOOL_PERMISSION_WAITING" },
    { requestId: "a", observedAt: new Date(350).toISOString(), code: "ACP_TOOL_PERMISSION_WAITING" },
    { requestId: "b", observedAt: new Date(1150).toISOString(), code: "ACP_TOOL_PERMISSION_ALLOWED", durationMs: 15 },
  ];
  assert.equal(harnessBudget(events, 0, 1200, 1).permissionMs, 35);
  assert.equal(harnessBudget([events[0]], 0, 1200, 1).permissionMs, 27);
  const sameBatch = { ...events[2], observedAt: events[0].observedAt };
  assert.equal(harnessBudget([sameBatch, events[0]], 0, 1120, 1).permissionMs, 27);
  assert.equal(harnessBudget([{ ...events[0], durationMs: -1 }, events[2]], 0, 1200, 1).permissionMs, 770);
});

test("a cancelled design is distinct from a missing product report and cannot pass as a delivery", async () => {
  const receipts = [...run.receipts, { id: "design", policy: "workspaceChanges", workKind: "design", resolution: "WONT_DO" }];
  const result = await evaluateHarnessRun(scenario, { ...run, tasks: ["CLOSED", "CLOSED"], receipts },
    async (_, path) => data[path]);
  assert.equal(result.outcome, "incomplete");
  assert.deepEqual(result.gaps, ["cancelled-design"]);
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

test("automatic playtests count only responses bound to an unchanged delivered page", async () => {
  const referenceId = "playtest:v1:" + "b".repeat(64);
  const interaction = { name: "visual-interaction", required: true, referenceId, outcome: "passed", files: ["output/index.html"] };
  const row = { ...run.receipts[0], report: { ...report, checks: [...report.checks, interaction] } };
  const grade = (record, read = load) => evaluateHarnessRun(scenario, { ...run, receipts: [record] }, read);
  assert.equal((await grade(row)).playtestProofs, 0);
  const confirmed = { ...row, checkRefs: [proof, referenceId] };
  const result = await grade(confirmed);
  assert.equal(result.playtestProofs, 1);
  const second = { ...report.files[0], path: "output/help.html", referenceId: "help" };
  const multi = { ...confirmed, files: [...confirmed.files, second.path], evidenceRefs: [...confirmed.evidenceRefs, "help"],
    report: { ...report, files: [...report.files, second],
      checks: [...report.checks, { ...interaction, files: [second.path, ...interaction.files] }] } };
  assert.equal((await grade(multi, (source, path) => path === second.path ? html : load(source, path))).playtestProofs, 1);
  assert.equal(result.interactions, "unverified");
  assert.equal((await grade(confirmed, async () => Buffer.from("different"))).playtestProofs, 0);
  assert.equal((await grade({ ...confirmed, files: ["output/scene.blend"] })).playtestProofs, 0);
});

test("the grader opens exact revisions and separates delivery from playtesting", async () => {
  const result = await evaluateHarnessRun(scenario, run, load);
  assert.equal(result.outcome, "delivery-verified");
  assert.equal(result.files, 2);
  assert.equal(result.sceneProofs, 1);
  assert.equal(result.interactions, "unverified");
  const unplanned = await evaluateHarnessRun(scenario, { ...run, phases: undefined }, load);
  assert.ok(unplanned.gaps.includes("missing-plan"));
});

test("a retained submission cannot turn a cancelled or failed Task into a delivery", async () => {
  for (const resolution of ["WONT_DO", "FAILED", "SUPERSEDED"]) {
    const copy = structuredClone(run);
    Object.assign(copy.receipts[0], { resolution, workKind: "design" });
    const score = await evaluateHarnessRun(scenario, copy, load);
    assert.ok(score.gaps.includes(resolution === "WONT_DO" ? "cancelled-design" : "undelivered-task"));
    assert.equal(score.files, 0);
  }
});

test("a scene viewer or a design handoff cannot stand in for the tested page", async () => {
  for (const path of ["output/three-d/scene/index.html", "output/context.html", "output/design.html"]) {
    const copy = structuredClone(run);
    const row = copy.receipts[0];
    if (path.endsWith("design.html")) row.workKind = "design";
    row.report.files[0].path = row.report.checks[0].files[0] = row.files[0] = path;
    const score = await evaluateHarnessRun(scenario, copy, async (_, name) => name === path ? html : data[name]);
    assert.deepEqual(score.gaps, ["no-tested-page"]);
    assert.equal(score.sceneProofs, 1);
  }
});

test("a native check needs this Task's stored proof and independently read, exact, nonempty design screens", async () => {
  const projectId = "bench-dog-test";
  const hash = (input) => createHash("sha256").update(input).digest("hex");
  const view = { name: "dog", revision: 6, screens: [{ id: "park", html: "<p>Playing</p>" }],
    savedBy: "subagent", savedByAgent: "builder" };
  const name = "Saved design and interaction specification";
  const detailsHash = hash("Designs/dog revision 6: inspected park.");
  const content = '{"name":"dog","revision":6,"savedBy":"subagent","savedByAgent":"builder","screens":[{"html":"<p>Playing</p>","id":"park"}]}';
  const referenceId = "design:v1:dog:6:" + hash(JSON.stringify([projectId, "native", "attempt", 0, name, true,
    "passed", detailsHash, "dog", 6, ["park"], "sha256:" + hash(content)]));
  const native = {
    id: "native", workKind: "design", policy: "workspaceChanges", resolution: "COMPLETED", checkRefs: [referenceId],
    report: { taskId: "native", attemptId: "attempt", files: [],
      checks: [{ name, outcome: "passed", required: true, referenceId, detailsHash, files: [] }] },
  };
  const read = async (name, revision) => {
    assert.deepEqual([name, revision], ["dog", 6]);
    return { ...view, history: [] };
  };
  const designs = await collectNativeDesignEvidence([native], read);
  assert.deepEqual(designs, [{ name: "dog", revision: 6, screens: ["park"], digest: "sha256:" + hash(content) }]);
  for (const design of [undefined, { ...view, revision: 7 }, { ...view, pendingScreens: ["park"] },
    { ...view, savedBy: "human" }, { ...view, screens: [] }]) {
    assert.deepEqual(await collectNativeDesignEvidence([native], async () => design), []);
  }
  const verified = { ...run, projectId, designs, tasks: ["CLOSED", "CLOSED"], receipts: [native, ...run.receipts] };
  assert.equal((await evaluateHarnessRun(scenario, verified, load)).outcome, "delivery-verified");
  const changed = await collectNativeDesignEvidence([native], async () => ({ ...view, screens: [{ id: "park", html: "<p>Other</p>" }] }));
  for (const mutate of [
    r => r.designs = changed, r => r.projectId = "other", r => r.receipts[0].workKind = "implementation",
    r => r.receipts[0].report.attemptId = "other", r => r.receipts[0].report.taskId = r.receipts[0].id = "other",
    r => r.receipts[0].checkRefs = [], r => r.receipts[0].report.checks[0].kind = "browser",
    r => r.receipts[0].report.checks[0].detailsHash = hash("other"),
    r => r.receipts[0].report.checks[0].referenceId = r.receipts[0].checkRefs[0] = "owner-check:claim",
  ]) {
    const copy = structuredClone(verified);
    mutate(copy);
    assert.deepEqual((await evaluateHarnessRun(scenario, copy, load)).gaps, ["unverified-check"]);
  }
  const output = { ...native, policy: "projectOutput", report: { ...native.report, reportOnly: true } };
  const withOutput = { ...verified, receipts: [output, ...run.receipts] };
  assert.deepEqual(await collectNativeDesignEvidence([output], read), designs);
  assert.equal((await evaluateHarnessRun(scenario, withOutput, load)).outcome, "delivery-verified");
  assert.deepEqual((await evaluateHarnessRun({ id: "pond" }, { ...run, projectId, designs, receipts: [output] }, load)).gaps, ["no-tested-page"]);
  for (const alter of [
    row => row.report.reportOnly = false,
    row => row.workKind = "implementation",
    row => row.report.files = [{ path: "output/game.html" }],
    row => row.report.checks[0].detailsHash = hash("another revision"),
  ]) {
    const copy = structuredClone(withOutput);
    alter(copy.receipts[0]);
    const result = await evaluateHarnessRun(scenario, copy, load);
    assert.ok(result.gaps.includes("unverified-check"));
    assert.ok(result.gaps.includes("missing-revision"));
  }
  const alone = { ...run, projectId, designs, receipts: [native] };
  assert.deepEqual((await evaluateHarnessRun({ id: "pond" }, alone, load)).gaps, ["no-tested-page"]);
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
