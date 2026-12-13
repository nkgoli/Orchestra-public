/** FR-TOOL-001/004. Prove asset authority, timeline validation and digest checks without launching a renderer. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createVideoTools } from "../../integrations/acp/browser-runtime/launchers/video/tools.mjs";
import { checkSceneBudget, readTrack } from "../../integrations/acp/browser-runtime/launchers/video/tracks.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const pin = () => ({ assetId: randomUUID(), revision: 2 });
const sprite = pin(), model = pin(), bell = pin();
const grant = (asset, format) => ({ ...asset, format, path: join(tmpdir(), "private"), sha256: "a".repeat(64) });
const reviewedAssets = [grant(sprite, "png"), grant(model, "glb"), grant(bell, "ogg")];
const scene = { kind: "title", title: "Harbor", duration: 5 };
const make = (call, props) => call("video_create", { title: "Motion", scenes: [{ ...scene, ...props }] });

test("drafts accept approved sprites, a model and timed music and effects without disclosing private paths", async () => {
  const call = createVideoTools({ reviewedAssets });
  const layer = { ...sprite, animation: "walk", x: 5, endX: 95, columns: 4, rows: 2, frames: 7, fps: 14 };
  const audio = [{ ...bell, role: "effect", start: 3, duration: 2 }, { ...bell, role: "music", offset: 0.1, gain: 0.25 }];
  const { videoId, revision } = await make(call, { backdrop: true, layers: [layer, { ...model, animation: "spin" }], audio });
  assert.equal(revision, 1);
  layer.x = 50;
  const board = await call("video_storyboard", { videoId });
  assert.equal(board.scenes[0].layers[0].x, 5);
  assert.deepEqual(board.scenes[0].audio, audio);
  assert.doesNotMatch(JSON.stringify(board), /private|sha256/);
  const edit = replacement => call("video_edit_scene", { videoId, revision, number: 1, scene: replacement });
  assert.equal((await edit({ ...scene, layers: [{ ...model, revision: 1 }] })).code, "VIDEO_ASSET_UNAVAILABLE");
  assert.deepEqual(await call("video_storyboard", { videoId }), board);
  assert.equal((await edit({ ...scene, layers: [sprite] })).revision, 2);
});

test("missing, wrong-purpose, wrong-kind and stale grants never authorize an asset", async () => {
  const call = createVideoTools({ reviewedAssets });
  for (const props of [{ layers: [pin()] }, { layers: [{ ...sprite, revision: 1 }] }, { layers: [bell] },
    { audio: [{ ...model, role: "effect" }] }]) {
    assert.equal((await make(call, props)).code, "VIDEO_ASSET_UNAVAILABLE");
  }
  for (const grants of [undefined, [{ ...grant(sprite, "png"), purpose: "revision" }]]) {
    assert.equal((await make(createVideoTools({ reviewedAssets: grants }), { layers: [sprite] })).code, "VIDEO_ASSET_UNAVAILABLE");
  }
});

test("reject invalid timing, sprites, excess layers, paths, URLs and executable fields before rendering", async () => {
  const call = createVideoTools({ reviewedAssets });
  for (const props of [{ backdrop: true }, { backdrop: "true", layers: [sprite] }, { layers: Array(5).fill(sprite) },
    { layers: [{ ...model, columns: 1 }] }, { layers: [{ ...sprite, columns: 2, frames: 3 }] },
    { layers: [{ ...sprite, start: 4.2, duration: 1 }] }, { layers: [{ ...sprite, start: 5 }] },
    { layers: [{ ...sprite, path: "other.png" }] }, { layers: [{ ...model, url: "file:///no" }] },
    { layers: [{ ...sprite, animation: "eval" }] }, { audio: [{ ...bell, role: "effect", gain: 3 }] },
    { audio: [{ ...bell, role: "music", offset: -1 }] }, { audio: [{ ...bell, role: "music", filter: "invalid" }] }]) {
    assert.equal((await make(call, props)).code, "VIDEO_INPUT_INVALID");
  }
});

test("render inputs are regular, digest-pinned files and cannot reference external resources", async t => {
  const folder = await mkdtemp(join(tmpdir(), "orchestra-tracks-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "asset");
  const signal = new AbortController().signal;
  const wav = Buffer.from("RIFF0000WAVE");
  const file = { path, format: "wav", sha256: hash(wav) };
  await writeFile(path, wav);
  await checkSceneBudget([file]);
  assert.deepEqual(await readTrack(file, signal), wav);
  await writeFile(path, Buffer.from("RIFF1111WAVE"));
  await assert.rejects(readTrack(file, signal), /VIDEO_ASSET_UNAVAILABLE/);
  await assert.rejects(checkSceneBudget([{ ...file, path: folder }]), /VIDEO_ASSET_UNAVAILABLE/);

  const gltf = JSON.stringify({ asset: { version: "2.0" }, meshes: [{}], nodes: [{}], buffers: [{ uri: "file:///no" }] });
  const jsonSize = Math.ceil(gltf.length / 4) * 4;
  const glb = Buffer.alloc(28 + jsonSize);
  glb.write("glTF");
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(jsonSize, 12);
  glb.write("JSON" + gltf.padEnd(jsonSize), 16);
  glb.write("BIN\0", 24 + jsonSize);
  await writeFile(path, glb);
  await assert.rejects(readTrack({ path, format: "glb", sha256: hash(glb) }, signal), /VIDEO_ASSET_UNAVAILABLE/);

  const png = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(png);
  png.writeUInt32BE(65535, 16);
  png.writeUInt32BE(65535, 20);
  await writeFile(path, png);
  await assert.rejects(readTrack({ path, format: "png", sha256: hash(png) }, signal), /VIDEO_ASSET_UNAVAILABLE/);
  assert.deepEqual(await readFile(path), png);
});
