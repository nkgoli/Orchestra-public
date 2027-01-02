/** Exercise offline replay discovery without touching live workspaces or executing browser code. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { replayDelivery } from "../harness-features.mjs";
import { evaluateHarnessRun } from "../harness-evaluation.mjs";
import { prepareReplayStatics, readReplayStaticBody, replayRedirect } from "../harness-replay-static.mjs";

const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const commit = "b".repeat(40);
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><path d="M1 1L2 2"/></svg>';

/** The cache deliberately includes the report's files only. Static reads get no fallback to an active checkout. */
function fixture(html, style = "", extras = {}) {
  const entry = "site/index.html";
  const files = [[entry, Buffer.from(html)], ["site/main.css", Buffer.from(style)], ["site/main.js", Buffer.from("void 0")]];
  const cache = new Map(files.map(([name, bytes]) => [commit + ":" + name, bytes]));
  const report = {
    taskId: "task:one", attemptId: "attempt:a", repositoryChanges: { mode: "commit", commitSha: commit },
    files: files.map(([path, bytes]) => ({ path, referenceId: "ref:" + path, digest: digest(bytes) })),
    checks: [{ outcome: "passed", referenceId: "owner-check", files: [entry] }],
  };
  const row = { id: report.taskId, policy: "workspaceChanges", report, checkRefs: ["owner-check"],
    evidenceRefs: report.files.map(file => file.referenceId) };
  const page = { row, path: entry, source: { commit }, bound: new Map(report.files.map(file => [file.path, file])) };
  const input = { entry, files };
  const calls = [];
  const prepare = (budget = 8 * 1024 * 1024) => prepareReplayStatics([row], cache, async (sha, path, limit) => {
    calls.push({ sha, path, limit });
    if (!Object.hasOwn(extras, path)) throw new Error("missing");
    return Buffer.from(extras[path]);
  }, budget);
  return { cache, row, page, input, calls, prepare };
}

test("only an inert immediate refresh to a local descendant can identify a replay destination", async () => {
  const refresh = '<meta http-equiv="refresh" content="0;url=app/index.html">';
  const html = (head, body = "") => Buffer.from("<!doctype html><html><head>" + head + "</head><body>" + body + "</body></html>");
  const alias = html(refresh + "<style>body{color:green}</style>", '<a href="./app/index.html">Open</a>');
  assert.equal(await replayRedirect("index.html", alias), "app/index.html");
  assert.equal(await replayRedirect("output/index.html", alias), "output/app/index.html");
  assert.equal(await replayRedirect("nested/index.html", alias), undefined);
  for (const bytes of [
    html(refresh.replace("0;", "3;")),
    html(refresh + refresh),
    html('<base href="https://example.invalid/">' + refresh),
    html(refresh, "<script>throw 0</script>"),
    html(refresh, '<a href="app/index.html" onclick="return false">Open</a>'),
    html(refresh, '<a href="different/index.html">Elsewhere</a>'),
    html(refresh, "A separate page"),
    html(refresh, "<canvas></canvas>"),
    html(refresh + "<style>@import 'extra.css'</style>"),
    ...["../app/index.html", "/app/index.html", "https://example.invalid/app/index.html", "tests/index.html",
      "app/index.html#start", "app/index.html?state=1", "app/.hidden/index.html", "app/%2e%2e/index.html"]
      .map(path => html(refresh.replace("app/index.html", path))),
  ]) assert.equal(await replayRedirect("output/index.html", bytes), undefined);
});

test("a passive nested alias may return only to its exact delivery root", async () => {
  const alias = "output/gallery/copy/index.html";
  const target = "../../index.html";
  const page = (url, href = url, icon = "data:,", extra = "") => Buffer.from(
    '<!doctype html><head><link rel="icon" href="' + icon + '">' +
    '<meta http-equiv="refresh" content="0;url=' + url + '"></head>' +
    '<body><p><a href="' + href + '">Open</a></p>' + extra + '</body>');
  assert.equal(await replayRedirect(alias, page(target)), "output/index.html");
  assert.equal(await replayRedirect("site/index.html", page("../index.html")), "index.html");
  for (const bad of ["../index.html", "../../../index.html", "../../app/index.html", ".././../index.html",
    "../../index.html#part", "../../index.html?v=1", "../%2e%2e/index.html", "/index.html", "https://invalid.test/index.html"])
    assert.equal(await replayRedirect(alias, page(bad)), undefined);
  for (const html of [page(target, "../index.html"), page(target, target, "remote.ico"),
    page(target, target, "data:,", "<script>void 0</script>"),
    page(target, target, "data:,", '<a href="other.html"></a>')])
    assert.equal(await replayRedirect(alias, html), undefined);
  for (const path of ["output/../index.html", "output/tests/demo/index.html", "output/gallery/output/index.html"])
    assert.equal(await replayRedirect(path, page(target)), undefined);
});

test("a reverse alias cannot borrow the destination or stale bytes from another receipt", async () => {
  const root = "output/index.html", alias = "output/lesson/site/index.html";
  const files = {
    [root]: Buffer.from("<html><body>Quiz</body></html>"),
    [alias]: Buffer.from('<html><meta http-equiv="refresh" content="0;url=../../index.html"><body></body></html>'),
  };
  const receipt = (id, names) => ({
    id, files: names, checkRefs: ["owner"], evidenceRefs: names, policy: "projectOutput",
    source: { workItemId: id, outputRevision: "revision-" + id, submissionId: "submission-" + id },
    report: {
      taskId: id, attemptId: "attempt-" + id,
      files: names.map(path => ({ path, referenceId: path, digest: digest(files[path]) })),
      checks: [{ name: "export", referenceId: "owner", outcome: "passed", required: true, files: names }],
    },
  });
  const entries = [];
  const check = (receipts, stale) => evaluateHarnessRun({ id: "quiz" }, {
    project: "quiz", mode: "oneShot", openingMessages: 1, result: "settled", accepted: true,
    phases: ["done"], tasks: receipts.map(() => "CLOSED"), receipts,
  }, async (_, path) => path === stale ? Buffer.from("changed") : files[path], undefined, async input => {
    entries.push(input.entry);
    return [];
  });
  const pair = receipt("both", [alias, root]);
  await check([pair]);
  assert.deepEqual(entries.splice(0), ["index.html"]);
  await check([receipt("copy", [alias]), receipt("source", [root])]);
  for (const path of [alias, root]) assert.ok((await check([pair], path)).gaps.includes("changed-file"));
  assert.deepEqual(entries, []);
});

test("only the selected page can load a passive dependency during independent replay", async () => {
  const f = fixture('<link rel="stylesheet" href="art.css">', "body {}", { "site/art.css": "main { display: block }" });
  const attach = await f.prepare();
  let seen;
  await replayDelivery("koi", [f.page], async (source, path) => f.cache.get(source.commit + ":" + path),
    async (input, page) => { seen = attach(input, page); return []; });
  assert.ok(seen.files.some(([name]) => name === "site/art.css"));
  assert.equal(f.page.bound.has("site/art.css"), false);
  assert.equal(f.cache.has(commit + ":site/art.css"), false);
});

test("direct CSS, static artwork and fonts stay outside the report and can only supplement this exact replay", async () => {
  const f = fixture('<link rel="stylesheet" href="./theme.css"><link rel="stylesheet" href="main.css">' +
    '<link rel="preload" href="./type/a.woff2" as="font"><script src="main.js"></script><img src="icons/spot.svg">',
    '@font-face{src:url("./type/a.woff2")} @font-face{src:url(type/b.woff2)}',
    { "site/theme.css": ":root {color:blue}", "site/type/a.woff2": "wOF2a", "site/type/b.woff2": "wOF2b", "site/icons/spot.svg": svg });
  const before = structuredClone(f.row);
  const withStatic = await f.prepare();
  const played = withStatic(f.input, f.page);
  assert.deepEqual(played.files.slice(3).map(([name]) => name).sort(),
    ["site/icons/spot.svg", "site/theme.css", "site/type/a.woff2", "site/type/b.woff2"]);
  assert.equal(f.calls.length, 4);
  assert.ok(f.calls.every(c => c.sha === commit && c.limit <= 1024 * 1024));
  assert.deepEqual(f.row, before);
  assert.equal(f.input.files.length, 3);
  assert.equal(f.page.bound.size, 3);
  assert.equal(f.cache.size, 3);
  for (const stale of [{ source: { commit: "c".repeat(40) } }, { row: before }, { path: "other.html" }]) {
    assert.equal(withStatic(f.input, { ...f.page, ...stale }), f.input);
  }
  for (const files of [[f.input.files[0]], [[f.input.entry, Buffer.from("changed")]], [...f.input.files, ["site/theme.css", Buffer.from("changed")]],
    [...f.input.files, ...Array.from({ length: 58 }, (_, i) => [String(i), Buffer.from("x")])],
    [...f.input.files, ["site/large.js", Buffer.alloc(24 * 1024 * 1024)]]]) {
    const input = { ...f.input, files };
    assert.equal(withStatic(input, f.page), input);
  }
});

test("deny unbound executables, absolute or escaping paths, private evidence and any base override", async () => {
  const targets = ["../x.png", "/cover.png", "//example.org/s.svg", "https://example.org/bg.png", "file:x.png",
    "images/%2e%2e/x.png", "images/../x.png", "images/.hidden/x.png", "art.png?q=1", "a\\b.png", "output/x.png",
    "evidence/image.png", "node_modules/image.png", "tests/x.gif", "data:image/gif,evil.gif", "x.html", "x.js", "x.wasm"];
  const html = targets.map(path => '<img src="' + path + '">').join("") +
    '<script src="owner.js"></script><iframe src="frame.html"></iframe><script>fetch("asset.png")</script>' +
    '<link rel="stylesheet" href="theme.js"><a href="unused.svg">Open</a><link rel="stylesheet" href="main.css">';
  for (const page of [html, '<base href="https://example.org/"><img src="a.png">']) {
    const f = fixture(page, '@import "foreign.css";.box {background: url("//example.org/x.png")}');
    const withStatic = await f.prepare();
    assert.deepEqual(f.calls, []);
    assert.equal(withStatic(f.input, f.page), f.input);
  }
});

test("reject active SVG, nested dependencies, malformed content and missing files without weakening evidence", async () => {
  const extras = {
    "site/active.svg": svg.replace("<path", '<script>alert(1)</script><path'),
    "site/event.svg": svg.replace("<path", '<path onload="x"'),
    "site/shell.svg": svg.replace("<path", '<foreignObject/><path'),
    "site/script.css": '@import "other.css";',
    "site/linked.css": 'b{background:url(extra.png)}',
    "site/fake.png": "<script>bad()</script>",
    "site/huge.svg": svg.padEnd(65537),
  };
  const html = Object.keys(extras).map(name => name.endsWith(".css") ?
    '<link rel="stylesheet" href="' + name.slice(5) + '">' : '<img src="' + name.slice(5) + '">').join("");
  const f = fixture(html + '<img src="missing.jpg">', "", extras);
  const withStatic = await f.prepare();
  assert.equal(withStatic(f.input, f.page), f.input);
  assert.deepEqual(f.calls.map(c => c.path).sort(), [...Object.keys(extras), "site/missing.jpg"].sort());
});

test("only exact digest-bound Git entries and styles can initiate bounded reads", async () => {
  for (const mutate of [
    f => { f.row.policy = "projectOutput"; },
    f => { f.row.report.repositoryChanges.commitSha = "main"; },
    f => { f.row.report.files[0].digest = digest("stale"); },
    f => { f.row.report.files[1].digest = digest("stale"); },
    f => { f.row.evidenceRefs = []; },
    f => { f.row.checkRefs = []; },
  ]) {
    const f = fixture('<link rel="stylesheet" href="main.css">', 'a{background-image:url(bg.jpg)}');
    mutate(f);
    await f.prepare();
    assert.deepEqual(f.calls, []);
  }
  const f = fixture(Array.from({ length: 20 }, (_, i) => '<img src="x' + i + '.png">').join(""));
  await f.prepare();
  assert.equal(f.calls.length, 12);
  const limited = fixture('<img src="a.svg"><img src="b.svg">', "", { "site/a.svg": svg });
  const adapter = await limited.prepare(20);
  assert.equal(limited.calls.length, 1);
  assert.equal(limited.calls[0].limit, 20);
  assert.equal(adapter(limited.input, limited.page), limited.input);
});

test("the binary API reader enforces the byte cap before retaining streamed content", async () => {
  const response = (length, type = "application/octet-stream") => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from("abc"));
      controller.enqueue(Buffer.from("def"));
      controller.close();
    },
  }), { headers: { "content-type": type, ...(length === undefined ? {} : { "content-length": String(length) }) } });
  assert.deepEqual(await readReplayStaticBody(response(6), 6), Buffer.from("abcdef"));
  assert.deepEqual(await readReplayStaticBody(response(), 6), Buffer.from("abcdef"));
  assert.equal(await readReplayStaticBody(response(), 5), undefined);
  assert.equal(await readReplayStaticBody(response(4), 5), undefined);
  assert.equal(await readReplayStaticBody(response(4), 6), undefined);
  assert.equal(await readReplayStaticBody(response(7), 6), undefined);
  assert.equal(await readReplayStaticBody(response(6, "text/html"), 6), undefined);
});
