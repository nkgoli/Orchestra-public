/** Exercise the same worker resolution and Windows staging used by build:sidecar. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sea from "node:sea";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { sidecarBundleOptions, stageSidecarNode } from "../../app/src-tauri/scripts/sidecar-packaging.mjs";

const root = resolve(import.meta.dirname, "../..");

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "orchestra sidecar #"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("the CommonJS service resolves a sibling worker URL or loads the embedded checkout worker", async t => {
  const dir = await fixture(t);
  const outfile = join(dir, "service.cjs");
  const result = await build({
    ...sidecarBundleOptions,
    entryPoints: [join(root, "service/src/infrastructure/runtime/background-task-checkout-archive.ts")],
    outfile,
  });
  assert.deepEqual(result.warnings, []);
  const { BackgroundTaskCheckoutArchive } = createRequire(import.meta.url)(outfile);
  const embedded = "embedded checkout worker";
  t.mock.method(sea, "getAsset", (key, encoding) => {
    assert.equal(key, "orchestra.checkout-archive-worker.cjs");
    assert.equal(encoding, "utf8");
    return embedded;
  });
  const stop = new Error("worker entry captured");
  const archive = new BackgroundTaskCheckoutArchive({
    now: () => new Date().toISOString(),
    launch(source, options) {
      if (sea.isSea()) {
        assert.equal(source, embedded);
        assert.equal(options.eval, true);
      } else {
        assert.equal(source.href, pathToFileURL(join(dir, "task-checkout-archive-worker.js")).href);
        assert.equal(options.eval, undefined);
      }
      throw stop;
    },
  });
  for (const packed of [false, true]) {
    const mode = t.mock.method(sea, "isSea", () => packed);
    await assert.rejects(archive.assertNoIncomingLinks({}, dir, new AbortController().signal), error => error === stop);
    mode.mock.restore();
  }
});

test("Windows stages only a fresh service copy and accepts an already unsigned Node", {
  skip: process.platform !== "win32",
}, async t => {
  const dir = await fixture(t);
  const digest = async file => createHash("sha256").update(await readFile(file)).digest("hex");
  const before = await digest(process.execPath);
  const staged = stageSidecarNode(dir);
  assert.equal(await digest(process.execPath), before);
  assert.equal(execFileSync(staged, ["--version"], { encoding: "utf8" }).trim(), process.version);
  assert.throws(() => stageSidecarNode(dir, process.execPath, { stdio: "pipe" }), { status: 1 });

  const second = join(dir, "second");
  await mkdir(second);
  // An unsigned copy must not attempt to call SignTool again.
  const copy = stageSidecarNode(second, staged, {
    env: { ...process.env, ORCHESTRA_SIGNTOOL_PATH: join(dir, "missing", "signtool.exe") },
  });
  assert.equal(await digest(copy), await digest(staged));
});
