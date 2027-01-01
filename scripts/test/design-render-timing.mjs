/**
 * Compare serial and paired screenshots through the real grant, worker and packaged browser.
 * Use only generated pages, one software-rendered browser at a time. Timings are observations,
 * not thresholds. Every ordered image must match the serial output byte for byte.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseProjectDesignDocument } from "../../service/dist/domain/index.js";
import { DesignViewServer, PackagedChromiumDesignRenderer } from "../../service/dist/infrastructure/index.js";

const root = resolve(import.meta.dirname, "../..");
const pack = join(root, "integrations/acp/browser-runtime");
const { browser } = createRequire(import.meta.url)(join(pack, "browser-runtime.lock.json"));
const view = { name: "reading", revision: 1, ...parseProjectDesignDocument({
  format: "html", title: "Reading list", tokens: { font: "inter" },
  css: "main{padding:6vw;background:linear-gradient(125deg,#ecedff,#dbfbee);min-height:95vh} article{padding:1em;border-bottom:1px solid #abc}",
  screens: ["notes", "books", "search", "recent"].map((id, index) => ({
    id, title: id,
    html: "<main><h1>" + id + "</h1>" + Array.from({ length: index + 6 }, (_, i) =>
      '<article><svg width="60" height="20"><circle cx="12" cy="10" r="9" fill="#394179"/></svg> Volume ' + (i + 1) + "</article>").join("") + "</main>",
  })),
}) };
const shots = view.screens.map(({ id }, index) => index % 2 === 0
  ? { screenId: id, width: 1280, height: 800 } : { screenId: id, width: 390, height: 844 });
const grants = new DesignViewServer({ pageRoot: join(root, "app/dist-design-render"), clock: { now: Date.now } });
const stateRoot = await mkdtemp(join(tmpdir(), "orchestra-design-timing-"));
const median = xs => {
  const sorted = [...xs].sort((a, b) => a - b);
  return Math.round((sorted[1] + sorted[2]) / 2);
};
try {
  let paired = false;
  const renderer = new PackagedChromiumDesignRenderer({
    nodeExecutable: process.execPath, stateRoot, grants, softwareRendering: () => true,
    workerPath: join(pack, "launchers/design-render.mjs"), allowPairedScreens: () => paired,
    developmentArguments: ["--executable-path", join(pack, ".prepared", browser.executable),
      "--playwright-core", join(root, "app/src-tauri/resources/agent-runtime/node_modules/playwright-core")],
  });
  const run = subset => renderer.render({ view, shots: subset, timeoutMs: 60_000, maxBytes: 4 * 1024 * 1024 });
  const hashes = images => [...images.values()].map(bytes => createHash("sha256").update(bytes).digest("hex"));
  const expected = hashes(await run(shots));
  assert.equal(new Set(expected).size, shots.length);
  for (const count of [2, 4]) {
    const serial = [], pairs = [];
    const subset = shots.slice(0, count);
    for (paired of [false, true, true, false, true, false, false, true]) {
      const start = performance.now();
      const images = await run(subset);
      (paired ? pairs : serial).push(Math.round(performance.now() - start));
      assert.deepEqual([...images.keys()], subset.map(shot => shot.screenId));
      assert.deepEqual(hashes(images), expected.slice(0, count));
    }
    process.stdout.write(JSON.stringify({ screens: count, serial, pairs, medianSerialMs: median(serial),
      medianPairedMs: median(pairs), verifiedImages: 8 * count }) + "\n");
  }
  // A failed screen cannot hide its successful sibling or the last unpaired screenshot.
  paired = true;
  const partial = await run([shots[0], { ...shots[1], screenId: "missing" }, shots[2]]);
  assert.deepEqual([...partial.keys()], [shots[0].screenId, shots[2].screenId]);
  assert.deepEqual(hashes(partial), [expected[0], expected[2]]);
} finally {
  await grants.close();
  await rm(stateRoot, { recursive: true, force: true });
}
