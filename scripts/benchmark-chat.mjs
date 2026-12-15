/** NFR-PERF-001/UI-169. Measure typing with and without transcript updates in isolated Chromium.
 * Requires the local browser pack. No desktop launch, project data, connection or service.
 * The timer after rAF estimates a frame opportunity, not physical pixel presentation. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { distribution } from "./continuity-metrics.mjs";

const root = resolve(import.meta.dirname, "..");
const pack = join(root, "integrations/acp/browser-runtime");
const lock = JSON.parse(await readFile(join(pack, "browser-runtime.lock.json"), "utf8"));
const { chromium } = createRequire(import.meta.url)(join(root, "app/src-tauri/resources/agent-runtime/node_modules/playwright-core"));
const origin = "http://127.0.0.1:1420";
const types = { js: "text/javascript", css: "text/css", png: "image/png", svg: "image/svg+xml", woff2: "font/woff2", webp: "image/webp" };

async function bundle() {
  const { output } = await build({
    root: join(root, "app"), configFile: false, logLevel: "error", plugins: [react()],
    build: { write: false, target: "chrome120", rolldownOptions: { input: join(root, "scripts/benchmark-chat.fixture.jsx") } },
  });
  const files = new Map(output.map(asset => ["/" + asset.fileName, asset]));
  const entry = output.find(asset => asset.isEntry);
  const styles = [...entry.viteMetadata.importedCss].map(path => '<link rel="stylesheet" href="/' + path + '">').join("");
  const html = '<!doctype html><html data-theme="light" data-palette="graphite"><head>' + styles +
    '</head><body><div class="factory-workspace"><main class="factory-workspace__stage">' +
    '<div id="root" class="factory-workspace__content"></div></main></div><script type="module" src="/' +
    entry.fileName + '"></script></body></html>';
  return route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
    const file = files.get(url.pathname);
    if (!file) return route.abort();
    const data = file.type === "chunk" ? file.code : file.source;
    return route.fulfill({ contentType: types[file.fileName.split(".").at(-1)] ?? "application/octet-stream",
      body: typeof data === "string" ? data : Buffer.from(data) });
  };
}

const serve = await bundle();
const browser = await chromium.launch({ executablePath: join(pack, ".prepared", lock.browser.executable),
  headless: true, args: ["--disable-background-networking"] });
try {
  const page = await browser.newPage({ offline: true, acceptDownloads: false, serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.route("**/*", serve);
  await page.goto(origin);
  const input = page.locator("#manager-message");
  await input.waitFor({ state: "visible" });
  await input.focus();
  await page.evaluate(async () => { await document.fonts.ready; });
  const typing = [], withRefresh = [], refreshCommit = [];
  let value = "";
  for (let i = 0; i < 62; i++) {
    for (const key of ["a", "b"]) {
      // Align the start of each sample so a slow refresh cannot borrow time from the next key.
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await page.keyboard.press(key);
      const result = await page.evaluate(() => window.sample);
      assert.deepEqual(errors, []);
      value += key;
      assert.equal(result.value, value);
      assert.ok(result.intact, "Lost focus, caret or newest message");
      if (i < 2) continue;
      (key === "a" ? typing : withRefresh).push(result.frameMs);
      if (key === "b") refreshCommit.push(result.commitMs);
    }
  }
  // Back-to-back edits must also survive if React coalesces transcript updates.
  const burst = "ab".repeat(20);
  await page.keyboard.type(burst);
  const final = await page.evaluate(() => window.sample);
  assert.deepEqual(errors, []);
  assert.equal(final.value, value + burst);
  assert.ok(final.intact);
  console.log({ chromium: browser.version(), messages: 200, burstKeys: burst.length, typingFrameMs: distribution(typing),
    refreshFrameMs: distribution(withRefresh), refreshCommitMs: distribution(refreshCommit) });
} finally {
  await browser.close();
}
