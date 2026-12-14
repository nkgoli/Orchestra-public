/** UI-159/160: the playable snapshot must be the submitted page, isolated from all other project bytes. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_ADJUSTABLE_LIMITS } from "../../../../dist/domain/index.js";
import { DeliveryPreviewSupervisor } from "../../../../dist/infrastructure/runtime/delivery-preview-supervisor.js";
import { hardenedGitArguments, hardenedGitEnvironment } from "../../../../dist/infrastructure/runtime/hardened-git.js";
import { prepareReviewPreview } from "../../../../dist/infrastructure/runtime/review-preview.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Only temporary fixture files are written. Git symlink entries need no Windows symlink permission. */
async function fixture(files, check) {
  const repositoryRoot = await mkdtemp(join(tmpdir(), "orchestra-playtest-fixture-"));
  function git(...args) {
    return execFileSync("git", hardenedGitArguments(["-C", repositoryRoot,
      "-c", "user.name=Preview", "-c", "user.email=preview@example.invalid", "-c", "core.autocrlf=false", ...args]),
    { env: hardenedGitEnvironment(process.env), windowsHide: true, encoding: "utf8" }).trim();
  }
  try {
    git("init", "--quiet");
    for (const [path, body] of Object.entries(files)) {
      const destination = join(repositoryRoot, path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, body);
    }
    git("add", "-f", ".");
    git("update-index", "--add", "--cacheinfo", "120000," + git("rev-parse", ":index.html") + ",link.js");
    git("commit", "--quiet", "-m", "Reviewed snapshot");
    await check({ repositoryRoot, commitSha: git("rev-parse", "HEAD"), entryPoint: "index.html" }, git);
  } finally {
    await rm(repositoryRoot, { recursive: true, force: true });
  }
}

export async function verifyContract() {
  await assertContractCase("UI-159: the submitted page plays through the managed listener, without serving the checkout", async () => {
    await fixture({
      "index.html": '<link href="/styles.css" rel="stylesheet"><link href="/tokens/game.css" rel="stylesheet"><script type="module" src="./src/game.js?v=7"></script>',
      "styles.css": 'body { background:url("images/pond%20day.png") } @font-face { src:url("/node_modules/font.woff2") }',
      "tokens/game.css": '@import "./tokens.css"; @font-face { src:url("/fonts/optional.woff2") }',
      "tokens/tokens.css": ':root { --pond: green }',
      "images/pond day.png": "day",
      "src/game.js": 'import { game } from "./pond.js"; game();',
      "src/pond.js": 'import "./game.js"; export function game() { return import("./audio.mjs"); }',
      "src/audio.mjs": 'export const sound = new URL("../audio/ding.wav", import.meta.url);',
      "audio/ding.wav": "ding",
      "node_modules/font.woff2": "excluded",
      "unused.js": "unrelated",
      "package.json": '{"scripts":{"start":"never"}}',
      ".env": "excluded",
    }, async (input, git) => {
      await writeFile(join(input.repositoryRoot, "index.html"), "later revision");
      git("commit", "--quiet", "-am", "Changed since submission");
      const roots = [];
      const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => undefined });
      try {
        const ready = await supervisor.startReview("project:playtest", async () => {
          const preview = await prepareReviewPreview(input);
          roots.push(preview.root);
          return preview;
        });
        assert.equal(ready.state, "ready");
        assert.deepEqual(ready.files, ["audio/ding.wav", "images/pond day.png", "index.html", "src/audio.mjs", "src/game.js", "src/pond.js", "styles.css", "tokens/game.css", "tokens/tokens.css"]);
        assert.match(await (await fetch(ready.url)).text(), /src\/game\.js/u);
        assert.equal(await (await fetch(ready.url + "src/game.js")).text(), 'import { game } from "./pond.js"; game();');
        for (const path of ["unused.js", "node_modules/font.woff2", "package.json", ".git/config.js", ".env.local"]) {
          assert.equal((await fetch(ready.url + path)).status, 404);
        }
        const reloaded = await supervisor.restart("project:playtest");
        assert.equal(reloaded.state, "ready");
        assert.equal(reloaded.descriptor.outputRevision, ready.descriptor.outputRevision);
        assert.equal(roots.length, 2);
        await assert.rejects(stat(roots[0]), { code: "ENOENT" });
        assert.ok((await stat(roots[1])).isDirectory());
      } finally {
        await supervisor.stop("project:playtest");
      }
      await assert.rejects(stat(roots[1]), { code: "ENOENT" });
      assert.equal((await supervisor.start("project:playtest")).state, "absent");
      assert.equal(await readFile(join(input.repositoryRoot, "index.html"), "utf8"), "later revision");
    });
  });

  await assertContractCase("UI-159: private playtests in different projects keep independent listeners and review bundles", async () => {
    await fixture({ "index.html": "First game", "second/index.html": "Second game" }, async input => {
      const supervisor = new DeliveryPreviewSupervisor({ rootFor: () => undefined });
      const roots = [];
      const prepare = entryPoint => async () => {
        const bundle = await prepareReviewPreview({ ...input, entryPoint });
        roots.push(bundle.root);
        return bundle;
      };
      try {
        const first = await supervisor.startReview("project:first", prepare("index.html"));
        const second = await supervisor.startReview("project:second", prepare("second/index.html"));
        assert.equal(first?.state, "ready");
        assert.equal(second?.state, "ready");
        assert.equal(supervisor.observe("project:first").state, "ready");
        assert.equal(await (await fetch(first.url)).text(), "First game");
        assert.equal(await (await fetch(second.url)).text(), "Second game");
        const wrongProject = new URL(new URL(first.url).pathname, second.url);
        assert.equal((await fetch(wrongProject)).status, 404);

        const restarted = await supervisor.restart("project:second");
        assert.equal(restarted.state, "ready");
        await assert.rejects(stat(roots[1]), { code: "ENOENT" });
        assert.equal(await (await fetch(restarted.url)).text(), "Second game");
        await supervisor.stop("project:second");
        await assert.rejects(stat(roots[2]), { code: "ENOENT" });
        assert.deepEqual(supervisor.observe("project:first"), first);
        assert.equal(await (await fetch(first.url)).text(), "First game");

        const reopened = await supervisor.startReview("project:second", prepare("second/index.html"));
        assert.equal(reopened?.state, "ready");
        assert.ok((await stat(roots[0])).isDirectory());
      } finally {
        await supervisor.close();
      }
      await assert.rejects(stat(roots[0]), { code: "ENOENT" });
      await assert.rejects(stat(roots[3]), { code: "ENOENT" });
    });
  });

  await assertContractCase("FR-GIT-002: isolate the entry folder, refuse links, credentials, missing code, unsafe paths and oversized files", async () => {
    await fixture({
      "index.html": '<script src="link.js"></script>',
      "game/start.html": '<script type="module">import "./game.mjs";</script><img src="/tokens/hidden.png"><img src="../outside.png"><img src="/.cache/pic.png"><img src="secret.png">',
      "game/game.mjs": "export default 1;",
      "game/.cache/pic.png": "excluded",
      "game/tokens/hidden.png": "excluded",
      "game/secret.png": "excluded",
      "outside.png": "excluded",
      "broken.html": '<script src="absent.js"></script>',
      "leak.html": '<script src="private-data.js"></script><script src="app.js"></script>',
      "private-data.js": "excluded",
      "app.js": 'const access_token = "placeholder_for_the_test";',
      "large.html": '<script src="huge.js"></script>',
      "huge.js": "a".repeat(1_048_577),
    }, async input => {
      const preview = await prepareReviewPreview({ ...input, entryPoint: "game/start.html" });
      try {
        assert.deepEqual((await readdir(preview.root)).sort(), ["game.mjs", "start.html"]);
      } finally { await preview.dispose(); }
      await assert.rejects(prepareReviewPreview(input), /REVIEW_ASSET_INVALID/u);
      await assert.rejects(prepareReviewPreview({ ...input, entryPoint: "leak.html" }), /REVIEW_PRIVATE_CONTENT/u);
      await assert.rejects(prepareReviewPreview({ ...input, entryPoint: "broken.html" }), /REVIEW_ASSET_MISSING/u);
      await assert.rejects(prepareReviewPreview({ ...input, entryPoint: "large.html",
        limits: { value: key => key === "previewAssetMegabytes" ? 1 : DEFAULT_ADJUSTABLE_LIMITS.value(key) } }), /REVIEW_LIMIT/u);
      await assert.rejects(prepareReviewPreview({ ...input, commitSha: "HEAD" }), /REVIEW_INPUT_INVALID/u);
      for (const entryPoint of ["../index.html", "C:/index.html", ".git/index.html", "hidden/.env.html",
        "game%2f..%2findex.html", "app.js", "file://index.html", "index.html?file", "con.html", "secrets.html", "static\\index.html"]) {
        await assert.rejects(prepareReviewPreview({ ...input, entryPoint }), /REVIEW_INPUT_INVALID/u);
      }
    });
  });
}
