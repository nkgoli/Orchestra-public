/** Offline smoke with the managed Windows media tools. Pass --prepared to exercise only the packaged launchers. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "../..");
const runtime = join(root, "integrations/acp/browser-runtime");
const cache = join(process.env.ORCHESTRA_DATA_ROOT ?? join(homedir(), ".orchestra"), "managed-mcp/video-tools");
const scratch = await mkdtemp(join(tmpdir(), "orchestra-motion-"));
const outputRoot = join(scratch, "output");
const prepared = process.argv.includes("--prepared");
const launchers = prepared ? join(runtime, ".prepared/launchers") : join(scratch, "launchers");
const signal = AbortSignal.timeout(300000);
globalThis.fetch = () => { throw new Error("Network disabled in video smoke"); };

// A closed, asymmetric wedge that changes silhouette when turned about Y.
function wedge() {
  const points = new Float32Array([-1,-1,0, 1,-1,0, 0,1,0, 0,-1,0.5]);
  const indices = new Uint16Array([0,1,2, 0,3,1, 0,2,3, 1,3,2]);
  const bin = Buffer.concat([Buffer.from(points.buffer), Buffer.from(indices.buffer)]);
  const json = JSON.stringify({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    materials: [{ doubleSided: true, pbrMetallicRoughness: { metallicFactor: 0, baseColorFactor: [1,0.8,0.1,1] } }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: "VEC3", min: [-1,-1,0], max: [1,1,0.5] },
      { bufferView: 1, componentType: 5123, count: 12, type: "SCALAR" }],
    bufferViews: [{ buffer: 0, byteLength: points.byteLength }, { buffer: 0, byteOffset: points.byteLength, byteLength: indices.byteLength }],
    buffers: [{ byteLength: bin.length }] });
  const chunk = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const word = n => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(n); return bytes; };
  return Buffer.concat([Buffer.from("glTF"), word(2), word(28 + bin.length + chunk.length), word(chunk.length), Buffer.from("JSON"),
    chunk, word(bin.length), Buffer.from("BIN\0"), bin]);
}

try {
  if (!prepared) {
    await cp(join(runtime, "launchers/video"), join(launchers, "video"), { recursive: true });
    const { build } = await import("esbuild");
    await build({ stdin: { contents: 'export * as THREE from "three"; export { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";',
      resolveDir: root }, bundle: true, format: "iife", globalName: "OrchestraVideo", outfile: join(launchers, "video-three.js") });
  }
  const load = name => import(pathToFileURL(join(launchers, "video", name + ".mjs")));
  const { createVideoTools } = await load("tools");
  const { preparePython } = await load("python");
  const { ffmpeg } = await preparePython({ cache, scratch, signal });
  const run = (...args) => execFileSync(ffmpeg, ["-nostdin", "-v", "error", ...args], {
    cwd: scratch, windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
  });
  await mkdir(outputRoot);
  run("-f", "lavfi", "-i", "color=red:s=64x32,drawbox=x=32:w=32:h=32:color=lime:t=fill", "-frames:v", "1", "sheet.png");
  run("-f", "lavfi", "-i", "color=navy:s=160x90", "-frames:v", "1", "sea.jpg");
  run("-f", "lavfi", "-i", "sine=frequency=440:duration=0.25", "music.wav");
  run("-f", "lavfi", "-i", "sine=frequency=1200:duration=0.6", "-c:a", "libvorbis", "bell.ogg");
  await writeFile(join(scratch, "wedge.glb"), wedge());
  const reviewedAssets = [], refs = [];
  for (const name of ["sheet.png", "wedge.glb", "sea.jpg", "music.wav", "bell.ogg"]) {
    const path = join(scratch, name), pin = { assetId: randomUUID(), revision: 1 };
    refs.push(pin);
    reviewedAssets.push({ ...pin, path, format: name.split(".")[1], sha256: createHash("sha256").update(await readFile(path)).digest("hex") });
  }
  const browsers = join(runtime, ".prepared/browsers");
  const chrome = join(browsers, (await readdir(browsers)).find(name => /^chromium-\d+$/.test(name)), "chrome-win64/chrome.exe");
  const playwrightCore = join(root, "integrations/acp/managed-runtime/node_modules/playwright-core");
  const call = createVideoTools({ cache, scratch, chrome, playwrightCore, reviewedAssets, outputRoot });
  const [sprite, model, background, music, bell] = refs;
  const intro = { kind: "title", title: "A changing shape", duration: 3, backdrop: true,
    layers: [{ ...background, width: 100 }, { ...sprite, columns: 2, fps: 2, width: 10, x: 20, endX: 60, y: 68, animation: "walk" },
      { ...model, x: 80, width: 26, animation: "spin" }],
    audio: [{ ...music, role: "music", gain: 0.5 }, { ...bell, role: "effect", start: 1, duration: 0.45, offset: 0.1 }] };
  const outro = { kind: "title", title: "End credits", duration: 3, narration: "A shape turns while a sprite moves across the screen.",
    layers: [{ ...sprite, columns: 2, x: 84, width: 10, animation: "float" }], audio: [{ ...music, role: "music" }] };
  const draft = await call("video_create", { title: "Motion", scenes: [intro, outro] });
  assert.ok(draft.videoId, draft.code);
  const wait = async job => {
    while (job.state === "running") {
      signal.throwIfAborted();
      job = await call("video_status", { jobId: job.jobId, waitSeconds: 3 });
    }
    assert.equal(job.state, "completed", job.code + " at " + job.stage);
    return job;
  };
  const ref = { videoId: draft.videoId, revision: 1 };
  const preview = await wait(await call("video_preview", ref));
  assert.ok(preview.previewJpeg);
  assert.deepEqual(await readdir(outputRoot), []);
  const result = await wait(await call("video_export", ref));
  assert.equal(result.reusedScenes, 2);
  const file = name => join(scratch, result.outputs.find(o => o.path.endsWith(name)).path);
  const board = JSON.parse(await readFile(file("storyboard.json"), "utf8"));
  assert.equal(board.renderedDurations[0], 3);
  assert.ok(board.renderedDurations[1] >= 3);
  assert.equal(board.scenes[0].layers[1].assetId, sprite.assetId);
  assert.ok((await readFile(file("captions.vtt"), "utf8")).includes("00:00:03."));
  const movie = file("video.mp4");
  const sample = time => run("-ss", String(time), "-i", movie, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-");
  const first = sample(0.2), second = sample(0.8);
  const pixel = (image, x) => [...image.subarray((465 * 1280 + x) * 3, (465 * 1280 + x) * 3 + 3)];
  assert.ok(pixel(first, 290)[0] > 195 && pixel(second, 392)[1] > 195, "sprite moves and advances its frame");
  const area = image => {
    let n = 0;
    for (let y = 170; y < 550; y++) for (let x = 875; x < 1180; x++) if (image[(y * 1280 + x) * 3] > 80) n++;
    return n;
  };
  assert.ok(area(first) > 4000 && area(second) < area(first) * 0.85, "GLB present and rotating in 3D");
  const pcm = run("-i", movie, "-vn", "-ar", "48000", "-ac", "1", "-f", "f32le", "-");
  const tone = (start, hz) => {
    let a = 0, b = 0;
    for (let i = 0; i < 4800; i++) {
      const v = pcm.readFloatLE(4 * (Math.round(start * 48000) + i)), phase = 2 * Math.PI * hz * i / 48000;
      a += Math.cos(phase) * v;
      b += Math.sin(phase) * v;
    }
    return Math.hypot(a, b) / 2400;
  };
  assert.ok(tone(0.7, 440) > 0.02 && tone(1.2, 440) > 0.02 && tone(2.6, 440) > 0.02, "music loops through the effect");
  assert.ok(tone(0.7, 1200) < 0.01 && tone(1.2, 1200) > 0.05 && tone(1.6, 1200) < 0.01, "effect bounded by timeline");
  assert.ok(tone(3.1, 440) > 0.01, "music continues under voice");
  const revision = await call("video_edit_scene", { ...ref, number: 1, scene: { ...intro, audio: [{ ...music, role: "music" }] } });
  const edited = await wait(await call("video_export", { ...ref, revision: revision.revision, format: "mp4" }));
  assert.equal(edited.reusedScenes, 1);
  console.log("Verified sprite travel, GLB rotation, JPEG background, WAV loop, timed OGG, voice, captions, preview, two exports and edited scene reuse.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
