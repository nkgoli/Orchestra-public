// Proves the bundle-budget gate accepts bounded assets, reports the exact entry that exceeds its allowance,
// and measures each page from a build of its own.
import assert from "node:assert/strict";
import test from "node:test";
import {
  inspectAppBundle,
  MAIN_GZIP_BUDGET_BYTES,
  pageInputs,
  singlePageConfig,
} from "../check-app-bundle-budget.mjs";

const manifest = {
  "index.html": {
    file: "assets/index.js",
    isEntry: true,
  },
};

test("main bundle stays below budget", async () => {
  const report = await inspectAppBundle(manifest, {
    readAsset: async () => new Uint8Array(100),
    gzipByteLength: () => MAIN_GZIP_BUDGET_BYTES,
  });
  assert.equal(report.mainGzipBytes, MAIN_GZIP_BUDGET_BYTES);
});

test("an oversized main bundle fails the executable budget", async () => {
  await assert.rejects(
    inspectAppBundle(manifest, {
      readAsset: async () => new Uint8Array(100),
      gzipByteLength: () => MAIN_GZIP_BUDGET_BYTES + 1,
    }),
    /APP_MAIN_BUNDLE_BUDGET_EXCEEDED/u,
  );
});

test("UI-174: an earlier chat entry cannot hide an oversized desktop entry", async () => {
  const pages = {
    "chat.html": { file: "assets/chat.js", isEntry: true },
    "index.html": { file: "assets/desktop.js", isEntry: true },
  };
  await assert.rejects(inspectAppBundle(pages, {
    readAsset: async file => new Uint8Array(file.endsWith("desktop.js") ? 2 : 1),
    gzipByteLength: bytes => bytes.length === 2 ? MAIN_GZIP_BUDGET_BYTES + 1 : 100,
  }), /APP_MAIN_BUNDLE_BUDGET_EXCEEDED.*index\.html/u);
  const report = await inspectAppBundle(pages, {
    readAsset: async () => new Uint8Array(1), gzipByteLength: () => 100,
  });
  assert.equal(report.mainFile, "assets/desktop.js");
  assert.equal(report.entries.length, 2);
});

test("UI-174: the chat entry carries the same executable entry budget", async () => {
  await assert.rejects(inspectAppBundle({
    ...manifest, "chat.html": { file: "assets/chat.js", isEntry: true },
  }, {
    readAsset: async file => new Uint8Array(file.endsWith("chat.js") ? 2 : 1),
    gzipByteLength: bytes => bytes.length === 2 ? MAIN_GZIP_BUDGET_BYTES + 1 : 100,
  }), /APP_MAIN_BUNDLE_BUDGET_EXCEEDED.*chat\.html/u);
});

test("UI-174: every page is read from the app's build input", () => {
  const input = (value) => ({ build: { rolldownOptions: { input: value } } });
  assert.deepEqual(pageInputs(input({ app: "/app/index.html", chat: "/app/chat.html" })), [
    ["app", "/app/index.html"],
    ["chat", "/app/chat.html"],
  ]);
  assert.deepEqual(pageInputs(input("/app/index.html")), [["app", "/app/index.html"]]);
  assert.deepEqual(pageInputs(input(["/app/index.html", "/app/chat.html"])), [
    ["page0", "/app/index.html"],
    ["page1", "/app/chat.html"],
  ]);
  for (const config of [{}, { build: {} }, input({}), input([]), input({ app: "" }), input([42]), input(null)]) {
    assert.throws(() => pageInputs(config), /APP_BUNDLE_PAGES_MISSING/u);
  }
});

test("NFR-PERF-001: a page is built alone, so code it shares with another page stays in its entry chunk", () => {
  const plugins = [{ name: "app-plugin" }];
  const config = {
    plugins,
    server: { port: 1420 },
    build: {
      target: ["es2023"],
      outDir: "dist",
      manifest: false,
      assetsInlineLimit: 0,
      rolldownOptions: { input: { app: "/app/index.html", chat: "/app/chat.html" }, treeshake: true },
    },
  };
  const page = singlePageConfig(config, "/app", ["chat", "/app/chat.html"], "/tmp/budget");
  assert.equal(page.configFile, false, "the app's configuration file must not add its other pages back");
  assert.equal(page.root, "/app");
  assert.equal(page.plugins, plugins);
  assert.deepEqual(page.build, {
    target: ["es2023"],
    outDir: "/tmp/budget",
    emptyOutDir: true,
    manifest: true,
    assetsInlineLimit: 0,
    rolldownOptions: { input: { chat: "/app/chat.html" }, treeshake: true },
  });
  assert.deepEqual(config.build.rolldownOptions.input, { app: "/app/index.html", chat: "/app/chat.html" });
  assert.equal(config.build.outDir, "dist");
});
