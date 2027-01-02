/** Offline checks for the One shot benchmark. No accounts or model turns. */
import { namedScenario, measureEfficiency, metricRecords, providerStop } from "../harness-efficiency.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealedWorkspaceReader, workspaceOmitsOutput } from "../../app/src-tauri/scripts/benchmark-output.mjs";
import { prepareBenchmarkApproval } from "../../app/src-tauri/scripts/benchmark-approval.mjs";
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

test("replay resolves only a checked destination of a passive launcher from the exact same submission", async () => {
  const root = "output/index.html", target = "output/app/index.html";
  const files = {
    [root]: Buffer.from('<html><meta http-equiv="refresh" content="0; url=app/index.html"><body><a href="./app/index.html">Open</a>'),
    [target]: html,
    "output/app/main.js": Buffer.from("void 0"),
    "output/other/index.html": html,
  };
  const row = (id, paths) => ({
    id, policy: "projectOutput", files: paths, evidenceRefs: paths, checkRefs: ["owner"],
    source: { workItemId: id, outputRevision: "rev-" + id, submissionId: "sub-" + id },
    report: {
      taskId: id, attemptId: "attempt-" + id,
      files: paths.map(path => ({ path, referenceId: path,
        digest: "sha256:" + createHash("sha256").update(files[path]).digest("hex") })),
      checks: [{ name: "browser", referenceId: "owner", required: true, outcome: "passed", files: paths }],
    },
  });
  const calls = [];
  const replay = (receipts, read = async (_, path) => files[path]) =>
    evaluateHarnessRun({ id: run.project, browserScenario: "quiz" },
      { ...run, receipts, tasks: receipts.map(() => "CLOSED") }, read, undefined, async (input, page) => {
        calls.push({ entry: input.entry, files: input.files.map(([path]) => path), source: page.source });
        return [];
      });
  for (const pages of [[root, target], [target, root]]) {
    const submission = row("one", [...pages, "output/app/main.js"]);
    const score = await replay([submission]);
    assert.equal(score.outcome, "delivery-verified");
    assert.equal(score.playtestProofs, 0);
    assert.equal(score.interactions, "inconclusive");
    assert.deepEqual(calls.pop(), { entry: "app/index.html", files: ["app/index.html", "app/main.js"], source: submission.source });
  }
  await replay([row("first", [root]), row("second", [target])]);
  await replay([row("two", [root, target, "output/other/index.html"])]);
  await replay([row("three", [root, "output/other/index.html"])]);
  const pair = row("four", [root, target]);
  const changed = await replay([pair], async (_, path) => path === target ? Buffer.from("changed") : files[path]);
  assert.ok(changed.gaps.includes("changed-file"));
  assert.deepEqual(calls, []);

  const witness = "playtest:v1:" + "b".repeat(64);
  pair.checkRefs.push(witness);
  pair.report.checks.push({ name: "visual-interaction", referenceId: witness, required: true, outcome: "passed", files: [root] });
  assert.equal((await replay([pair])).playtestProofs, 1);
  assert.equal(calls.pop().entry, "index.html", "a service witness on the launcher cannot certify another page");
});

test("an isolated benchmark enables only its own tool grant before work and records the opt-out", async () => {
  const id = "bench-pond-1234acdf";
  const path = "/projects/" + id + "/tool-permissions";
  for (const enabled of [undefined, false]) {
    const calls = [];
    const request = async (url, body, options) => {
      calls.push(url);
      if (body === undefined) return { projectApproval: { enabled: false, version: 0 } };
      assert.deepEqual(body, { enabled: true, expectedVersion: 0 });
      assert.match(options.key, /^[a-f0-9-]{36}$/u);
      return { enabled: true, version: 1 };
    };
    const projectApproval = await prepareBenchmarkApproval(request, id, enabled);
    const score = await evaluateHarnessRun(scenario, { ...run, projectApproval }, load);
    assert.equal(score.projectApproval, enabled !== false);
    assert.equal(score.messages, 1);
    assert.deepEqual(calls, [path + "?includeAutoApprovals=1", ...(enabled === false ? [] : [path + "/project-approval"])]);
  }
  assert.equal("projectApproval" in await evaluateHarnessRun(scenario, run, load), false);
});

test("the benchmark never overwrites saved decisions or proceeds after a failed grant", async () => {
  const id = "bench-dog-01234567";
  for (const key of ["welcome", "dog", "bench-dog/other-01234567"]) {
    await assert.rejects(prepareBenchmarkApproval(() => assert.fail(), key), /INVALID_BENCHMARK_APPROVAL/u);
  }
  for (const projectApproval of [undefined, { enabled: false, version: 2 }, { enabled: true, version: 1 }]) {
    await assert.rejects(prepareBenchmarkApproval(async (_, body) => {
      assert.equal(body, undefined);
      return { projectApproval };
    }, id), /EXPECTED_FRESH_PROJECT_APPROVAL/u);
  }
  await assert.rejects(prepareBenchmarkApproval(async (_, body) => body
    ? { enabled: false, version: 2 }
    : { projectApproval: { enabled: false, version: 0 } }, id), /BENCHMARK_APPROVAL_REFUSED/u);
});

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

test("only a root listing for this exact commit can establish that Git omits Output", async () => {
  const commit = "1".repeat(40);
  const id = "bench-test-abcdef01";
  const absent = { commitSha: commit, entries: [{ path: "index.html", kind: "file" }] };
  const read = async path => {
    assert.equal(path, "/projects/" + id + "/workspace/tree?commit=" + commit);
    return absent;
  };
  assert.equal(await workspaceOmitsOutput(read, id, commit), true);
  for (const tree of [undefined, {}, { ...absent, commitSha: "2".repeat(40) }, { ...absent, entries: [{}] },
    { ...absent, entries: [{ path: "not-a-root/file", kind: "file" }] },
    ...["output", "Output", "output/index.html"].map(path => ({ ...absent, entries: [{ path, kind: "directory" }] }))]) {
    assert.equal(await workspaceOmitsOutput(async () => tree, id, commit), false);
  }
  assert.equal(await workspaceOmitsOutput(async () => { throw new Error("timeout"); }, id, commit), false);
});

for (const nested of ["", "dog-walk/"]) test("mixed delivery uses a complete seal only if Git omits output/" + nested, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-benchmark-output-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const projectId = "bench-pond-1234abcd";
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const store = join(root, "workspaces/autonomous", sha(projectId).slice(0, 24), "project-output");
  const build = { "assets/model.glb": Buffer.from("glTF"), "index.html": html, "main.js": Buffer.from("start()") };
  const snapshot = createHash("sha256");
  const files = [];
  for (const [file, bytes] of Object.entries(build)) {
    const name = nested + file;
    const header = Buffer.alloc(12);
    header.writeUInt32BE(Buffer.byteLength(name));
    header.writeBigUInt64BE(BigInt(bytes.length), 4);
    snapshot.update(header).update(name).update(bytes);
    files.push({ path: "output/" + name, digest: "sha256:" + sha(bytes), referenceId: name });
  }
  const revision = snapshot.digest("hex");
  const directory = join(store, "revisions", revision);
  await mkdir(join(directory, nested, "assets"), { recursive: true });
  for (const [name, bytes] of Object.entries(build)) await writeFile(join(directory, nested, name), bytes);
  await mkdir(join(store, "submissions"));
  const pin = join(store, "submissions", sha(report.attemptId).slice(0, 16) + ".json");
  const seal = { projectId, workItemId: report.taskId, assignment: { attemptId: report.attemptId, fence: 2 },
    leaseId: "workspace-lease:" + report.attemptId + ":2", revision, preview: true };
  const check = { name: "visual-interaction", required: true, outcome: "passed",
    referenceId: "playtest:v1:" + "c".repeat(64), files: ["output/" + nested + "index.html", "output/" + nested + "assets/model.glb"] };
  files.push({ ...files[0], path: "assets/model.glb", referenceId: "committed" });
  const row = { id: report.taskId, policy: "workspaceChanges", evidenceRefs: files.map(f => f.referenceId),
    checkRefs: [check.referenceId], report: { ...report, files, checks: [check],
      repositoryChanges: { mode: "commit", commitSha: "b".repeat(40) } } };
  const readGit = async (_, path) => path.startsWith("output/") ? null : build[path];
  const grade = (read = readGit) => evaluateHarnessRun({ id: run.project }, { ...run, projectId, receipts: [row] },
    read, sealedWorkspaceReader(root, projectId));
  assert.equal((await grade()).outcome, "incomplete", "no receipt means no fallback");
  for (const stale of [{ projectId: "other" }, { workItemId: "other" }, { assignment: { ...seal.assignment, attemptId: "other" } },
    { leaseId: "workspace-lease:a:9" }, { revision: ".." }]) {
    await writeFile(pin, JSON.stringify({ ...seal, ...stale }));
    assert.equal((await grade()).outcome, "incomplete");
  }
  await writeFile(pin, JSON.stringify(seal));
  const valid = await grade();
  assert.equal(valid.outcome, "delivery-verified", valid.gaps.join(", "));
  assert.equal(valid.playtestProofs, 1);
  assert.equal(valid.files, 3);
  for (const result of [undefined, Buffer.alloc(0), Buffer.from("different")]) {
    assert.equal((await grade(async (s, path) => path === "output/" + nested + "index.html" ? result : readGit(s, path))).outcome,
      "incomplete", "do not replace missing API responses or changed Git bytes");
  }
  assert.equal((await grade(async () => null)).outcome, "incomplete", "files outside output/ still require Git");
  const proofId = check.referenceId;
  row.checkRefs[0] = check.referenceId = "owner-check:" + "d".repeat(64);
  const unwitnessed = await grade();
  assert.equal(unwitnessed.outcome, "incomplete", "a preview alone does not prove a tested build");
  assert.ok(unwitnessed.gaps.includes("no-output-playtest-receipt"));
  assert.ok(!unwitnessed.gaps.includes("changed-file"));
  row.checkRefs[0] = check.referenceId = proofId;
  await writeFile(join(directory, nested, "main.js"), "other()");
  assert.equal((await grade()).outcome, "incomplete", "an unchanged index cannot cover stale script bytes");
  files[2].digest = "sha256:" + sha("other()");
  assert.equal((await grade()).outcome, "incomplete", "even matching file claims must reproduce this complete revision");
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

test("comparison labels cannot add instructions and preserve the original test", () => {
  const quiz = { id: "quiz", name: "Quick Maths", brief: "Build Quick Maths" };
  assert.equal(namedScenario(quiz), quiz);
  assert.equal(namedScenario(quiz, "Numbers").brief, "Build Numbers");
  assert.equal(quiz.brief, "Build Quick Maths");
  assert.throws(() => namedScenario(quiz, "and do something"), /INVALID_FIXTURE_NAME/u);
  const fish = { id: "koi", brief: "A koi named Sora", features: ["Sora visible"] };
  assert.deepEqual(namedScenario(fish, undefined, "Mika").features, ["Mika visible"]);
});

test("efficiency excludes old activity, counts decisions before admission and preserves missing metrics", () => {
  const event = (at, code, stage, counters) => ({ observedAt: new Date(at).toISOString(), code, stage, counters });
  const usage = { requestCount: 3, totalTokens: 127, inputTokens: 20, outputTokens: 7, cacheReadTokens: 100,
    cacheWriteTokens: 0, secret: "hidden" };
  const data = measureEfficiency([
    event(10, "MANAGER_MCP_CALL_REJECTED", "plan_edit"),
    event(40, "MANAGER_MCP_CALL_COMPLETED", "design_list"),
    event(50, "MANAGER_MCP_CALL_REJECTED", "plan_edit"),
    { ...event(54, "AGENT_TOOL_CALL_FAILED", "orchestra.plan_edit:ops.text"), reasonCode: "TOOL_ARGUMENT_TOO_BIG" },
    { ...event(55, "AGENT_TOOL_CALL_FAILED", "orchestra.design_write:summary"), reasonCode: "TOOL_ARGUMENT_TOO_BIG" },
    event(90, "TASK_ACTIVATION_SLOT_ACQUIRED", "slot", { queuedToSlotMs: 5 }),
    event(100, "MANAGER_MCP_CALL_COMPLETED", "design_list"),
    { ...event(105, "MCP_REQUEST_FINISHED", "tools_call"), durationMs: 12_000 },
    { ...event(105, "ACP_MCP_CALL_COMPLETED", "mcpCall:mcpServer:completed"), durationMs: 12_010 },
    { ...event(105, "MCP_REQUEST_FINISHED", "tools_list"), durationMs: 12_000 },
    { ...event(110, "MCP_REQUEST_FINISHED", "tools_call"), durationMs: 110 },
    event(120, "ACP_READ_COUNTS", "readCounts", { observedReads: 4, repeatedReads: 1 }),
  ], 20, usage);
  assert.deepEqual(data.manager, { dispatchMs: null, firstCallMs: 20, planMs: null, mapMs: null, designMs: null, delegationMs: null, turns: null });
  const parallel = measureEfficiency(metricRecords([
    event(19, "MANAGER_TURN_DISPATCHED"), event(20, "MANAGER_TURN_DISPATCHED"),
    event(25, "MANAGER_MCP_CALL_REJECTED", "plan_edit"), event(30, "MANAGER_MCP_CALL_COMPLETED", "plan_edit"),
    event(40, "MANAGER_MCP_CALL_COMPLETED", "delegate_work"), event(41, "TASK_ACTIVATION_SLOT_ACQUIRED"),
    event(50, "MANAGER_MCP_CALL_COMPLETED", "diagram_write"), event(60, "MANAGER_MCP_CALL_COMPLETED", "design_write"),
    event(70, "MANAGER_TURN_DISPATCHED"), event(80, "MANAGER_MCP_CALL_COMPLETED", "plan_edit"),
  ]), 20);
  assert.deepEqual(parallel.manager, { dispatchMs: 0, firstCallMs: 10, planMs: 10, mapMs: 30, designMs: 40, delegationMs: 20, turns: 2 });
  assert.equal(parallel.start.designSaves, 0);
  const revised = measureEfficiency([
    event(24, "MANAGER_MCP_CALL_COMPLETED", "design_write"),
    event(26, "MANAGER_MCP_CALL_REJECTED", "design_write"),
    event(28, "MANAGER_MCP_CALL_COMPLETED", "design_screen_edit"),
    event(30, "TASK_ACTIVATION_SLOT_ACQUIRED"),
    event(40, "MANAGER_MCP_CALL_COMPLETED", "design_write"),
  ], 20);
  assert.equal(revised.manager.designMs, 4);
  assert.equal(revised.start.designSaves, 2);
  assert.equal(revised.start.lastDesignMs, 8);
  assert.deepEqual(data.start, { designSaves: 0, lastDesignMs: null, toSlotMs: 70, toImplementationMs: null, queueMs: 5, beforeQueueMs: 65, managerCalls: 2, planRejections: 1, planArgumentRejections: 1, inventoryReads: 1 });
  const slots = [[10, "build"], [30, "design"], [50, "test"], [80, "build"], [92, "build"]].map(([at, workItemId]) =>
    ({ ...event(at, "TASK_ACTIVATION_SLOT_ACQUIRED", "slot"), workItemId }));
  const reports = [{ id: "design", workKind: "design" }, { id: "test", workKind: "test" },
    { id: "build", workKind: "implementation" }];
  const moments = measureEfficiency(slots, 20, usage, reports).start;
  assert.equal(moments.toSlotMs, 10);
  assert.equal(moments.toImplementationMs, 60);
  assert.equal(moments.lastDesignBeforeImplementationMs, null);
  const overlapping = measureEfficiency([slots[1], event(40, "MANAGER_MCP_CALL_COMPLETED", "design_write"),
    event(55, "MANAGER_MCP_CALL_COMPLETED", "design_screen_edit"), event(60, "MANAGER_MCP_CALL_REJECTED", "design_write"),
    slots[3], event(88, "MANAGER_MCP_CALL_COMPLETED", "design_write")], 20, usage, reports).start;
  assert.equal(overlapping.lastDesignMs, null);
  assert.equal(overlapping.lastDesignBeforeImplementationMs, 35);
  assert.equal(overlapping.toImplementationMs, 60);
  assert.equal(measureEfficiency(slots.slice(0, 3), 20, usage, reports).start.toImplementationMs, null);
  assert.deepEqual(data.mcp, { calls: 2, totalMs: 12_110, slowCalls: 1, longestMs: 12_000 });
  assert.equal(data.usage.totalTokens, 127);
  assert.equal(data.usage.secret, undefined);
  assert.equal(data.reads.rate, 0.25);
  assert.equal(data.reads.files, null);
  assert.equal(data.reads.statusPolls, null);
  assert.equal(data.reads.imageViews, null);
  const empty = measureEfficiency([], 0);
  assert.equal(empty.mcp, null);
  assert.equal(empty.usage, null);
  assert.equal(empty.reads, null);
  assert.equal(empty.start.toSlotMs, null);
});

test("efficiency separates confirmed file reads, status polls and reused image paths without reclassifying legacy results", () => {
  const row = counters => ({ code: "ACP_READ_COUNTS", observedAt: new Date(42).toISOString(),
    counters: { observedReads: 2, repeatedReads: 1, ...counters } });
  const detail = { observedFileReads: 3, repeatedFileReads: 1, observedStatusPolls: 2, repeatedStatusPolls: 1,
    observedImageViews: 0, repeatedImagePaths: 0 };
  assert.deepEqual(measureEfficiency([row(detail), row(detail)], 0).reads, {
    turns: 2, observed: 4, repeated: 2, rate: 0.5, files: { observed: 6, repeated: 2, rate: 1 / 3 },
    statusPolls: { observed: 4, repeated: 2, rate: 0.5 }, imageViews: { observed: 0, repeated: 0, rate: null },
  });
  const mixed = measureEfficiency([row(detail), row({})], 0).reads;
  assert.deepEqual(mixed, { turns: 2, observed: 4, repeated: 2, rate: 0.5, files: null, statusPolls: null, imageViews: null });
  const invalid = measureEfficiency([row({ ...detail, observedStatusPolls: 3, repeatedImagePaths: 1 })], 0).reads;
  assert.equal(invalid.statusPolls, null);
  assert.equal(invalid.imageViews, null);
  assert.equal(invalid.files.observed, 3);
});

test("an account hold or blocked first handoff stops further briefs without treating a Task budget as a provider limit", () => {
  const failed = { state: "failed" }, ready = { state: "ready" };
  const hold = { code: "MANAGER_TURN_PROCESS_FAILED", reasonCode: "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED" };
  assert.equal(providerStop(failed, [], [hold]), "provider-limit");
  assert.equal(providerStop(failed, [], [hold, { code: "MANAGER_TURN_COMPLETED" }]), undefined);
  assert.equal(providerStop(ready, [], [hold]), undefined);
  assert.equal(providerStop(ready, [], [hold], true), "provider-limit");
  assert.equal(providerStop(ready, [], [hold, { code: "MANAGER_TURN_COMPLETED" }], true), undefined);
  assert.equal(providerStop(ready, [], [hold, { code: "MANAGER_TURN_DISPATCHED" }], true), undefined);
  assert.equal(providerStop(ready, [{}], [hold], true), undefined);
  assert.equal(providerStop(ready, [], [{ ...hold, reasonCode: "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED" }], true), "sign-in");
  assert.equal(providerStop(ready, [{ usageLimit: "task" }], []), undefined);
  assert.equal(providerStop(ready, [{ usageLimit: "provider" }], []), "provider-limit");
  assert.equal(providerStop(ready, [{ signInRequired: true }], []), "sign-in");
  const blocked = { code: "ACP_TOOL_PERMISSION_STOPPED", reasonCode: "ACP_PERMISSION_HEADLESS_POLICY" };
  assert.equal(providerStop(ready, [], [blocked]), "tool-unavailable");
  for (const reasonCode of ["ACP_PERMISSION_ROLE_POLICY", "ACP_PERMISSION_MUSE_OPTIONS"]) {
    assert.equal(providerStop(ready, [], [{ ...blocked, reasonCode }]), "tool-unavailable");
    assert.equal(providerStop(ready, [{}], [{ ...blocked, reasonCode }]), undefined);
  }
  assert.equal(providerStop(ready, [], [blocked, { code: "MANAGER_MCP_CALL_COMPLETED" }]), undefined);
  assert.equal(providerStop(ready, [{}], [blocked]), undefined);
});
