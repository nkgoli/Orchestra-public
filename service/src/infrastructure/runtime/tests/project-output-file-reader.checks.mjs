/** Checks project-relative text and media reads, attempt selection, and traversal/format limits. */

import assert from "node:assert/strict";
import { STUDIO_RECIPE_BYTES } from "@orchestra/schemas/wire/artifact-review";
import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProjectOutputFileError,
  ProjectOutputFileReader,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Studio CAD can be retrieved as a sealed attachment only. A file extension alone is insufficient. */
async function checkStudioStl(reader, root) {
  const output = { workItemId: "task:cad", submissionId: "submission:cad", outputRevision: "a".repeat(64) };
  const path = "src/model.stl";
  const file = join(root, path);
  const stl = Buffer.alloc(84 + 2 * 50);
  stl.write("Orchestra Studio | dimensions in mm");
  stl.writeUInt32LE(2, 80);
  for (const face of [84, 134]) {
    stl.writeFloatLE(1, face + 8);
    stl.writeFloatLE(500, face + 24);
    stl.writeFloatLE(12, face + 40);
  }
  await writeFile(file, stl);
  const read = () => reader.readMedia("project:one", path, undefined, output);
  const unsupported = { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" };
  assert.deepEqual(await read(), { content: stl, mediaType: "model/stl" });
  await assert.rejects(reader.readMedia("project:one", path), unsupported);
  await assert.rejects(reader.readMedia("project:one", path, "attempt:current"), unsupported);
  await assert.rejects(reader.readMedia("project:one", path, "attempt:current", output), { code: "OUTPUT_FILE_PATH_REFUSED" });
  await assert.rejects(reader.read("project:one", path, undefined, output), unsupported);
  await assert.rejects(reader.readReviewFile("project:one", path, output), unsupported);
  const change = edit => { const bytes = Buffer.from(stl); edit(bytes); return bytes; };
  for (const malformed of [Buffer.from("solid ascii"), stl.subarray(0, 83), stl.subarray(0, -1),
    Buffer.concat([stl, Buffer.alloc(1)]), change(b => b.write("foreign")), change(b => b.writeUInt8(1, 79)),
    change(b => b.writeUInt32LE(3, 80)), change(b => b.writeFloatLE(NaN, 134)),
    change(b => b.writeFloatLE(Infinity, 134 + 44)), change(b => b.writeFloatLE(501, 134 + 40)),
    change(b => b.writeUInt16LE(1, 134 + 48))]) {
    await writeFile(file, malformed);
    await assert.rejects(read(), unsupported);
  }
  await writeFile(file, Buffer.alloc(84 + 56_833 * 50));
  await assert.rejects(read(), { code: "OUTPUT_FILE_TOO_LARGE" });
}

/** Exercises temporary output files and a junction escape without opening an installed project workspace. */
export async function verifyContract() {
  await assertContractCase("ADR-075: project output file reads are bounded and project-relative", async () => {
    const parent = await mkdtemp(join(tmpdir(), "orchestra-output-reader-"));
    const root = join(parent, "output");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "index.html"), "<h1>SprintFlow</h1>");
    await writeFile(join(root, "payload.bin"), Buffer.from([0, 1, 2]));
    const reader = new ProjectOutputFileReader((projectId, attemptId) =>
      projectId === "project:one" && (attemptId === undefined || attemptId === "attempt:current") ? root : undefined,
    );
    try {
      const file = await reader.read("project:one", "src/index.html");
      assert.deepEqual(file, {
        relativePath: "src/index.html",
        content: "<h1>SprintFlow</h1>",
        mediaType: "text/html",
        language: "html",
        byteLength: 19,
        truncated: false,
      });
      await assert.rejects(
        reader.read("project:one", "../outside.txt"),
        (error) =>
          error instanceof ProjectOutputFileError &&
          error.code === "OUTPUT_FILE_PATH_REFUSED",
      );
      await assert.rejects(
        reader.read("project:one", "payload.bin"),
        (error) =>
          error instanceof ProjectOutputFileError &&
          error.code === "OUTPUT_FILE_FORMAT_UNSUPPORTED",
      );
      await assert.rejects(
        reader.read("project:other", "src/index.html"),
        (error) =>
          error instanceof ProjectOutputFileError &&
          error.code === "OUTPUT_FILE_ROOT_UNAVAILABLE",
      );
      // UI-160/166: binary previews are separate from the frozen text response.
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
      const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
      const jpeg = Buffer.from([255, 216, 255, 192, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0, 255, 217]);
      // ADR-488: WebP in each of its three forms: lossless (VP8L), lossy (VP8) and extended (VP8X), each one pixel.
      const webp = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
      const riff = (chunk, body) => Buffer.concat([Buffer.from("RIFF"), Buffer.from([body.length + 12, 0, 0, 0]), Buffer.from("WEBP"), Buffer.from(chunk),
        Buffer.from([body.length, 0, 0, 0]), body]);
      const lossy = riff("VP8 ", Buffer.from([0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0, 0]));
      const extended = (width, height) => riff("VP8X", Buffer.from([0x10, 0, 0, 0, (width - 1) & 0xff, ((width - 1) >> 8) & 0xff, ((width - 1) >> 16) & 0xff,
        (height - 1) & 0xff, ((height - 1) >> 8) & 0xff, ((height - 1) >> 16) & 0xff]));
      for (const [name, bytes, mediaType] of [["plot.PNG", png, "image/png"], ["plot.jpg", jpeg, "image/jpeg"], ["plot.jpeg", jpeg, "image/jpeg"], ["plot.gif", gif, "image/gif"],
        ["photo.webp", webp, "image/webp"], ["lossy.WEBP", lossy, "image/webp"], ["extended.webp", extended(1, 1), "image/webp"],
        ["report.pdf", Buffer.from("%PDF-1.7\nfixture\n%%EOF"), "application/pdf"]]) {
        await writeFile(join(root, name), bytes);
        const file = await reader.readMedia("project:one", name, "attempt:current");
        assert.equal(file.mediaType, mediaType);
        assert.deepEqual(file.content, bytes);
        await assert.rejects(reader.read("project:one", name), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      }
      await checkStudioStl(reader, root);
      const output = { workItemId: "task:one", submissionId: "submission:one", outputRevision: "a".repeat(64) };
      // The review reader checks the exact Studio source name and file size before reading any JSON.
      const recipeDir = "studio/aca0664e-7d1c-47d7-9ea2-54e43340be78";
      const recipePath = recipeDir + "/recipe.json";
      await mkdir(join(root, recipeDir), { recursive: true });
      await writeFile(join(root, recipePath), Buffer.alloc(STUDIO_RECIPE_BYTES + 1));
      await assert.rejects(reader.readReviewFile("project:one", recipePath, output), { code: "OUTPUT_FILE_TOO_LARGE" });
      await assert.rejects(reader.readReviewFile("project:one", recipePath), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      await assert.rejects(reader.readMedia("project:one", recipePath, undefined, output), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      await assert.rejects(reader.readReviewFile("project:one", "recipe.json", output), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      // MP4 preview admits only submitted video. The synthetic headers exercise the boundary, not a decoder.
      const box = (type, ...parts) => {
        const value = Buffer.concat([Buffer.alloc(4), Buffer.from(type), ...parts]);
        value.writeUInt32BE(value.length);
        return value;
      };
      const clip = (width, handler = "vide", brand = "isom") => {
        const header = Buffer.alloc(84);
        header.writeUInt16BE(width, 76);
        header.writeUInt16BE(1080, 80);
        const track = box("trak", box("tkhd", header), box("mdia", box("hdlr", Buffer.alloc(8), Buffer.from(handler))));
        return Buffer.concat([box("ftyp", Buffer.from(brand), Buffer.alloc(4)), box("moov", track), box("mdat", Buffer.from([1]))]);
      };
      const mp4 = clip(1920), name = "src/video.MP4";
      await writeFile(join(root, name), mp4);
      assert.deepEqual(await reader.readMedia("project:one", name, undefined, output), { content: mp4, mediaType: "video/mp4" });
      await assert.rejects(reader.readMedia("project:one", name), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      await assert.rejects(reader.readMedia("project:one", name, "attempt:current"), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      await assert.rejects(reader.readMedia("project:one", name, "attempt:current", output), { code: "OUTPUT_FILE_PATH_REFUSED" });
      await assert.rejects(reader.read("project:one", name, undefined, output), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      for (const invalid of [png, clip(0), clip(20_000), clip(1920, "soun"), clip(1920, "vide", "avif"),
        mp4.subarray(0, -1), mp4.subarray(0, -9), Buffer.concat([mp4, Buffer.alloc(8)])]) {
        await writeFile(join(root, name), invalid);
        await assert.rejects(reader.readMedia("project:one", name, undefined, output), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      }
      const captions = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nFirst frame\n";
      await writeFile(join(root, "captions.vtt"), captions);
      await assert.rejects(reader.read("project:one", "captions.vtt"), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" });
      const text = await reader.read("project:one", "captions.vtt", undefined, output);
      assert.deepEqual([text.mediaType, text.language, text.content], ["text/vtt", "text", captions]);
      await writeFile(join(root, "large.pdf"), Buffer.alloc(30 * 1_048_576 + 1));
      await writeFile(join(root, "spoof.png"), "<svg onload='fail()'></svg>");
      const huge = Buffer.from(png);
      huge.writeUInt32BE(100_000, 16);
      await writeFile(join(root, "huge.png"), huge);
      await writeFile(join(root, "empty.gif"), "");
      // A WebP is read only when its header says WebP and its canvas is within bounds.
      await writeFile(join(root, "spoof.webp"), png);
      await writeFile(join(root, "giant.webp"), extended(20_000, 20_000));
      await writeFile(join(root, "unknown.webp"), riff("ALPH", Buffer.alloc(14)));
      for (const name of ["spoof.webp", "giant.webp", "unknown.webp"]) {
        await assert.rejects(reader.readMedia("project:one", name), { code: "OUTPUT_FILE_FORMAT_UNSUPPORTED" }, name);
      }
      for (const [path, code] of [["../outside.png", "OUTPUT_FILE_PATH_REFUSED"], ["/absolute.png", "OUTPUT_FILE_PATH_REFUSED"], ["C:/absolute.png", "OUTPUT_FILE_PATH_REFUSED"], ["src", "OUTPUT_FILE_PATH_REFUSED"], ["src/index.html", "OUTPUT_FILE_FORMAT_UNSUPPORTED"], ["spoof.png", "OUTPUT_FILE_FORMAT_UNSUPPORTED"], ["huge.png", "OUTPUT_FILE_FORMAT_UNSUPPORTED"], ["empty.gif", "OUTPUT_FILE_FORMAT_UNSUPPORTED"], ["large.pdf", "OUTPUT_FILE_TOO_LARGE"], ["missing.png", "OUTPUT_FILE_NOT_FOUND"]]) {
        await assert.rejects(reader.readMedia("project:one", path), { code });
      }
      await assert.rejects(reader.readMedia("project:one", "plot.PNG", "attempt:stale"), { code: "OUTPUT_FILE_ROOT_UNAVAILABLE" });
      await assert.rejects(reader.readMedia("project:hidden", "plot.PNG"), { code: "OUTPUT_FILE_ROOT_UNAVAILABLE" });
      await mkdir(join(parent, "outside"));
      await writeFile(join(parent, "outside", "plot.png"), png);
      await symlink(join(parent, "outside"), join(root, "escape"), "junction");
      await assert.rejects(reader.readMedia("project:one", "escape/plot.png"), { code: "OUTPUT_FILE_PATH_REFUSED" });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
}
