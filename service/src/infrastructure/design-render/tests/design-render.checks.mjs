/**
 * ADR-366 adapters: the design view listener over real loopback HTTP, the packaged-Chromium renderer over a scripted worker process,
 * and the image cache on disk beside its testkit fake.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { DesignViewServer, FileProjectDesignImageStore, PackagedChromiumDesignRenderer } from "../../../../dist/infrastructure/index.js";
import { isPngImage } from "../../../../dist/ports/index.js";
import { parseProjectDesignDocument } from "../../../../dist/domain/index.js";
import { FakeDesignViewGrants, FakeProjectDesignFactory, FakeProjectDesignImageStore, fakeDesignScreenPng } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { renderingOptions } from "../../../../../integrations/acp/browser-runtime/launchers/design-render.mjs";
import { playtest } from "../../../../../integrations/acp/browser-runtime/launchers/playtest.mjs";

const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; "
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** ADR-404: an HTML design's policy: no script, nothing from elsewhere, style attributes in this document only. */
const HTML_POLICY = "default-src 'none'; script-src 'none'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self'; font-src 'self'; "
  + "connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-same-origin";
const ALLOWED_ENVIRONMENT = ["COMSPEC", "PATHEXT", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMDRIVE", "SYSTEMROOT", "WINDIR"];

/** One loopback request with an optional Host header, collected whole. */
function call(url, { method = "GET", host } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method,
      headers: host === undefined ? {} : { host } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on("error", reject);
    request.end();
  });
}

/** A worker process that records its input and answers when the test says. */
class ScriptedWorker extends EventEmitter {
  input = "";
  killed = false;
  stdout = new PassThrough();
  stdin;
  /** Collect stdin and report when it ends. */
  constructor(onInput) {
    super();
    this.stdin = new Writable({ write: (chunk, _encoding, done) => { this.input += chunk; done(); } });
    this.stdin.on("finish", () => onInput(this));
  }
  /** Record the kill. */
  kill() { this.killed = true; return true; }
  /** Write result lines, then exit. */
  answer(lines) {
    for (const line of lines) this.stdout.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);
    this.stdout.end();
    this.stdout.on("end", () => this.emit("close", 0));
    this.stdout.resume();
  }
}

/** Verify the listener's capability URLs and headers, the renderer's process contract, and the cache's custody. */
export async function verifyContract() {
  const view = { name: "emberfall", revision: 3, title: "Emberfall screens", screens: [{ id: "title" }, { id: "hud" }] };

  /** A page root with the built page, its assets and a file the listener must never serve. */
  async function pageRoot() {
    const root = await mkdtemp(join(tmpdir(), "orchestra-design-page-"));
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "design-render.html"), "<!doctype html><title>Design</title>");
    await writeFile(join(root, "assets", "design-render-abc.js"), "console.log('drawn');");
    await writeFile(join(root, "assets", "design-render-abc.css"), "body{margin:0}");
    await writeFile(join(root, "assets", "inter.woff2"), Buffer.from([0x77, 0x4f, 0x46, 0x32]));
    await writeFile(join(root, "secret.txt"), "not served");
    return root;
  }

  await assertContractCase("ADR-366 decision 2: a live grant serves only the page, its assets and its revision, with headers that forbid caching, sniffing, framing and referrers", async () => {
    const root = await pageRoot();
    let now = 1_000;
    let next = 0;
    const server = new DesignViewServer({ pageRoot: root, clock: { now: () => now }, token: () => `${"t".repeat(40)}${String(next += 1).padStart(3, "0")}` });
    try {
      const grant = await server.grant({ view, ttlMs: 60_000 });
      assert.match(grant.url, /^http:\/\/127\.0\.0\.1:\d+\/d\/t{40}001\/$/u);
      assert.equal(grant.expiresAtMs, 61_000);
      const page = await call(`${grant.url}?screen=title`);
      assert.deepEqual([page.status, page.headers["content-type"], page.body.toString()], [200, "text/html; charset=utf-8", "<!doctype html><title>Design</title>"]);
      assert.deepEqual([page.headers["content-security-policy"], page.headers["cache-control"], page.headers["x-content-type-options"], page.headers["referrer-policy"],
        page.headers["x-frame-options"], page.headers["cross-origin-resource-policy"], page.headers["cross-origin-opener-policy"]],
      [POLICY, "no-store", "nosniff", "no-referrer", "DENY", "same-origin", "same-origin"]);
      const document = await call(`${grant.url}document.json`);
      assert.deepEqual([document.status, document.headers["content-type"], JSON.parse(document.body.toString())], [200, "application/json; charset=utf-8", view]);
      for (const [asset, type] of [["design-render-abc.js", "text/javascript; charset=utf-8"], ["design-render-abc.css", "text/css; charset=utf-8"], ["inter.woff2", "font/woff2"]]) {
        const response = await call(`${grant.url}assets/${asset}`);
        assert.deepEqual([response.status, response.headers["content-type"]], [200, type], asset);
      }
      const head = await call(grant.url, { method: "HEAD" });
      assert.deepEqual([head.status, head.body.length], [200, 0]);
      for (const path of ["secret.txt", "assets/missing.js", "assets/page.html", "assets/..%2fsecret.js", "design-render.html", "assets/"]) {
        assert.equal((await call(`${grant.url}${path}`)).status, 404, path);
      }
      // Another method, another host name or another capability gets nothing.
      assert.equal((await call(grant.url, { method: "POST" })).status, 405);
      assert.equal((await call(grant.url, { host: `localhost:${new URL(grant.url).port}` })).status, 421);
      const origin = new URL(grant.url).origin;
      for (const path of ["/", `/d/${"u".repeat(43)}/`, "/d/short/", `/d/${"t".repeat(40)}001`]) assert.equal((await call(`${origin}${path}`)).status, 404, path);
      // A grant ends when it expires or is revoked.
      const second = await server.grant({ view: { ...view, revision: 4 }, ttlMs: 1_000 });
      assert.equal(JSON.parse((await call(`${second.url}document.json`)).body.toString()).revision, 4);
      now = 2_000;
      assert.equal((await call(`${second.url}document.json`)).status, 404);
      assert.equal((await call(grant.url)).status, 200);
      grant.revoke();
      assert.equal((await call(grant.url)).status, 404);
      // At most 64 grants live at once; the oldest goes first.
      const grants = [];
      for (let index = 0; index < 65; index += 1) grants.push(await server.grant({ view, ttlMs: 60_000 }));
      assert.equal((await call(grants[0].url)).status, 404);
      assert.equal((await call(grants[64].url)).status, 200);
      for (const ttlMs of [0, 1.5, -1]) await assert.rejects(server.grant({ view, ttlMs }), /DESIGN_VIEW_GRANT_INVALID/u);
      // A capability is 32 random bytes in base64url; anything else is never granted.
      const forged = new DesignViewServer({ pageRoot: root, clock: { now: () => 0 }, token: () => "../../secret" });
      await assert.rejects(forged.grant({ view, ttlMs: 1_000 }), /DESIGN_VIEW_GRANT_INVALID/u);
      await forged.close();
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-389 stage B/NFR-SEC-001: a grant serves the images its revision shows, by reference, and no other grant's, reference's or format's", async () => {
    const root = await pageRoot();
    let next = 0;
    const server = new DesignViewServer({ pageRoot: root, clock: { now: () => 0 }, token: () => `${"i".repeat(40)}${String(next += 1).padStart(3, "0")}` });
    const logo = "deliverable:task-brand/brand/logo.png";
    const photo = `input:${"a".repeat(64)}`;
    const vector = `input:${"c".repeat(64)}`;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 2]);
    const image = (url, ref, options) => call(`${url}image?ref=${encodeURIComponent(ref)}`, options);
    try {
      // ADR-488: a WebP picture is served as such.
      const generated = "deliverable:task-9/generated-images/image-1.webp";
      const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 26, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
      const grant = await server.grant({ view, ttlMs: 60_000, images: new Map([[logo, { content: png, mediaType: "image/png" }],
        [photo, { content: jpeg, mediaType: "image/jpeg" }], [vector, { content: Buffer.from("<svg/>"), mediaType: "image/svg+xml" }],
        [generated, { content: webp, mediaType: "image/webp" }]]) });
      const served = await image(grant.url, generated);
      assert.deepEqual([served.status, served.headers["content-type"], [...served.body]], [200, "image/webp", [...webp]]);
      const shown = await image(grant.url, logo);
      assert.deepEqual([shown.status, shown.headers["content-type"], [...shown.body]], [200, "image/png", [...png]]);
      assert.deepEqual([shown.headers["content-security-policy"], shown.headers["cache-control"], shown.headers["x-content-type-options"]], [POLICY, "no-store", "nosniff"]);
      assert.deepEqual([(await image(grant.url, photo)).headers["content-type"], (await image(grant.url, photo, { method: "HEAD" })).body.length], ["image/jpeg", 0]);
      // Not another format, a reference the revision does not show, a missing reference, another path or another grant.
      const other = await server.grant({ view, ttlMs: 60_000 });
      for (const response of [await image(grant.url, vector), await image(grant.url, `input:${"d".repeat(64)}`), await call(`${grant.url}image`),
        await call(`${grant.url}image?ref=`), await image(`${grant.url}image/`, logo), await image(other.url, logo)]) {
        assert.equal(response.status, 404);
      }
      grant.revoke();
      assert.equal((await image(grant.url, logo)).status, 404);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-404/NFR-SEC-001: an HTML design's grant serves each screen as a script-free page under the HTML policy, its stylesheet, fonts and images, and nothing else", async () => {
    const root = await pageRoot();
    await writeFile(join(root, "assets", "design-fonts.css"), "@font-face{font-family:\"Inter Variable\";src:url(./inter.woff2)}");
    let next = 0;
    const server = new DesignViewServer({ pageRoot: root, clock: { now: () => 0 }, token: () => `${"h".repeat(40)}${String(next += 1).padStart(3, "0")}` });
    const designs = new FakeProjectDesignFactory();
    const bakery = parseProjectDesignDocument(designs.htmlBakery());
    const htmlView = { name: "bakery", revision: 2, title: bakery.title, format: "html", tokens: bakery.tokens, css: bakery.css,
      screens: bakery.screens.map(({ id, title, device, html }) => ({ id, title, ...(device === undefined ? {} : { device }), html })) };
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    try {
      const grant = await server.grant({ view: htmlView, ttlMs: 60_000, images: new Map([[designs.photoImage, { content: png, mediaType: "image/png" }]]) });
      // Without a screen the first one is served; each page carries the HTML design's policy and the listener's other headers.
      const first = await call(grant.url);
      const home = await call(`${grant.url}?screen=home`);
      assert.deepEqual([first.status, first.body.toString()], [200, home.body.toString()]);
      assert.deepEqual([home.headers["content-type"], home.headers["content-security-policy"], home.headers["cache-control"], home.headers["x-frame-options"]],
        ["text/html; charset=utf-8", HTML_POLICY, "no-store", "DENY"]);
      const page = home.body.toString();
      assert.match(page, /data-design-format="html" data-design-ready="true" data-design-screen="home"/u);
      assert.match(page, /<a class="pill" href="\?screen=cart">Order now<\/a>/u);
      assert.match(page, new RegExp(`src="image\\?ref=${encodeURIComponent(designs.photoImage)}"`, "u"));
      assert.doesNotMatch(page, /<script|input:|screen:/u);
      assert.match((await call(`${grant.url}?screen=cart`)).body.toString(), /<button popovertarget="paid">Pay \$14<\/button>/u);
      // The stylesheet starts from the tokens; the picture the grant does not hold is drawn as none.
      const css = await call(`${grant.url}design.css`);
      assert.deepEqual([css.status, css.headers["content-type"], css.headers["content-security-policy"]], [200, "text/css; charset=utf-8", HTML_POLICY]);
      assert.match(css.body.toString(), /--design-primary: #9a3412;[\s\S]*none center \/ cover/u);
      // The bundled fonts and their stylesheet, and the images the grant holds, under the same policy.
      for (const [path, type] of [["assets/design-fonts.css", "text/css; charset=utf-8"], ["assets/inter.woff2", "font/woff2"],
        [`image?ref=${encodeURIComponent(designs.photoImage)}`, "image/png"]]) {
        const response = await call(`${grant.url}${path}`);
        assert.deepEqual([response.status, response.headers["content-type"], response.headers["content-security-policy"]], [200, type, HTML_POLICY], path);
      }
      // Not the render page's scripts, the block page or its document, a screen the design lacks, another file or another picture.
      for (const path of ["assets/design-render-abc.js", "document.json", "?screen=menu", "secret.txt", "design-render.html",
        `image?ref=${encodeURIComponent(designs.heroImage)}`]) {
        const response = await call(`${grant.url}${path}`);
        assert.deepEqual([response.status, response.headers["content-security-policy"]], [404, HTML_POLICY], path);
      }
      assert.equal((await call(grant.url, { host: `localhost:${new URL(grant.url).port}` })).status, 421);
      // A block design's grant is unchanged by it.
      const blocks = await server.grant({ view, ttlMs: 60_000 });
      assert.deepEqual([(await call(blocks.url)).headers["content-security-policy"], (await call(`${blocks.url}document.json`)).status], [POLICY, 200]);
      // Stored markup that no longer reads is served as a page that names only its code.
      const stale = await server.grant({ view: { ...htmlView, screens: [{ id: "home", title: "Home", html: "<script>alert(1)</script>" }] }, ttlMs: 60_000 });
      const stalePage = (await call(stale.url)).body.toString();
      assert.match(stalePage, /data-design-error="DESIGN_RENDER_MARKUP_INVALID"/u);
      assert.doesNotMatch(stalePage, /alert/u);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-366: without the built page or a verified runtime pack, the page is unavailable until it is there", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-design-page-"));
    const server = new DesignViewServer({ pageRoot: root, clock: { now: () => 0 } });
    let verified = false;
    const guarded = new DesignViewServer({ pageRoot: root, clock: { now: () => 0 }, ready: async () => { if (!verified) throw new Error("RUNTIME_PACK_UNVERIFIED"); } });
    try {
      await assert.rejects(server.grant({ view, ttlMs: 1_000 }), /DESIGN_RENDER_PAGE_UNAVAILABLE/u);
      await writeFile(join(root, "design-render.html"), "<!doctype html>");
      const grant = await server.grant({ view, ttlMs: 1_000 });
      assert.equal((await call(grant.url)).status, 200);
      await assert.rejects(guarded.grant({ view, ttlMs: 1_000 }), /DESIGN_RENDER_PAGE_UNAVAILABLE/u);
      verified = true;
      assert.match((await guarded.grant({ view, ttlMs: 1_000 })).url, /^http:\/\/127\.0\.0\.1:\d+\/d\/[A-Za-z0-9_-]{43}\/$/u);
    } finally {
      await server.close();
      await guarded.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  /** A renderer over scripted workers and a manual timer; `respond` answers each worker once its input ends. */
  function rendererFixture(respond, overrides = {}) {
    const spawned = [];
    const timers = [];
    const grants = new FakeDesignViewGrants();
    const renderer = new PackagedChromiumDesignRenderer({
      nodeExecutable: "/runtime/orchestra-agent-node", workerPath: "/runtime/browser-runtime/launchers/design-render.mjs", stateRoot: "/data/design-render",
      grants, developmentArguments: ["--executable-path", "/chromium/chrome"],
      spawn: (command, args, options) => {
        const worker = new ScriptedWorker((child) => respond(child, JSON.parse(child.input)));
        spawned.push({ command, args, options, worker });
        return worker;
      },
      schedule: (callback, delayMs) => {
        const timer = { callback, delayMs, cancelled: false };
        timers.push(timer);
        return () => { timer.cancelled = true; };
      },
      ...overrides,
    });
    return { renderer, spawned, timers, grants };
  }
  const shots = [{ screenId: "title", width: 1280 }, { screenId: "hud", width: 1280 }, { screenId: "menu", width: 390 }];
  const base64 = (bytes) => Buffer.from(bytes).toString("base64");

  await assertContractCase("paired workers drain failed siblings and decline heavy or untrusted bundles", async () => {
    const entry = "index.html";
    const files = [[entry, base64("<button>Join</button>")]];
    const request = { files, entry, widths: [390, 1040], pairedTrials: true };
    // Exercise worker scheduling without launching a browser. A failed setup
    // never retries the gesture or returns partial rows from the other width.
    for (const [overrides, count] of [
      [{}, 2], [{ scenario: "quiz" }, 2], [{ scenario: "dog" }, 2],
      [{ scenario: "aquarium" }, 1], [{ scenario: "koi" }, 1],
      [{ widths: [390] }, 1], [{ widths: [390, 390] }, 1], [{ pairedTrials: "true" }, 1],
      [{ files: [[entry, base64("<canvas></canvas>")]] }, 1],
      [{ files: [...files, ["app.js", base64("requestAnimationFrame(draw)")]] }, 1],
      [{ files: [...files, ["model.glb", base64("binary")]] }, 1],
      [{ files: [...files, ["api/quiz", base64("{}")]] }, 1],
      [{ scenario: "quiz", files: [...files, ["api/quiz", base64("{}")]] }, 2],
      [{ scenario: "quiz", files: [...files, ["api/questions", base64("[]")]] }, 2],
      [{ scenario: "quiz", files: [...files, ["api/quiz", base64(" ".repeat(128 * 1024 + 1))]] }, 1],
      [{ scenario: "quiz", files: [...files, ["api/game", base64("{}")]] }, 1],
      [{ files: [...files, ["style.css", base64(" ".repeat(256 * 1024))]] }, 1],
    ]) {
      let opened = 0, closed = 0;
      const browser = {
        async newPage() {
          if (++opened === 2) throw new Error("second");
          return { async close() { await new Promise(resolve => setImmediate(resolve)); closed++; } };
        },
        async newContext() { throw new Error("first"); },
      };
      await assert.rejects(playtest(browser, { ...request, ...overrides }), /first/u);
      assert.equal(opened, count);
      assert.equal(closed, 1);
    }
  });

  await assertContractCase("only two eligible viewports with fresh pressure approval may overlap at worker admission", async () => {
    let healthy = true;
    const input = { entry: "index.html", widths: [1040, 390], files: [["index.html", Buffer.from("<button>Start</button>")]] };
    const answer = (worker, request) => {
      healthy = !healthy;
      worker.answer([request.widths.map(width => ({ width, status: "state", issues: [], colors: 11, edges: 222, dominant: 90 }))]);
    };
    const options = { workerPath: fileURLToPath(import.meta.url) };
    const { renderer, spawned } = rendererFixture(answer, { ...options, allowPairedTrials: () => healthy });
    const rows = await Promise.all([renderer.playtest(input), renderer.playtest(input)]);
    assert.deepEqual(rows.map(results => results.map(row => row.width)), [input.widths, input.widths]);
    await renderer.playtest({ ...input, scenario: "koi" });
    await renderer.playtest({ ...input, widths: [1040] });
    await renderer.playtest({ ...input, widths: [1040, 1040] });
    assert.deepEqual(spawned.map(({ worker }) => JSON.parse(worker.input).pairedTrials), [true, undefined, undefined, undefined, undefined]);
    for (const extra of [{}, { allowPairedTrials() { throw new Error("no reading"); } }]) {
      const guarded = rendererFixture(answer, { ...options, ...extra });
      assert.equal((await guarded.renderer.playtest({ ...input, pairedTrials: true })).length, 2);
      assert.equal(JSON.parse(guarded.spawned[0].worker.input).pairedTrials, undefined);
    }
  });

  await assertContractCase("paired rendering stays within one static revision and respects pressure at queue admission", async () => {
    let healthy = true;
    const { renderer, spawned } = rendererFixture(worker => {
      healthy = !healthy;
      worker.answer([{ screenId: "title", ok: false, code: "DESIGN_RENDER_PAGE_FAILED" }]);
    }, { allowPairedScreens: () => healthy });
    const html = { ...view, format: "html" };
    const input = { view: html, shots: shots.map(shot => ({ ...shot, height: 800 })), timeoutMs: 5000, maxBytes: 1024 };
    await Promise.all([renderer.render(input), renderer.render(input), renderer.render(input)]);
    healthy = true;
    await renderer.render({ ...input, view });
    healthy = true;
    await renderer.render({ ...input, images: new Map([["photo", { content: fakeDesignScreenPng("title", 1280), mediaType: "image/png" }]]) });
    healthy = true;
    await renderer.render({ ...input, shots: input.shots.slice(0, 1) });
    assert.deepEqual(spawned.map(({ worker }) => JSON.parse(worker.input).pairedScreens),
      [true, undefined, true, undefined, undefined, undefined]);
  });

  await assertContractCase("a silent static renderer gets one serial attempt on the same grant and time budget", async () => {
    const input = { view: { ...view, format: "html" }, shots: shots.slice(0, 2).map(s => ({ ...s, height: 800 })),
      timeoutMs: 5000, maxBytes: 1024 };
    const options = { allowPairedScreens: () => true };
    let calls = 0;
    const restarted = rendererFixture(worker => worker.answer(++calls === 1 ? [] : [
      { screenId: "title", ok: true, png: base64(fakeDesignScreenPng("title", 1280)) },
    ]), options);
    assert.deepEqual([...(await restarted.renderer.render(input)).keys()], ["title"]);
    const [first, second] = restarted.spawned.map(s => JSON.parse(s.worker.input));
    assert.equal(first.pairedScreens, true);
    assert.equal(second.pairedScreens, undefined);
    assert.deepEqual(first.shots, second.shots);
    assert.ok(second.timeoutMs <= first.timeoutMs);
    assert.equal(restarted.timers[1].delayMs, second.timeoutMs);
    const silent = rendererFixture(worker => worker.answer([]), options);
    assert.equal((await silent.renderer.render(input)).size, 0);
    assert.equal(silent.spawned.length, 2);
    const refused = rendererFixture(worker => worker.answer([{ screenId: "title", ok: false, code: "DESIGN_IMAGE_TOO_LARGE" }]), options);
    assert.equal((await refused.renderer.render(input)).size, 0);
    assert.equal(refused.spawned.length, 1);
  });

  await assertContractCase("GPU pressure changes only the next renderer launch, keeping older worker arguments and trial isolation", async () => {
    let software = false;
    const { renderer, spawned } = rendererFixture(worker => {
      software = !software;
      worker.answer([]);
    }, { softwareRendering: () => software });
    const draw = () => renderer.render({ view, shots: shots.slice(0, 1), timeoutMs: 5_000, maxBytes: 1_024 });
    await Promise.all([draw(), draw(), draw()]);
    const flags = spawned.map(({ options }) => renderingOptions(false, options.env).args);
    assert.deepEqual(flags.map(args => args.includes("--disable-gpu")), [false, true, false]);
    assert.equal(flags[1].includes("--use-angle=swiftshader"), true);
    assert.deepEqual(spawned[0].args, spawned[1].args, "an older worker must still recognize the CLI");
    const trial = renderingOptions(true, {});
    assert.equal(trial.chromiumSandbox, true);
    assert.equal(trial.args.includes("--host-resolver-rules=MAP * ~NOTFOUND"), true);
    assert.equal(trial.args.includes("--disable-gpu"), true);
  });

  await assertContractCase("ADR-366 decision 3: the worker runs on the agent Node runtime with a scrubbed environment, and only wanted PNGs within bounds are kept", async () => {
    const oversized = new Uint8Array([...fakeDesignScreenPng("menu", 390), ...new Uint8Array(80)]);
    const { renderer, spawned, timers, grants } = rendererFixture((worker) => worker.answer([
      { screenId: "title", ok: true, png: base64(fakeDesignScreenPng("title", 1280)) },
      { screenId: "hud", ok: false, code: "DESIGN_RENDER_CAPTURE_FAILED" },
      { screenId: "menu", ok: true, png: base64(oversized) },
      { screenId: "extra", ok: true, png: base64(fakeDesignScreenPng("extra", 1280)) },
      { screenId: "title", ok: true, png: base64(new Uint8Array([1, 2, 3])) },
      "not json",
    ]));
    const images = await renderer.render({ view, shots, timeoutMs: 20_000, maxBytes: 64 });
    assert.deepEqual([...images.keys()], ["title"]);
    assert.deepEqual(images.get("title"), fakeDesignScreenPng("title", 1280));
    const [{ command, args, options, worker }] = spawned;
    assert.deepEqual([command, args], ["/runtime/orchestra-agent-node",
      ["/runtime/browser-runtime/launchers/design-render.mjs", "/data/design-render", "--executable-path", "/chromium/chrome"]]);
    assert.deepEqual([options.stdio, options.windowsHide], [["pipe", "pipe", "ignore"], true]);
    assert.deepEqual(Object.keys(options.env).filter((name) => !ALLOWED_ENVIRONMENT.includes(name)), [], "no inherited credentials or paths");
    assert.deepEqual(JSON.parse(worker.input), { timeoutMs: 20_000, maxBytes: 64, shots: [
      { screenId: "title", width: 1280, url: "http://127.0.0.1:43210/d/design-view-0001/?screen=title" },
      { screenId: "hud", width: 1280, url: "http://127.0.0.1:43210/d/design-view-0001/?screen=hud" },
      { screenId: "menu", width: 390, url: "http://127.0.0.1:43210/d/design-view-0001/?screen=menu" }] });
    // The URL outlives the render by five seconds at most, and is revoked as soon as it ends.
    assert.deepEqual(grants.grants.map(({ ttlMs, revoked }) => ({ ttlMs, revoked })), [{ ttlMs: 25_000, revoked: true }]);
    assert.deepEqual([timers[0].delayMs, timers[0].cancelled, worker.killed], [20_000, true, false]);
    assert.equal(isPngImage(images.get("title")), true);
    assert.deepEqual(await renderer.render({ view, shots: [], timeoutMs: 20_000, maxBytes: 64 }), new Map());
    assert.equal(spawned.length, 1, "nothing to draw starts nothing");
    // ADR-389 stage B: the revision's images go to its grant, which serves them to the page; the worker never sees them.
    const logo = "deliverable:task-brand/brand/logo.png";
    const pictured = rendererFixture((worker) => worker.answer([{ screenId: "title", ok: true, png: base64(fakeDesignScreenPng("title", 1280)) }]));
    await pictured.renderer.render({ view, shots: shots.slice(0, 1), timeoutMs: 20_000, maxBytes: 64,
      images: new Map([[logo, { content: new Uint8Array([0x47, 0x49, 0x46]), mediaType: "image/gif" }]]) });
    assert.deepEqual(pictured.grants.grants[0].images, [{ ref: logo, mediaType: "image/gif", byteLength: 3 }]);
    assert.deepEqual(Object.keys(JSON.parse(pictured.spawned[0].worker.input)).sort(), ["maxBytes", "shots", "timeoutMs"]);
    // ADR-404: an HTML screen's shot carries its device's height, which the worker's page fills at least.
    const tall = rendererFixture((worker) => worker.answer([{ screenId: "title", ok: true, png: base64(fakeDesignScreenPng("title", 390)) }]));
    await tall.renderer.render({ view, shots: [{ screenId: "title", width: 390, height: 844 }], timeoutMs: 20_000, maxBytes: 64 });
    assert.deepEqual(JSON.parse(tall.spawned[0].worker.input).shots,
      [{ screenId: "title", width: 390, height: 844, url: "http://127.0.0.1:43210/d/design-view-0001/?screen=title" }]);
  });

  await assertContractCase("ADR-498/NFR-SEC-001: the worker maps HTML screens in its elements mode and draws one loopback page in its page mode; a map out of shape is left out", async () => {
    const elements = [{ path: "main > section:nth-of-type(2) > button", tag: "button", text: "Sign up", label: "Create an account",
      box: { x: 24, y: 610, width: 120, height: 44 } }];
    const mapped = rendererFixture((worker) => worker.answer([
      { screenId: "title", ok: true, width: 1280, height: 900, elements },
      // A path that does not end at its own tag, words over two lines and a box too small to point at each leave their map out.
      { screenId: "hud", ok: true, width: 1280, height: 900, elements: [{ ...elements[0], path: "main > a" }] },
      { screenId: "menu", ok: true, width: 390, height: 844, elements: [{ ...elements[0], text: "Sign\nup" }] },
      { screenId: "extra", ok: true, width: 1280, height: 900, elements },
      "not json",
    ]));
    const maps = await mapped.renderer.elements({ view, shots, timeoutMs: 20_000 });
    assert.deepEqual([...maps.entries()], [["title", { width: 1280, height: 900, elements }]]);
    assert.deepEqual(JSON.parse(mapped.spawned[0].worker.input), { mode: "elements", timeoutMs: 20_000, maxBytes: 1024, shots: [
      { screenId: "title", width: 1280, url: "http://127.0.0.1:43210/d/design-view-0001/?screen=title" },
      { screenId: "hud", width: 1280, url: "http://127.0.0.1:43210/d/design-view-0001/?screen=hud" },
      { screenId: "menu", width: 390, url: "http://127.0.0.1:43210/d/design-view-0001/?screen=menu" }] });
    assert.deepEqual(mapped.grants.grants.map(({ revoked }) => revoked), [true], "the design grant ends with the map");
    const tiny = rendererFixture((worker) => worker.answer([{ screenId: "title", ok: true, width: 1280, height: 900,
      elements: [{ ...elements[0], box: { x: 0, y: 0, width: 3, height: 40 } }] }]));
    assert.equal((await tiny.renderer.elements({ view, shots: shots.slice(0, 1), timeoutMs: 20_000 })).size, 0);

    // Page mode: one loopback page, no design grant, its picture a PNG within bounds and its path without a query.
    const png = fakeDesignScreenPng("page", 1024);
    const page = { screenId: "page", ok: true, png: base64(png), path: "/preview/cap/settings", width: 1024, height: 700, elements };
    const paged = rendererFixture((worker) => worker.answer([page]));
    const drawn = await paged.renderer.snapshot({ url: "http://127.0.0.1:5173/preview/cap/settings", width: 1024, height: 700, timeoutMs: 20_000, maxBytes: 1_024 });
    assert.deepEqual(drawn, { width: 1024, height: 700, elements, path: "/preview/cap/settings", png });
    assert.deepEqual(JSON.parse(paged.spawned[0].worker.input), { mode: "page", timeoutMs: 20_000, maxBytes: 1_024,
      shots: [{ screenId: "page", width: 1024, height: 700, url: "http://127.0.0.1:5173/preview/cap/settings" }] });
    assert.equal(paged.grants.grants.length, 0);
    for (const changed of [{ png: base64(new Uint8Array([1, 2, 3])) }, { png: base64(new Uint8Array([...png, ...new Uint8Array(2_048)])) },
      { path: "/settings?tab=1" }, { path: "https://example.com/" }, { elements: [{ ...elements[0], tag: "a" }] }, { ok: false, code: "DESIGN_RENDER_CAPTURE_FAILED" }]) {
      const refused = rendererFixture((worker) => worker.answer([{ ...page, ...changed }]));
      assert.equal(await refused.renderer.snapshot({ url: "http://127.0.0.1:5173/", width: 1024, height: 700, timeoutMs: 20_000, maxBytes: 1_024 }), undefined,
        JSON.stringify(changed).slice(0, 60));
    }
  });

  await assertContractCase("ADR-366: renders run one at a time; a worker past its time or its output size is stopped, and a missing runtime says so", async () => {
    const held = [];
    const queued = rendererFixture((worker) => held.push(worker));
    const first = queued.renderer.render({ view, shots: shots.slice(0, 1), timeoutMs: 5_000, maxBytes: 1_024 });
    const second = queued.renderer.render({ view: { ...view, revision: 4 }, shots: shots.slice(1, 2), timeoutMs: 5_000, maxBytes: 1_024 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(queued.spawned.length, 1, "the second render waits for the first");
    held[0].answer([{ screenId: "title", ok: true, png: base64(fakeDesignScreenPng("title", 1280)) }]);
    assert.deepEqual([...(await first).keys()], ["title"]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(queued.spawned.length, 2);
    held[1].answer([{ screenId: "hud", ok: true, png: base64(fakeDesignScreenPng("hud", 1280)) }]);
    assert.deepEqual([...(await second).keys()], ["hud"]);

    const slow = rendererFixture(() => undefined);
    const timed = slow.renderer.render({ view, shots, timeoutMs: 5_000, maxBytes: 1_024 });
    await new Promise((resolve) => setImmediate(resolve));
    slow.timers[0].callback();
    await assert.rejects(timed, /DESIGN_RENDER_TIMED_OUT/u);
    assert.deepEqual([slow.spawned[0].worker.killed, slow.grants.grants[0].revoked], [true, true]);

    const chatty = rendererFixture((worker) => worker.answer(["x".repeat(4_000)]));
    await assert.rejects(chatty.renderer.render({ view, shots: shots.slice(0, 1), timeoutMs: 5_000, maxBytes: 1_024 }), /DESIGN_RENDER_OUTPUT_TOO_LARGE/u);
    assert.equal(chatty.spawned[0].worker.killed, true);

    const missing = rendererFixture((worker) => worker.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
    await assert.rejects(missing.renderer.render({ view, shots, timeoutMs: 5_000, maxBytes: 1_024 }), /DESIGN_RENDER_UNAVAILABLE/u);
    // A failed render never blocks the next one.
    let fails = true;
    const recovering = rendererFixture((worker) => (fails ? worker.emit("error", new Error("crash"))
      : worker.answer([{ screenId: "title", ok: true, png: base64(fakeDesignScreenPng("title", 1280)) }])));
    await assert.rejects(recovering.renderer.render({ view, shots: shots.slice(0, 1), timeoutMs: 5_000, maxBytes: 1_024 }), /DESIGN_RENDER_UNAVAILABLE/u);
    fails = false;
    assert.deepEqual([...(await recovering.renderer.render({ view, shots: shots.slice(0, 1), timeoutMs: 5_000, maxBytes: 1_024 })).keys()], ["title"]);

    const root = await mkdtemp(join(tmpdir(), "orchestra-design-worker-"));
    try {
      const workerPath = join(root, "design-render.mjs");
      await writeFile(workerPath, "export {};");
      let verified = true;
      const present = rendererFixture(() => undefined, { workerPath, ready: async () => { if (!verified) throw new Error("UNVERIFIED"); } });
      assert.equal(await present.renderer.unavailable(), undefined);
      verified = false;
      assert.equal(await present.renderer.unavailable(), "DESIGN_RENDER_UNAVAILABLE");
      assert.equal(await rendererFixture(() => undefined, { workerPath: join(root, "absent.mjs") }).renderer.unavailable(), "DESIGN_RENDER_UNAVAILABLE");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const root = await mkdtemp(join(tmpdir(), "orchestra-design-images-"));
  try {
    for (const [name, store] of [["file store", new FileProjectDesignImageStore(root)], ["testkit fake", new FakeProjectDesignImageStore()]]) {
      await assertContractCase(`ADR-366: the ${name} keeps one PNG per key, refuses other bytes, keeps projects apart and removes a project's images`, async () => {
        const title = fakeDesignScreenPng("title", 1280);
        await store.keep("project-1", "design-image:v1:emberfall@3#title", title);
        assert.deepEqual(await store.read("project-1", "design-image:v1:emberfall@3#title"), title);
        await store.keep("project-1", "design-image:v1:emberfall@3#title", fakeDesignScreenPng("other", 390));
        assert.deepEqual(await store.read("project-1", "design-image:v1:emberfall@3#title"), title, "a revision's image is written once");
        assert.equal(await store.read("project-1", "design-image:v1:emberfall@3#hud"), undefined);
        assert.equal(await store.read("project-2", "design-image:v1:emberfall@3#title"), undefined);
        await assert.rejects(store.keep("project-1", "design-image:v1:emberfall@3#hud", new Uint8Array([1, 2, 3])), /DESIGN_IMAGE_INVALID/u);
        await store.keep("project-2", "design-image:v1:emberfall@3#title", title);
        await store.deleteProject("project-1");
        assert.equal(await store.read("project-1", "design-image:v1:emberfall@3#title"), undefined);
        assert.deepEqual(await store.read("project-2", "design-image:v1:emberfall@3#title"), title);
      });
    }
    await assertContractCase("ADR-366: the file store names folders and files by digest and reads back only an intact PNG", async () => {
      const store = new FileProjectDesignImageStore(root);
      const [directory] = await readdir(root);
      assert.match(directory, /^[a-f0-9]{64}$/u);
      const [file] = await readdir(join(root, directory));
      assert.match(file, /^[a-f0-9]{64}\.png$/u);
      await writeFile(join(root, directory, file), "tampered");
      assert.equal(await store.read("project-2", "design-image:v1:emberfall@3#title"), undefined);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
