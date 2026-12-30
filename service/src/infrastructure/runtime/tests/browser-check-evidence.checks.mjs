/** ADR-350: screenshots cited by browser checks are copied from the Task workspace only when they still match their digest. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserCheckEvidenceKeeper, readSelectedWorkspaceFile } from "../../../../dist/infrastructure/runtime/index.js";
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
