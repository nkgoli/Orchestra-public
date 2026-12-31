/** Offline checks for the One shot benchmark. No accounts or model turns. */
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

test("a mixed delivery can use the tested attempt's whole Output seal only when Git omits output/", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-benchmark-output-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const projectId = "bench-pond-1234abcd";
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const store = join(root, "workspaces/autonomous", sha(projectId).slice(0, 24), "project-output");
  const build = { "assets/model.glb": Buffer.from("glTF"), "index.html": html, "main.js": Buffer.from("start()") };
  const snapshot = createHash("sha256");
  const files = [];
  for (const [name, bytes] of Object.entries(build)) {
    const header = Buffer.alloc(12);
    header.writeUInt32BE(Buffer.byteLength(name));
    header.writeBigUInt64BE(BigInt(bytes.length), 4);
    snapshot.update(header).update(name).update(bytes);
    files.push({ path: "output/" + name, digest: "sha256:" + sha(bytes), referenceId: name });
  }
  const revision = snapshot.digest("hex");
  const directory = join(store, "revisions", revision);
  await mkdir(join(directory, "assets"), { recursive: true });
  for (const [name, bytes] of Object.entries(build)) await writeFile(join(directory, name), bytes);
  await mkdir(join(store, "submissions"));
  const pin = join(store, "submissions", sha(report.attemptId).slice(0, 16) + ".json");
  const seal = { projectId, workItemId: report.taskId, assignment: { attemptId: report.attemptId, fence: 2 },
    leaseId: "workspace-lease:" + report.attemptId + ":2", revision, preview: true };
  const check = { name: "visual-interaction", required: true, outcome: "passed",
    referenceId: "playtest:v1:" + "c".repeat(64), files: ["output/index.html", "output/assets/model.glb"] };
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
    assert.equal((await grade(async (s, path) => path === "output/index.html" ? result : readGit(s, path))).outcome,
      "incomplete", "do not replace missing API responses or changed Git bytes");
  }
  assert.equal((await grade(async () => null)).outcome, "incomplete", "files outside output/ still require Git");
  const proofId = check.referenceId;
  row.checkRefs[0] = check.referenceId = "owner-check:" + "d".repeat(64);
  assert.equal((await grade()).outcome, "incomplete", "a preview alone does not prove a tested build");
  row.checkRefs[0] = check.referenceId = proofId;
  await writeFile(join(directory, "main.js"), "other()");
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
