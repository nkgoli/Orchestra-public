/** ADR-350: screenshots cited by browser checks are copied from the Task workspace only when they still match their digest. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkSubmittedBrowser } from "../../../../dist/application/creative-task.js";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserCheckEvidenceKeeper, DeliveryPreviewSupervisor, readSelectedWorkspaceFile } from "../../../../dist/infrastructure/runtime/index.js";
import { FakeProjectEvidenceStore } from "../../../../../testkit/src/fake-project-evidence-store.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const png = (marker) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, marker]);

/** Verify containment, size bounds, digest binding and that a failed copy never throws. */
export async function verifyContract() {
  await assertContractCase("ADR-350: a cited workspace file is read under the report's own path rules", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-browser-evidence-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, ".playwright-mcp"));
    await writeFile(join(root, ".playwright-mcp", "home.png"), png(1));
    await mkdir(join(root, "outside"));
    await writeFile(join(root, "outside", "secret.png"), png(2));
    await symlink(join(root, "outside"), join(root, "linked"), "junction");

    assert.deepEqual(Buffer.from(await readSelectedWorkspaceFile(root, ".playwright-mcp/home.png", 1024)), png(1));
    assert.equal(await readSelectedWorkspaceFile(root, ".playwright-mcp/missing.png", 1024), undefined);
    assert.equal(await readSelectedWorkspaceFile(root, ".playwright-mcp/home.png", 4), undefined, "too large is not read");
    assert.equal(await readSelectedWorkspaceFile(root, ".playwright-mcp", 1024), undefined, "a folder is not a file");
    await assert.rejects(readSelectedWorkspaceFile(root, "../outside/secret.png", 1024), /TASK_REPORT_PATH_OUTSIDE_WORKSPACE/u);
    await assert.rejects(readSelectedWorkspaceFile(root, "/etc/passwd", 1024), /TASK_REPORT_PATH_OUTSIDE_WORKSPACE/u);
    await assert.rejects(readSelectedWorkspaceFile(root, "linked/secret.png", 1024), /TASK_REPORT_PATH_OUTSIDE_WORKSPACE/u);
  });

  await assertContractCase("ADR-350: only the matching attempt can retain and compare files through its Output junction", async t => {
    const fixture = await mkdtemp(join(tmpdir(), "orchestra-browser-output-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    const root = join(fixture, "workspace"), output = join(fixture, "saved-output"), foreign = join(fixture, "foreign");
    await Promise.all([mkdir(root), mkdir(output), mkdir(foreign)]);
    for (const dir of [output, foreign]) await writeFile(join(dir, "home.png"), png(1));
    await symlink(output, join(root, "output"), "junction");
    await symlink(foreign, join(output, "other"), "junction");
    const store = new FakeProjectEvidenceStore();
    const keeper = new BrowserCheckEvidenceKeeper(store, () => 1024,
      async (projectId, attemptId) => projectId === "project-1" && attemptId === "attempt-1" ? output : undefined);
    const shot = { path: "output/home.png", sha256: digest(png(1)) };
    const input = { projectId: "project-1", attemptId: "attempt-1", workspaceRoot: root, files: [shot] };
    assert.equal(await keeper.keep(input), 1);
    assert.equal(await keeper.keep({ ...input, attemptId: "other" }), 0);
    await assert.rejects(readSelectedWorkspaceFile(root, "output/other/home.png", 1024, output), /TASK_REPORT_PATH_OUTSIDE_WORKSPACE/u);
    await rm(join(root, "output"));
    await symlink(foreign, join(root, "output"), "junction");
    assert.equal(await keeper.keep(input), 0);
    await assert.rejects(keeper.compare("project-1", "attempt-1", root, [shot, shot], [0, 0, 2, 2]), /PROJECT_OUTPUT_BINDING_CHANGED/u);
    assert.equal(store.kept.length, 1, "matching bytes alone cannot authorize another target");
  });

  await assertContractCase("PM-125: replay sends only the current attempt's submitted static files to the renderer", async t => {
    const fixture = await mkdtemp(join(tmpdir(), "orchestra-browser-trial-"));
    t.after(() => rm(fixture, { recursive: true, force: true }));
    const root = join(fixture, "workspace"), output = join(fixture, "saved-output"), foreign = join(fixture, "foreign");
    await Promise.all([mkdir(root), mkdir(output), mkdir(foreign)]);
    await symlink(output, join(root, "output"), "junction");
    const entry = "output/index.html", html = "<button>Jump</button>", js = "document.title = 'Trial';";
    await writeFile(join(output, "index.html"), html);
    await writeFile(join(output, "game.mjs"), js);
    await writeFile(join(output, "unsubmitted.json"), "{}");
    const file = (path, bytes) => ({ path, digest: "sha256:" + digest(bytes) });
    const bundle = [file(entry, html), file("output/game.mjs", js),
      ...["game.mjs", "output/.hidden.json", "output/evidence/before.png", "output/screenshots/play.png",
        "output/main.ts", "output/other.html"].map(path => file(path, "excluded"))];
    const trials = [], result = [{ width: 390, status: "state", issues: [], colors: 100, dominant: 110, edges: 33 }];
    const store = new FakeProjectEvidenceStore();
    let enabled = false;
    const keeper = new BrowserCheckEvidenceKeeper(store, () => 1,
      async (project, attempt) => project === "current" && attempt === "assigned" ? output : undefined,
      { playtest: async input => { trials.push(input); return result; } }, async project => enabled && project === "current");
    const run = (files = bundle, attempt = "assigned") => keeper.playtest("current", attempt, root, entry, [390], files);
    assert.equal(await run(), undefined, "disabled browser must not run");
    enabled = true;
    assert.equal(await run(bundle, "other"), undefined);
    assert.equal(await run(bundle.slice(1)), undefined, "no entry was submitted");
    assert.equal(await run([...bundle, file("output/missing.css", "")]), undefined);
    await mkdir(join(output, "evidence"));
    await writeFile(join(output, "evidence", "test.html"), html);
    const evidence = file("output/evidence/test.html", html);
    assert.equal(await keeper.playtest("current", "assigned", root, evidence.path, [390], [evidence]), undefined,
      "a test page in the evidence folder cannot be used as the submitted entry");
    assert.deepEqual(trials, []);
    assert.deepEqual(await run(), result);
    assert.deepEqual(trials, [{ entry: "index.html", widths: [390], files: [
      ["index.html", Buffer.from(html)], ["game.mjs", Buffer.from(js)],
    ] }]);
    assert.deepEqual(store.kept, [], "replay does not retain source files or consume the screenshot budget");

    // Git and the managed Output can both contain an entry and a script. Preserve the
    // relative Output directory and never substitute a Git copy for changed Output bytes.
    await mkdir(join(output, "play"));
    for (const dir of [root, join(output, "play")]) {
      await writeFile(join(dir, "index.html"), html);
      await writeFile(join(dir, "game.mjs"), js);
    }
    const nested = "output/play/index.html";
    const mixed = [file("index.html", html), file("game.mjs", js), file(nested, html), file("output/play/game.mjs", js)];
    const intent = { scenario: "dog", taskId: "task:game" };
    const replay = () => keeper.playtest("current", "assigned", root, nested, [390], mixed, intent);
    assert.deepEqual(await replay(), result);
    assert.deepEqual(trials.pop(), { entry: "play/index.html", scenario: "dog", widths: [390], files: [
      ["play/index.html", Buffer.from(html)], ["play/game.mjs", Buffer.from(js)],
    ] });
    await writeFile(join(output, "play", "game.mjs"), "stale");
    assert.equal(await replay(), undefined, "the matching Git copy cannot witness a stale Output script");
    await writeFile(join(output, "game.mjs"), "revised after submission");
    assert.equal(await run(), undefined, "the script no longer matches its snapshot");
    await rm(join(root, "output"));
    await symlink(foreign, join(root, "output"), "junction");
    await assert.rejects(run(), /PROJECT_OUTPUT_BINDING_CHANGED/u);
    assert.equal(trials.length, 1);
  });

  await assertContractCase("PM-125: a corrected report reuses only a fully verified offline replay of the same attempt", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-browser-recheck-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const output = join(root, "output"), entry = "output/index.html";
    await mkdir(output);
    const html = "<button>Walk</button>", script = "document.title = 'Walk'";
    const file = (path, bytes) => ({ path, digest: "sha256:" + digest(bytes) });
    await writeFile(join(root, entry), html);
    await writeFile(join(output, "game.js"), script);
    const bundle = [file(entry, html), file("output/game.js", script)];
    const widths = [1040, 390], task = { scenario: "dog", taskId: "task" };
    let runs = 0, enabled = true, unavailable, result = rows => rows;
    const keeper = new BrowserCheckEvidenceKeeper(new FakeProjectEvidenceStore(), () => 1024, undefined, {
      unavailable: async () => unavailable,
      async playtest(input) {
        runs++;
        return result(input.widths.map(width => ({ width, status: "state", colors: 200, dominant: 100, edges: 50,
          issues: [], features: input.scenario && ["dog-movement", "dog-collect", "dog-replay"].map(id => ({ id, status: "passed" })) })));
      },
    }, async () => enabled);
    const run = ({ project = "project", attempt = "attempt", views = widths, files = bundle, intent = task } = {}) =>
      keeper.playtest(project, attempt, root, entry, views, files, intent);

    const first = await run();
    first[0].features[0].status = "failed";
    const repaired = await run({ files: [...bundle, file("output/evidence/new.png", "a corrected citation")] });
    assert.equal(repaired[0].features[0].status, "passed", "the caller cannot mutate the retained measurements");
    repaired[1].issues.push("blank-screen");
    assert.deepEqual((await run())[1].issues, []);
    assert.equal(runs, 1, "no new renderer for unchanged runtime bytes");
    enabled = false;
    assert.equal(await run(), undefined, "provider consent is checked on every report");
    enabled = true;
    await run();
    unavailable = "BROWSER_UNAVAILABLE";
    assert.equal(await run(), undefined);
    unavailable = undefined;
    await run();
    assert.equal(runs, 3, "discard earlier observations after losing availability or consent");

    for (const change of [{ project: "other" }, { attempt: "next" }, { views: [390] },
      { intent: { ...task, taskId: "other" } }, { intent: { ...task, scenario: "quiz" } }]) {
      const prior = runs;
      await run(change);
      await run();
      assert.equal(runs, prior + 2, "a different scope, viewport or requested behavior needs its own replay");
    }
    const replacement = "document.title = 'Trot'";
    await writeFile(join(output, "game.js"), replacement);
    const prior = runs;
    assert.equal(await run(), undefined, "a cached pass cannot stand in for fresh digest verification");
    const revised = [bundle[0], file("output/game.js", replacement)];
    await run({ files: revised });
    assert.equal(runs, prior + 1);
    await writeFile(join(output, "game.js"), script);
    await run();
    assert.equal(runs, prior + 2, "changed submitted runtime bytes invalidate the prior observation");

    for (result of [
      () => undefined,
      rows => rows.slice(0, 1),
      rows => rows.map(row => ({ ...row, status: "unconfirmed" })),
      rows => rows.map(row => ({ ...row, issues: ["weak-hierarchy"] })),
      rows => rows.map(row => ({ ...row, features: [] })),
      rows => rows.map(row => ({ ...row, features: row.features.map(f => ({ ...f, status: "failed" })) })),
    ]) {
      const before = runs;
      await run({ attempt: "retry" });
      await run({ attempt: "retry" });
      assert.equal(runs, before + 2, "a missing, incomplete or unsuccessful observation is never reused");
    }
  });

  await assertContractCase("PM-125: an unchanged standalone page can supply fresh receipts for corrected owner checks", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-replay-receipt-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const entry = "output/index.html", html = "<button>Jump</button>";
    await mkdir(join(root, "output"));
    await writeFile(join(root, entry), html);
    const task = { outcomeRef: "Build a responsive browser game with a jump button.",
      scope: { projectId: "project", workKind: "implementation" },
      executionContract: { action: "work", artifactPolicy: "projectOutput" } };
    let runs = 0;
    const keeper = new BrowserCheckEvidenceKeeper(new FakeProjectEvidenceStore(), () => 1024, undefined,
      { async playtest({ widths }) {
        runs++;
        return widths.map(width => ({ width, status: "state", colors: 120, dominant: 190, edges: 55, issues: [] }));
      } }, async () => true);
    const replay = (details, referenceId) => checkSubmittedBrowser(task, {
      taskId: "task", attemptId: "attempt", files: [{ path: entry, digest: "sha256:" + digest(html) }],
      checks: [{ name: "visual-layout", files: [entry], details: "Both widths fit." },
        { name: "visual-interaction", kind: "browser", outcome: "passed", files: [entry], details, referenceId }],
    }, [entry], root, digest, keeper.playtest.bind(keeper, "project", "attempt"));
    const first = await replay("Jumped.", "check:original");
    const corrected = await replay("Jumped above the branch.", "check:corrected");
    assert.equal(runs, 1);
    assert.equal(corrected.replaced, "check:corrected");
    assert.match(corrected.report.checks[1].referenceId, /^playtest:v1:/u);
    assert.notEqual(first.report.checks[1].referenceId, corrected.report.checks[1].referenceId);
    assert.match(corrected.report.checks[1].details, /^Jumped above the branch\.\nPrivate browser replay/u);
  });

  await assertContractCase("ADR-350: matching pixels never substitute for a different region, rule or current file", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-region-recheck-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    // Two synthetic 4x4 RGB PNGs. Only the left half brightens, uniformly.
    const before = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGNgIB0AAAA0AAF2Xq7DAAAAAElFTkSuQmCC", "base64");
    const after = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGO4BAYMEEAcBwA7QhOxpOzCKQAAAABJRU5ErkJggg==", "base64");
    await writeFile(join(root, "before.png"), before);
    await writeFile(join(root, "after.png"), after);
    const keeper = new BrowserCheckEvidenceKeeper(new FakeProjectEvidenceStore(), () => 1024);
    const pair = [{ path: "before.png", sha256: digest(before) }, { path: "after.png", sha256: digest(after) }];
    const compare = (x = 0, kind = "interaction") => keeper.compare("project", "attempt", root, pair, [x, 0, 2, 4], kind);
    assert.equal(await compare(), "changed");
    assert.equal(await compare(), "changed");
    assert.equal(await compare(2), "unchanged", "the other half did not move");
    assert.equal(await compare(0, "motion"), "unchanged", "uniform brightness is not subject motion");
    await writeFile(join(root, "after.png"), before);
    assert.equal(await compare(), "unreadable", "a stale citation cannot inherit a previous pass");
    pair[1].sha256 = digest(before);
    assert.equal(await compare(), "unchanged", "the corrected citation has a new comparison input");
  });

  await assertContractCase("A complete Task Preview can supply only a bounded JSON read from its verified generation", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-browser-node-"));
    const output = join(root, "output");
    await mkdir(output);
    const calls = [], trials = [];
    let reply = '[{"question":"2+2?"}]', redirect = false, replace = false;
    const server = createServer((req, res) => {
      if (req.url === "/ready") return res.writeHead(204).end();
      calls.push({ path: req.url, method: req.method, auth: req.headers.authorization, cookie: req.headers.cookie });
      if (redirect) return res.writeHead(302, { location: "/unexpected" }).end();
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(reply);
    });
    const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => undefined, nodeRuntime: {
      async start() {
        await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
        return { port: server.address().port, effectiveIsolationProfile: "containerStrong", isolationMechanism: "fixture",
          exited: new Promise(() => undefined), stop: async () => { server.closeAllConnections(); server.close(); } };
      },
    } });
    t.after(async () => { await supervisor.close(); await rm(root, { recursive: true, force: true }); });
    const files = [];
    for (const [name, text] of Object.entries({
      "index.html": '<script src="client.js"></script>',
      "client.js": "fetch('/api/questions'); fetch('/api/quiz?x=1'); fetch('/api/quiz', {method:'POST'});" +
        "fetch('https://example.invalid/api/quiz'); fetch('/api/pond'); fetch('/api/secret');",
      "package.json": JSON.stringify({ private: true, scripts: { preview: "node server.cjs" } }),
      "server.cjs": "// Never executed",
    })) {
      await writeFile(join(output, name), text);
      files.push({ path: "output/" + name, digest: "sha256:" + digest(text) });
    }
    const scope = { workItemId: "task:quiz", attemptId: "attempt:quiz" };
    const intent = { taskId: scope.workItemId, scenario: "quiz" };
    const published = await supervisor.publishNodeWeb("project:quiz", { kind: "nodeWeb", packageRoot: ".",
      packageScript: "preview", initialRoute: "/", readinessPath: "/ready", expectedStatusClass: 2 }, output, scope);
    assert.equal(published.state, "ready");
    let alter = value => value;
    const keeper = new BrowserCheckEvidenceKeeper(new FakeProjectEvidenceStore(), () => 1024, undefined, {
      async playtest(input) {
        trials.push(input);
        if (replace) await supervisor.stopAttempt(scope.attemptId);
        return [{ width: 1040, status: "state", issues: [], colors: 100, dominant: 110, edges: 33,
          features: ["quiz-feedback", "quiz-score", "quiz-retry"].map(id => ({ id, status: "passed" })) }];
      },
    }, async () => true, { observe: (id, task) => alter(supervisor.observe(id, task)) });
    const replay = (submitted = files, task = intent, attempt = scope.attemptId) =>
      keeper.playtest("project:quiz", attempt, root, "output/index.html", [1040], submitted, task);
    const first = await replay();
    assert.match(first[0].serverDigest, /^sha256:[a-f0-9]{64}$/u);
    assert.deepEqual(calls, [{ path: "/api/questions", method: "GET", auth: undefined, cookie: undefined }]);
    assert.equal(trials[0].scenario, "quiz");
    assert.deepEqual(trials[0].files.at(-1), ["api/questions", Buffer.from(reply)]);
    assert.equal(trials[0].files.some(([path]) => path === "server.cjs"), false);
    assert.equal(JSON.stringify(trials).includes(published.url), false);
    assert.equal(await replay(files.slice(0, -1)), undefined, "partial manifest");
    assert.equal(await replay(files, { ...intent, taskId: "task:other" }), undefined);
    assert.equal(await replay(files, intent, "attempt:other"), undefined);
    assert.equal(await replay([...files, { path: "output/API/questions", digest: "sha256:" + digest("") }]), undefined);
    for (alter of [
      s => ({ ...s, state: "starting" }),
      s => ({ ...s, url: s.url + "?next=external" }),
      s => ({ ...s, descriptor: { ...s.descriptor, effectiveIsolationProfile: "weak" } }),
      s => ({ ...s, descriptor: { ...s.descriptor, outputRevision: digest("earlier") } }),
    ]) assert.equal(await replay(), undefined);
    assert.equal(calls.length, 1);
    alter = value => value;
    redirect = true;
    assert.equal(await replay(), undefined);
    assert.equal(calls.length, 2, "redirect was not followed");
    redirect = false;
    for (reply of ["not-json", '{"token":"private"}', JSON.stringify(["x".repeat(128 * 1024)])]) {
      assert.equal(await replay(), undefined);
    }
    assert.equal(trials.length, 1);
    reply = '[{"question":"3+3?"}]';
    const changed = await replay();
    assert.notEqual(changed[0].serverDigest, first[0].serverDigest);
    const before = trials.length;
    assert.deepEqual(await replay(), changed);
    assert.equal(trials.length, before + 1, "even an unchanged server response requires fresh Preview verification");
    replace = true;
    assert.equal(await replay(), undefined, "an ended attempt cannot retain a replay receipt");
  });

  await assertContractCase("PM-125: replay bounds the submitted workspace bundle independently of Output", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-browser-static-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const html = "<button>Walk</button>", entry = "index.htm";
    await writeFile(join(root, entry), html);
    const calls = [];
    const keeper = new BrowserCheckEvidenceKeeper(new FakeProjectEvidenceStore(), () => 1024, undefined,
      { playtest: async input => { calls.push(input); } }, async () => true);
    const files = [{ path: entry, digest: "sha256:" + digest(html) }, { path: "output/foreign.js", digest: "sha256:" + digest("private") }];
    const run = bundle => keeper.playtest("current", "assigned", root, entry, [1040], bundle);
    await run(files);
    assert.deepEqual(calls, [{ entry, widths: [1040], files: [[entry, Buffer.from(html)]] }]);
    await mkdir(join(root, "output"));
    await writeFile(join(root, "output", entry), html);
    const gitFiles = [{ path: "output/" + entry, digest: "sha256:" + digest(html) }];
    await keeper.playtest("current", "assigned", root, gitFiles[0].path, [1040], gitFiles);
    assert.deepEqual(calls.pop(), { entry, widths: [1040], files: [[entry, Buffer.from(html)]] },
      "a committed output directory is an ordinary part of a Git checkout");
    const large = join(root, "asset.bin");
    await writeFile(large, "");
    await truncate(large, 24 * 1024 * 1024);
    const hash = createHash("sha256"), block = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 24; i++) hash.update(block);
    await run([...files, { path: "asset.bin", digest: "sha256:" + hash.digest("hex") }]);
    assert.equal(calls.length, 1, "a valid 24 MiB asset plus the HTML exceeds the shared byte limit");
  });

  await assertContractCase("ADR-350: the keeper stores matching screenshots and skips the rest without failing the submission", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-browser-evidence-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, ".playwright-mcp"));
    await writeFile(join(root, ".playwright-mcp", "home.png"), png(1));
    await writeFile(join(root, ".playwright-mcp", "changed.png"), png(3));
    await writeFile(join(root, ".playwright-mcp", "notes.png"), "not an image");
    const store = new FakeProjectEvidenceStore();
    const keeper = new BrowserCheckEvidenceKeeper(store, () => 1024);
    const kept = await keeper.keep({ projectId: "project-1", workspaceRoot: root, files: [
      { path: ".playwright-mcp/home.png", sha256: digest(png(1)) },
      { path: ".playwright-mcp/changed.png", sha256: digest(png(4)) },
      { path: ".playwright-mcp/notes.png", sha256: digest(Buffer.from("not an image")) },
      { path: ".playwright-mcp/gone.png", sha256: digest(png(5)) },
      { path: "../escape.png", sha256: digest(png(6)) },
    ] });
    assert.equal(kept, 1);
    assert.deepEqual(store.kept, [{ projectId: "project-1", sha256: digest(png(1)) }]);

    store.failKeeps = true;
    assert.equal(await keeper.keep({ projectId: "project-1", workspaceRoot: root,
      files: [{ path: ".playwright-mcp/home.png", sha256: digest(png(1)) }] }), 0, "a storage failure is skipped");
  });
}
