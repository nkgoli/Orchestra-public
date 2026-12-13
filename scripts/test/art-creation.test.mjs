/** Isolated art recipes, local job lifecycle and output grants. No browser install or remote service. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { createComfySession } from "../../integrations/acp/browser-runtime/launchers/art/comfy.mjs";
import { artTools, createArtTools } from "../../integrations/acp/browser-runtime/launchers/art/tools.mjs";
import { drawArt } from "../../integrations/acp/browser-runtime/launchers/art/svg.mjs";
import { saveOutput } from "../../integrations/acp/browser-runtime/launchers/creation-session.mjs";

const grant = { outputRoot: "granted" };
const village = {
  title: "Winter village", width: 360, height: 240, palette: ["#325078", "#af6647", "#ffee95"],
  layers: [
    { id: "sky", shape: "rect", width: 360, height: 240, fill: "0", fillEnd: "#bc9fca" },
    { shape: "ellipse", x: 280, y: 55, width: 48, height: 48, fill: "#fffada" },
    { id: "snow", shape: "path", d: "M0 150 Q120 180 250 145 T360 150 V240 H0 Z", fill: "#effaff" },
    { id: "house", shape: "rect", x: 70, y: 98, width: 100, height: 61, fill: "1" },
    { id: "roof", shape: "polygon", points: [[60, 98], [120, 50], [180, 98]], fill: "#ffffff" },
    { id: "window", shape: "rect", x: 80, y: 115, width: 25, height: 25, radius: 3, fill: "2" },
    { shape: "text", text: "Winter village", font: "serif", x: 24, y: 212, fill: "0" },
  ],
};
const ref = ({ artId, revision }) => ({ artId, revision });
const status = (call, { jobId }) => call("art_status", { jobId, waitSeconds: 3 });

test("a 384 by 216 tiled scene can be edited and exported without splitting it", async () => {
  const call = createArtTools(grant);
  const layers = Array.from({ length: 8 }, (_, i) => ({
    shape: "pixels", rows: Array(108).fill("0".repeat(96)), x: (i % 4) * 96, y: Math.floor(i / 4) * 108,
  }));
  const created = await call("art_create", { title: "Cove", width: 384, height: 216, palette: ["#eabaaa"], layers });
  assert.ok(created.artId, created.message);
  const next = await call("art_update", { ...ref(created), changes: { palette: ["#b0dafa"] } });
  assert.equal(next.revision, 2);
  const result = await call("art_get", { artId: created.artId });
  assert.match(drawArt(result.recipe).svg, /#b0dafa/i);
  const overflow = await call("art_update", { ...ref(next), changes: { frames: 2 } });
  assert.match(overflow.message, /131072 pixel cells/);
});

test("art tools teach discovery, round trip a palette-based winter village and preserve IDs through edits", async () => {
  assert.deepEqual(artTools.map(t => t.name),
    ["art_create", "art_get", "art_update", "art_preview", "art_export", "art_status", "art_cancel"]);
  const call = createArtTools({});
  const first = await call("art_create", village);
  assert.equal(first.canExport, false);
  assert.equal((await call("art_export", ref(first))).code, "ART_TASK_OUTPUT_REQUIRED");
  assert.equal((await call("art_preview", ref(first))).code, "ART_TASK_OUTPUT_REQUIRED");
  const { recipe } = await call("art_get", { artId: first.artId });
  const initial = drawArt(recipe).svg;
  assert.match(initial, /linearGradient/u);
  assert.match(initial, /#ffee95/u);
  assert.match(initial, /id="f1-window"/u);
  const update = await call("art_update", { ...ref(first), changes: { palette: ["#265478", "#735148", "#f9b085"] } });
  assert.equal(update.revision, 2);
  const revised = (await call("art_get", { artId: first.artId })).recipe;
  assert.deepEqual(revised.layers, recipe.layers);
  assert.match(drawArt(revised).svg, /#f9b085/u);
  const restored = await call("art_create", JSON.parse(JSON.stringify(recipe)));
  assert.equal(drawArt((await call("art_get", { artId: restored.artId })).recipe).svg, initial);
  assert.equal((await call("art_update", { ...ref(first), changes: { width: 10 } })).code, "ART_REVISION_CHANGED");
});

test("reject malformed drawings and excessive expansion before mutating the current draft", async () => {
  const call = createArtTools(grant);
  const first = ref(await call("art_create", village));
  for (const changes of [
    { width: 1.1 }, { title: "\n" }, { frames: 65 }, { frames: 3, columns: 4 }, { frames: 16 },
    { crop: { x: 352, width: 9, height: 2 } }, { resize: { width: 4096, height: 4000 } },
    { filters: { contrast: -0.25 } }, { filters: { brightness: 3 } }, { filters: { saturation: 1.1 } },
    { width: 4000, height: 3000 }, { palette: ["#eeeeee"] }, { background: "private" },
    { layers: [{ shape: "rect", width: 12 }] },
    { layers: [{ shape: "rect", width: 12, height: 6, fill: "url(private)" }] },
    { layers: [{ shape: "text", text: "a", private: "value" }] },
    { layers: [{ shape: "text", text: "a", frame: 2 }] },
    { layers: [{ shape: "path", d: "M2 2L5 6L3" }] },
    { layers: [{ shape: "path", d: 'M0 0" onload="private' }] },
    { layers: [{ shape: "polygon", points: [[0, 1], [3, 1], [4, 2]], strokeWidth: 2 }] },
    { layers: [{ shape: "ellipse", height: 1, width: 1, points: [[0, 1], [3, 1], [4, 2]] }] },
    { layers: [{ shape: "pixels", rows: ["1.", "2"] }] },
    { layers: [{ shape: "pixels", rows: ["f."] }] },
    { layers: [{ shape: "pixels", rows: Array(128).fill(".".repeat(128)) }], frames: 9 },
    { layers: [village.layers[0], village.layers[0]] },
  ]) {
    const failure = await call("art_update", { ...first, changes });
    assert.equal(failure.code, "ART_INPUT_INVALID");
    assert.doesNotMatch(failure.message, /private/u);
  }
  assert.equal((await call("art_get", { artId: first.artId })).revision, 1);
});

test("sprite sheets clip shared layers to each frame, isolate per-frame pixels and escape text", async () => {
  const call = createArtTools(grant);
  const { artId } = await call("art_create", {
    title: "</title><script>1</script>", width: 32, height: 32, frames: 3, columns: 2,
    palette: ["#FFFFFF", "#fff6a9"],
    layers: [
      { id: "star", shape: "pixels", rows: [".1.", "101", ".1."], pixelSize: 3 },
      { id: "shine", shape: "text", frame: 2, text: 'A & </text><image href="bad"/>' },
    ],
  });
  const { svg, width, height } = drawArt((await call("art_get", { artId })).recipe);
  assert.deepEqual([width, height], [64, 64]);
  assert.equal(svg.match(/shape-rendering="crispEdges"/gu).length, 6);
  assert.equal(svg.match(/overflow="hidden"/gu).length, 3);
  assert.match(svg, /id="f2-shine"/u);
  assert.doesNotMatch(svg, /f[13]-shine|<image|<script/u);
  assert.match(svg, /&amp; &lt;\/text&gt;/u);
  assert.doesNotMatch(svg, /<rect/u);
});

test("crop, scale and color adjustments preserve editable source and apply identically to every sprite cell", async () => {
  const call = createArtTools(grant);
  const first = ref(await call("art_create", { ...village, background: "#102030", frames: 2 }));
  const original = (await call("art_get", { artId: first.artId })).recipe;
  const update = await call("art_update", { ...first, changes: {
    crop: { x: 40, y: 30, width: 180, height: 150 }, resize: { width: 90, height: 75 },
    filters: { saturation: 0, brightness: 0.8, contrast: 1.25 },
  } });
  assert.equal(update.revision, 2);
  const edited = (await call("art_get", { artId: first.artId })).recipe;
  assert.deepEqual(edited.layers, original.layers);
  const { svg, width, height } = drawArt(edited);
  assert.deepEqual([width, height], [180, 75]);
  assert.equal(svg.match(/viewBox="40 30 180 150"/gu).length, 2);
  assert.match(svg, /x="90" y="0" width="90" height="75"/u);
  assert.match(svg, /feColorMatrix type="saturate" values="0"/u);
  assert.match(svg, /feFuncG type="linear" slope="1" intercept="-0.125"/u);
  assert.equal(drawArt(original).width, 720);
  assert.doesNotMatch(drawArt(original).svg, /<filter/u);
});

test("only status returns a private preview, repeated export returns one receipt, and later edits leave the first snapshot intact", async () => {
  const renders = [];
  const firstRender = Promise.withResolvers();
  const call = createArtTools(grant, async (_, recipe, { progress, mode }) => {
    renders.push([recipe.width, mode]);
    progress("rendering_art");
    if (mode === "preview") return { previewJpeg: "image", files: [] };
    await firstRender.promise;
    return { files: [{ path: "output/art/test/art.png" }] };
  });
  const first = ref(await call("art_create", village));
  const preview = await status(call, await call("art_preview", first));
  assert.equal(preview.previewJpeg, "image");
  assert.equal((await call("art_preview", first)).previewJpeg, undefined);
  assert.equal((await call("art_get")).jobs[0].previewJpeg, undefined);
  const job = await call("art_export", first);
  assert.equal((await call("art_export", first)).jobId, job.jobId);
  const second = await call("art_update", { ...first, changes: { width: 512 } });
  assert.equal((await call("art_export", second)).code, "ART_RENDER_BUSY");
  firstRender.resolve();
  const receipt = await status(call, job);
  assert.equal(receipt.revision, 1);
  assert.equal(receipt.state, "completed");
  assert.ok(receipt.timings.some(timing => timing.stage === "rendering_art"));
  assert.equal((await call("art_export", first)).code, "ART_REVISION_CHANGED");
  assert.equal((await status(call, await call("art_export", second))).state, "completed");
  assert.deepEqual(renders, [[360, "preview"], [360, "export"], [512, "export"]]);
});

test("a disconnected wait does not cancel a job. Explicit cancellation can be retried, and exceptions stay private", async () => {
  let count = 0;
  const call = createArtTools(grant, async (_, recipe, { signal }) => {
    if (++count > 1) throw new Error("private data");
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    signal.throwIfAborted();
  });
  const first = ref(await call("art_create", village));
  const { jobId } = await call("art_export", first);
  const controller = new AbortController();
  const wait = call("art_status", { jobId, waitSeconds: 10 }, controller.signal);
  controller.abort();
  assert.equal((await wait).code, "ART_CANCELLED");
  assert.equal((await call("art_status", { jobId })).state, "running");
  assert.equal((await call("art_cancel", { jobId })).state, "cancelled");
  const failure = await status(call, await call("art_export", first));
  assert.notEqual(failure.jobId, jobId);
  assert.equal(failure.code, "ART_RENDER_FAILED");
  assert.doesNotMatch(JSON.stringify(failure), /private data/u);
});

test("publishing is confined to the granted output and refuses unexpected names and linked directories", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "orchestra-art-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "output"), alt = join(root, "alt"), signal = new AbortController().signal;
  await mkdir(output);
  const data = { "art.png": Buffer.from("sample"), "art.json": JSON.stringify(village) };
  await assert.rejects(saveOutput(output, "art", { "../art.png": "escaped" }, signal), /OUTPUT_UNSAFE/u);
  await assert.rejects(saveOutput(output, "art", data, AbortSignal.abort()), /aborted/i);
  assert.deepEqual(await readdir(output), []);
  const files = await saveOutput(output, "art", data, signal);
  for (const file of files) {
    const bytes = await readFile(join(root, file.path));
    assert.equal(bytes.length, file.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
  }
  await mkdir(alt);
  await symlink(join(output, "art"), join(alt, "art"), "junction");
  await assert.rejects(saveOutput(alt, "art", data, signal), /OUTPUT_UNSAFE/u);
  assert.equal((await readdir(join(output, "art"))).length, 1);
});

const ai = { prompt: "A quiet snowy market square", seed: 42 };
const draft = { title: "Winter market", width: 1024, height: 1024, layers: [], ai };
const preview = { signal: new AbortController().signal, mode: "preview", progress() {} };
const exportOnly = { ...preview, mode: "export" };
const modelName = "orchestra-sdxl-31e35c80.safetensors";

async function cacheFixture(t) {
  const cache = await mkdtemp(join(await realpath(tmpdir()), "orchestra-ai-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const marker = join(cache, "enable-local-sdxl.txt");
  return { options: { ...grant, cache }, marker, enable: () => writeFile(marker, "enable-sdxl-1.0\n") };
}

function fakeImage() {
  function chunk(tag, bytes) {
    const block = Buffer.alloc(12 + bytes.length);
    block.writeUInt32BE(bytes.length);
    block.write(tag, 4);
    bytes.copy(block, 8);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000400000004000802000000", "hex")),
    chunk("tEXt", Buffer.from("prompt\0private workflow")),
    chunk("IDAT", deflateSync(Buffer.alloc(1024 * (1024 * 3 + 1)))), chunk("IEND", Buffer.alloc(0))]);
}

// Replay only modeled ComfyUI responses in memory. Nothing binds port 8188 or contacts an installed model.
function fakeServer({ free = 8, redirect, missing, badFile, unknown, image = fakeImage() } = {}) {
  const requests = [];
  let id;
  const connect = (options, complete) => ({
    on() {},
    end(serialized) {
      const body = serialized && JSON.parse(serialized);
      requests.push({ ...options, body });
      let value = {};
      if (options.path === "/system_stats") value = { system: { ram_total: 16 * 1024 ** 3 },
        devices: [{ type: "cuda", vram_total: 8 * 1024 ** 3, vram_free: free * 1024 ** 3 }] };
      if (options.path === "/models/checkpoints") value = missing ? [] : [modelName];
      if (options.path === "/prompt") {
        id = body.prompt_id;
        value = { prompt_id: unknown ? "uncertain" : id };
      }
      if (options.path === "/history/" + id) value = {
        [id]: { status: { completed: true }, outputs: { "7": { images: [
          { type: "temp", subfolder: "", filename: badFile ?? "ComfyUI_temp_abcde_00001_.png" },
        ] } } },
      };
      const response = Readable.from([options.path.startsWith("/view?") ? image : Buffer.from(JSON.stringify(value))]);
      response.statusCode = redirect ? 307 : 200;
      if (redirect) response.headers = { location: "https://example.invalid/" };
      complete(response);
    },
  });
  return { requests, connect };
}

test("AI is off by default. Agents cannot enable it, select models, reference embeddings or post workflow data", async t => {
  const { options, marker } = await cacheFixture(t);
  const call = createArtTools(options);
  const first = ref(await call("art_create", draft));
  assert.equal((await status(call, await call("art_preview", first))).code, "ART_AI_DISABLED");
  await writeFile(marker, "no");
  assert.equal((await status(call, await call("art_preview", first))).code, "ART_AI_DISABLED");
  for (const change of [{ width: 512 }, { frames: 2 }, ...[
    { enabled: true }, { prompt: "(embedding:local)" }, { seed: -1 }, { path: "file" }, { url: "http://invalid" },
    { checkpoint: "other" }, { workflow: {} },
  ].map(extra => ({ ai: { ...ai, ...extra } }))]) {
    assert.equal((await call("art_create", { ...draft, ...change })).code, "ART_INPUT_INVALID");
  }
  assert.deepEqual(await readdir(options.cache), ["enable-local-sdxl.txt"]);
});

test("hardware, redirects, unavailable models and a mismatching checkpoint fail before sending a prompt", async t => {
  const { options, enable } = await cacheFixture(t);
  await enable();
  const checkpoints = join(options.cache, "checkpoints");
  await mkdir(checkpoints);
  await writeFile(join(checkpoints, modelName), "wrong weights");
  for (const [setup, code, count] of [
    [{ free: 3 }, "ART_AI_HARDWARE", 1], [{ redirect: true }, "ART_AI_OFFLINE", 1],
    [{ missing: true }, "ART_AI_MODEL", 2], [{}, "ART_AI_MODEL", 2],
  ]) {
    const server = fakeServer(setup);
    await assert.rejects(createComfySession(options, server.connect)(ai, preview), { code });
    assert.equal(server.requests.length, count);
    assert.ok(server.requests.every(req => req.method === "GET" && !req.body));
  }
});

test("the fixed local workflow renders once, removes metadata, reuses the preview for export and checks revocation", async t => {
  const { options, marker, enable } = await cacheFixture(t);
  await enable();
  const server = fakeServer();
  const session = createComfySession(options, server.connect, async () => {});
  await assert.rejects(session(ai, exportOnly), { code: "ART_AI_PREVIEW_REQUIRED" });
  assert.equal(server.requests.length, 0);
  const image = await session(ai, preview);
  assert.equal(image.includes("private workflow"), false);
  assert.equal(await session(ai, exportOnly), image);
  assert.equal(await session(ai, preview), image);
  const sheet = drawArt(draft, image);
  assert.match(sheet.svg, /data:image\/png;base64,/u);
  assert.ok(!sheet.svg.includes(ai.prompt));
  assert.equal(server.requests.length, 5);
  assert.ok(server.requests.every(req => req.hostname === "127.0.0.1" && req.port === 8188 && req.agent === false));
  const [submission] = server.requests.filter(req => req.method === "POST");
  assert.equal(submission.path, "/prompt");
  const graph = submission.body.prompt;
  assert.deepEqual(Object.values(graph).map(n => n.class_type),
    ["CheckpointLoaderSimple", "EmptyLatentImage", "CLIPTextEncode", "CLIPTextEncode", "KSampler", "VAEDecode", "PreviewImage"]);
  assert.equal(graph[1].inputs.ckpt_name, modelName);
  assert.equal(graph[3].inputs.text, ai.prompt);
  assert.equal(graph[5].inputs.seed, ai.seed);
  await rm(marker);
  await assert.rejects(session(ai, exportOnly), { code: "ART_AI_DISABLED" });
});

test("uncertain dispatch, invalid PNG or unexpected filenames never trigger another job after a restart", async t => {
  for (const [setup, code] of [
    [{ unknown: true }, "ART_AI_UNCERTAIN"], [{ badFile: "../image.png" }, "ART_AI_IMAGE"],
    [{ image: Buffer.from("private data") }, "ART_AI_IMAGE"],
  ]) {
    const { options, enable } = await cacheFixture(t);
    await enable();
    const server = fakeServer(setup);
    const freshSession = () => createComfySession(options, server.connect, async () => {});
    await assert.rejects(freshSession()(ai, preview), { code });
    await assert.rejects(freshSession()(ai, preview), { code: "ART_AI_UNCERTAIN" });
    assert.equal(server.requests.filter(req => req.method === "POST").length, 1);
    assert.ok(!server.requests.some(req => req.path.includes("..")));
  }
});
