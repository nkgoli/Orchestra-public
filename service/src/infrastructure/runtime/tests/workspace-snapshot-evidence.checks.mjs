/** Checks explicit workspace evidence capture excludes dependencies and follows only the bound managed output link. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureWorkspaceSnapshotEvidence,
  captureSelectedWorkspaceEvidence,
} from "../../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { WorkspaceSnapshotEvidenceBoundError } from "../../../../dist/infrastructure/runtime/workspace-snapshot-evidence.js";

/** Verifies bounded file revisions, output-link rebinding refusal, and unchanged snapshots after dependency growth. */
export async function verifyContract() {
  await assertContractCase("PM-125/FR-RUNTIME-004: Task reports hash only explicitly cited files", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-selected-evidence-"));
    try {
      await mkdir(join(root, "target"));
      await mkdir(join(root, "src"));
      const build = await open(join(root, "target", "large.bin"), "wx");
      try { await build.truncate(64 * 1024 * 1024 + 1); } finally { await build.close(); }
      await writeFile(join(root, "src", "result.txt"), "checked result");
      const reportOnly = await captureSelectedWorkspaceEvidence(root, []);
      assert.equal(reportOnly.fileCount, 0);
      const cited = await captureSelectedWorkspaceEvidence(root, ["src/result.txt"]);
      assert.deepEqual(cited.files.map(file => file.relativePath), ["src/result.txt"]);
      assert.equal((await captureSelectedWorkspaceEvidence(root, ["missing.txt"])).fileCount, 0);
      await assert.rejects(captureSelectedWorkspaceEvidence(root, ["../target/large.bin"]), /TASK_REPORT_PATH_OUTSIDE_WORKSPACE/u);
      await symlink(join(root, "target"), join(root, "build"), "junction");
      await assert.rejects(captureSelectedWorkspaceEvidence(root, ["build/large.bin"]), /TASK_REPORT_PATH_OUTSIDE_WORKSPACE/u);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("FR-TOOL-004/PM-125: selected evidence flags mislabeled media without changing hashes or disclosing samples", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-media-evidence-"));
    try {
      const glb = Buffer.alloc(40);
      glb.write("glTF");
      glb.writeUInt32LE(2, 4);
      glb.writeUInt32LE(glb.length, 8);
      const binaryStl = Buffer.alloc(134);
      binaryStl.writeUInt32LE(1, 80);
      // Synthetic headers test only format recognition. Full decoding remains a separate owner check.
      const headers = {
        "icon.PNG": "\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01",
        "image.jpeg": "\xff\xd8\xff\xe1",
        "art.gif": "GIF89a\x01\0\x01\0",
        "image.webp": "RIFF\0\0\0\0WEBP",
        "asset.glb": glb,
        "v4.blend": "BLENDER-v405",
        "v5.blend": "BLENDER17-01v0500",
        "compressed.blend": "\x28\xb5\x2f\xfd" + "\0".repeat(12),
        "legacy.blend": "\x1f\x8b\x08" + "\0".repeat(12),
        "effect.wav": "RIFF\0\0\0\0WAVE",
        "music.ogg": "OggS",
        "track.mp3": "ID3\x04",
        "voice.mp3": "\xff\xfb\x90",
        "clip.mp4": "\0\0\0\x18ftypisom",
        "motion.webm": "\x1a\x45\xdf\xa3",
        "notes.pdf": "%PDF-1.7",
        "print.stl": binaryStl,
        "ascii.stl": "solid toy\nendsolid toy",
      };
      const files = [];
      for (const [name, bytes] of Object.entries(headers)) {
        await writeFile(join(root, name), bytes, "latin1");
        await writeFile(join(root, "fake-" + name), "this is not media");
        files.push(name, "fake-" + name);
      }
      await writeFile(join(root, "empty.blend"), "");
      await writeFile(join(root, "unknown.txt"), "");
      await writeFile(join(root, "cut.glb"), glb.subarray(0, 22));
      await writeFile(join(root, "late.pdf"), " ".repeat(128 * 1024) + "%PDF-1.7");
      files.push("empty.blend", "unknown.txt", "cut.glb", "late.pdf");
      const selected = await captureSelectedWorkspaceEvidence(root, files);
      const originalManifest = createHash("sha256");
      assert.equal(selected.files.length, files.length);
      for (const file of selected.files) {
        const bytes = await readFile(join(root, file.relativePath));
        const invalid = /^(fake-|empty\.|cut\.|late\.)/u.test(file.relativePath);
        const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
        assert.deepEqual(file, { relativePath: file.relativePath, digest, sizeBytes: bytes.length,
          ...(invalid ? { invalidMedia: true } : {}),
          ...(file.relativePath === "icon.PNG" ? { pngSize: { width: 1, height: 1 } } : {}) });
        originalManifest.update([file.relativePath, bytes.length, digest].join("\0") + "\n");
      }
      assert.equal(selected.digest, "sha256:" + originalManifest.digest("hex"));
      const whole = await captureWorkspaceSnapshotEvidence(root);
      assert.ok(whole.files.every(file => !("invalidMedia" in file)), "whole-workspace evidence is unchanged");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("P10LOCALGITSIZE-01/PM-125: a compact local report references 146 screenshots without exporting their bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-local-screenshot-evidence-"));
    try {
      const paths = Array.from({ length: 146 }, (_, index) => `review/capture-${index}.png`);
      await mkdir(join(root, "review"));
      const report = `Local screenshots in this retained checkout; not copied artifacts.\n${paths.join("\n")}\n`;
      await writeFile(join(root, "review.md"), report);
      await Promise.all(paths.map(async path => {
        const file = await open(join(root, ...path.split("/")), "wx");
        try { await file.truncate(512 * 1024); } finally { await file.close(); }
      }));
      const selected = await captureSelectedWorkspaceEvidence(root, ["review.md"]);
      assert.deepEqual(selected.files.map(file => file.relativePath), ["review.md"]);
      assert.equal(selected.files[0].sizeBytes, Buffer.byteLength(report));
      assert.equal(await readFile(join(root, "review.md"), "utf8"), report);
      await assert.rejects(captureWorkspaceSnapshotEvidence(root), WorkspaceSnapshotEvidenceBoundError,
        "explicit full snapshots still enforce their actual export allowance");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("ADR-208/PM-125: evidence includes only the attempt-bound managed Output link", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-output-evidence-"));
    const workspace = join(root, "workspace"), output = join(root, "saved-output"), foreign = join(root, "foreign");
    try {
      await Promise.all([workspace, output, foreign].map(path => mkdir(path)));
      await writeFile(join(output, "index.html"), "saved output");
      await writeFile(join(foreign, "private.txt"), "not authorized");
      await symlink(output, join(workspace, "output"), "junction");
      await symlink(foreign, join(workspace, "other"), "junction");
      await symlink(foreign, join(output, "other"), "junction");
      assert.equal((await captureWorkspaceSnapshotEvidence(workspace)).fileCount, 0);
      const snapshot = await captureWorkspaceSnapshotEvidence(workspace, output);
      assert.deepEqual(snapshot.files.map(file => file.relativePath), ["output/index.html"]);
      const selected = await captureSelectedWorkspaceEvidence(workspace, ["output/index.html"], output);
      assert.deepEqual(selected.files.map(file => file.relativePath), ["output/index.html"]);
      await assert.rejects(captureSelectedWorkspaceEvidence(workspace, ["output/index.html"]), /PROJECT_OUTPUT_BINDING_CHANGED/u);
      await assert.rejects(captureSelectedWorkspaceEvidence(workspace, ["output/other/private.txt"], output), /TASK_REPORT_PATH_OUTSIDE_WORKSPACE/u);
      await assert.rejects(captureWorkspaceSnapshotEvidence(workspace, foreign), /PROJECT_OUTPUT_BINDING_CHANGED/u);
      await rm(join(workspace, "output"));
      await symlink(foreign, join(workspace, "output"), "junction");
      await assert.rejects(captureWorkspaceSnapshotEvidence(workspace, output), /PROJECT_OUTPUT_BINDING_CHANGED/u);
      await assert.rejects(captureSelectedWorkspaceEvidence(workspace, ["output/private.txt"], output), /PROJECT_OUTPUT_BINDING_CHANGED/u);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("P10TASKBLOCK-01/FR-RUNTIME-004: dependency growth cannot exhaust source evidence, while real source remains bounded", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-source-evidence-"));
    try {
      await mkdir(join(root, "src"));
      await mkdir(join(root, "inputs"));
      await writeFile(join(root, "src", "main.ts"), "export const value = 1;\n");
      await writeFile(join(root, "inputs", "brief.txt"), "Keep input revisions observable.");
      await writeFile(join(root, ".gitignore"), "src/\ninputs/\n");
      const before = await captureWorkspaceSnapshotEvidence(root);
      for (const folder of [".git", ".orchestra", "node_modules", ".npm-cache", ".venv", "venv", "__pycache__", "app/node_modules"]) {
        await mkdir(join(root, folder), { recursive: true });
        await writeFile(join(root, folder, "generated.txt"), "Private runtime or reinstallable dependency.");
      }
      const dependency = await open(join(root, "node_modules", "large.bin"), "wx");
      try { await dependency.truncate(64 * 1024 * 1024 + 1); } finally { await dependency.close(); }
      const after = await captureWorkspaceSnapshotEvidence(root);
      assert.deepEqual(after, before, "generated dependencies and private runtime state do not change source revisions");
      assert.deepEqual(after.files.map(file => file.relativePath), [".gitignore", "inputs/brief.txt", "src/main.ts"]);
      await writeFile(join(root, "src", "node_modules"), "A regular source file retains its revision.");
      assert.equal((await captureWorkspaceSnapshotEvidence(root)).fileCount, 4);
      const source = await open(join(root, "large-source.bin"), "wx");
      try { await source.truncate(64 * 1024 * 1024 + 1); } finally { await source.close(); }
      await assert.rejects(captureWorkspaceSnapshotEvidence(root), WorkspaceSnapshotEvidenceBoundError);
      await rm(join(root, "large-source.bin"));
      assert.equal((await captureWorkspaceSnapshotEvidence(root)).fileCount, 4, "a refused observation changes no workspace files");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("ADR-115: workspace evidence exposes bounded file revisions without bodies", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-working-set-files-"));
    try {
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(join(root, "src", "b.ts"), "export const b = 2;\n", "utf8");
      await writeFile(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
      const first = await captureWorkspaceSnapshotEvidence(root);
      assert.deepEqual(
        first.files.map(({ relativePath }) => relativePath),
        ["src/a.ts", "src/b.ts"],
      );
      assert.equal(first.fileCount, 2);
      assert.equal(
        first.files.every(({ digest }) => /^sha256:[a-f0-9]{64}$/u.test(digest)),
        true,
      );
      assert.equal(JSON.stringify(first).includes("export const"), false);

      await writeFile(join(root, "src", "a.ts"), "export const a = 3;\n", "utf8");
      const second = await captureWorkspaceSnapshotEvidence(root);
      assert.notEqual(second.digest, first.digest);
      assert.notEqual(second.files[0].digest, first.files[0].digest);
      assert.equal(second.files[1].digest, first.files[1].digest);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
