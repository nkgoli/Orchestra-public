/** FR-TOOL-001/004, UI-160. Synthetic sessions never install tools, show dialogs or issue network calls. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundledMcpSettings, MCP_COMPONENTS } from "@orchestra/schemas/wire/mcp";
import { createSceneTools } from "../../integrations/acp/browser-runtime/launchers/three-d/tools.mjs";
import { normalizeScene, sceneTools } from "../../integrations/acp/browser-runtime/launchers/three-d/scene.mjs";
import { requestAsset } from "../../integrations/acp/browser-runtime/launchers/three-d/paid-asset.mjs";

const part = { shape: "sphere", position: [0, 0, 1] };
const recipe = { title: "Small scene", objects: [part] };
const grant = { outputRoot: "granted" };
const localResult = { files: [{ path: "output/three-d/example/model.glb" }] };
const status = (call, { jobId }) => call("scene_status", { jobId, waitSeconds: 3 });
const identity = ({ sceneId, revision }) => ({ sceneId, revision });

test("3D is opt-in on upgrades, independent of video, with Task Output bound at launch", async () => {
  const id = "bundled:3d-creation";
  for (const settings of [undefined, [{ id: "bundled:video-creation", enabled: true }], [{ id, enabled: true }]]) {
    assert.equal(bundledMcpSettings(settings).find(server => server.id === id).enabled, settings?.[0].id === id);
  }
  assert.equal(MCP_COMPONENTS.find(component => component.id === "3d-creation").bundledId, id);
  const manifest = JSON.parse(await readFile(new URL("../../app/src-tauri/mcp/launch-manifest.json", import.meta.url)));
  assert.deepEqual(manifest.servers[id].workspaceArguments, ["$" + "{WORKSPACE}"]);
  assert.match(manifest.servers[id].arguments[0], /launchers\/three-d\/server\.mjs$/u);
  assert.equal(new Set(sceneTools.map(tool => tool.name)).size, 8);
});

test("tool discovery teaches a local render without assuming a paid request or a full export", () => {
  const byName = Object.fromEntries(sceneTools.map(tool => [tool.name, tool]));
  assert.match(byName.scene_create.description, /projectOutput/u);
  assert.match(byName.scene_get.description, /recent jobs/u);
  assert.match(byName.scene_preview.description, /verified Blender/u);
  assert.match(byName.scene_export.description, /web.*offline.*Three\.js/u);
  assert.match(byName.scene_export.description, /scene_status/u);
  assert.match(byName.scene_request_asset.description, /fresh native approval/u);
  assert.equal(byName.scene_request_asset.annotations.openWorldHint, true);
});

test("validation identifies the failing constraint without echoing supplied data or changing a draft", async () => {
  const call = createSceneTools(grant, () => assert.fail("invalid input must not render"));
  for (const [change, expected] of [
    [{ objects: [{ ...part, position: [0, 250, 0] }] }, /objects\[0\]\.position\[1\].*-100.*100/u],
    [{ objects: [{ ...part, shape: "private" }] }, /objects\[0\]\.shape.*sphere/u],
    [{ objects: [{ ...part, color: "private" }] }, /objects\[0\]\.color.*#RRGGBB/u],
    [{ objects: [part, { shape: "box" }] }, /objects\[1\]\.position.*required/u],
    [{ objects: Array(65).fill(part) }, /objects.*64/u],
    [{ camera: { private: "data" } }, /camera.*target/u],
  ]) {
    const result = await call("scene_create", { ...recipe, ...change });
    assert.equal(result.code, "THREE_D_INPUT_INVALID");
    assert.match(result.message, expected);
    assert.doesNotMatch(result.message, /private|data/u);
  }
  assert.deepEqual((await call("scene_get")).drafts, []);
  const ref = identity(await call("scene_create", recipe));
  const invalid = await call("scene_update", { ...ref, changes: { objects: [{ ...part, bevel: 0.5 }] } });
  assert.match(invalid.message, /objects\[0\]\.bevel.*quarter/u);
  assert.deepEqual(await call("scene_get", { sceneId: ref.sceneId }), { ...ref, scene: recipe });
  const missing = await call("scene_status", { jobId: randomUUID() });
  assert.match(missing.message, /scene_get/u);
  assert.match(missing.message, /Output/u);
});

test("3D part IDs survive recipe handoff and reordering, and duplicates cannot misdirect feedback", async () => {
  const input = { ...recipe, objects: [{ ...part, name: "Glass dome" }, { ...part, id: "highlight" }, { ...part, name: "Glass dome" }] };
  const original = normalizeScene(input);
  assert.deepEqual(original.objects.map(obj => obj.id), ["glass-dome", "highlight", "glass-dome-2"]);
  const updated = input.objects.map((object, i) => ({ ...object, id: original.objects[i].id })).reverse();
  const call = createSceneTools(grant);
  const saved = await call("scene_create", { ...recipe, objects: updated });
  const { scene } = await call("scene_get", { sceneId: saved.sceneId });
  assert.deepEqual(normalizeScene(scene).objects.map(obj => obj.id), ["glass-dome-2", "highlight", "glass-dome"]);
  for (const objects of [[updated[0], updated[0]], [{ ...part, id: "../file" }]]) {
    assert.equal((await call("scene_update", { ...identity(saved), changes: { objects } })).code, "THREE_D_INPUT_INVALID");
  }
  assert.deepEqual((await call("scene_get", { sceneId: saved.sceneId })).scene, scene);
});

test("drafts are offline and all rendering, including paid assets, needs Task Output", async () => {
  let starts = 0;
  const touch = () => { starts++; };
  const call = createSceneTools({}, touch, touch);
  const draft = await call("scene_create", recipe);
  assert.equal(draft.canExport, false);
  assert.deepEqual((await call("scene_get", { sceneId: draft.sceneId })).scene, recipe);
  for (const op of ["scene_export", "scene_preview"])
    assert.equal((await call(op, identity(draft))).code, "THREE_D_TASK_OUTPUT_REQUIRED");
  assert.equal((await call("scene_request_asset", { requestId: randomUUID(), prompt: "A toy train" })).code, "THREE_D_TASK_OUTPUT_REQUIRED");
  assert.equal(starts, 0);
});

test("reject malformed scenes, executable fields, unknown formats, forged approvals and stale edits", async () => {
  const call = createSceneTools(grant);
  for (const change of [{ title: "\u202Ehi" }, { objects: [] }, { objects: Array(65).fill(part) },
    { script: "unauthorized" }, { outputRoot: "." }, { provider: "fal" }, { path: "input" }, { duration: 13 },
    { camera: { fov: 0 } }, { objects: [{ ...part, bevel: 1 }] }, { objects: [{ ...part, size: [1, 1, -1] }] },
    { objects: [{ ...part, color: "red" }] }, { objects: [{ ...part, position: [0, Infinity, 1] }] }])
    assert.equal((await call("scene_create", { ...recipe, ...change })).code, "THREE_D_INPUT_INVALID");
  const ref = identity(await call("scene_create", recipe));
  for (const formats of [[], ["mp4", "mp4"], ["fal"], ["../file"]])
    assert.equal((await call("scene_export", { ...ref, formats })).code, "THREE_D_INPUT_INVALID");
  for (const key of ["approved", "apiKey", "endpoint", "price", "autoApprove"])
    assert.equal((await call("scene_request_asset", { requestId: randomUUID(), prompt: "model", [key]: true })).code, "THREE_D_INPUT_INVALID");
  assert.equal((await call("scene_update", { ...ref, changes: {} })).code, "THREE_D_INPUT_INVALID");
  assert.equal((await call("scene_update", { ...ref, changes: { objects: [{ ...part, bevel: 2 }] } })).code, "THREE_D_INPUT_INVALID");
  assert.equal((await call("scene_update", { ...ref, changes: { title: "new" } })).revision, 2);
  assert.equal((await call("scene_export", ref)).code, "THREE_D_REVISION_CHANGED");
  assert.equal((await createSceneTools(grant)("scene_get", { sceneId: ref.sceneId })).code, "THREE_D_SCENE_NOT_FOUND");
});

test("local jobs use one immutable revision, only selected engines, deduplication and safe cancellation", async () => {
  const renders = [];
  const call = createSceneTools(grant, async (_, scene, { formats, signal, progress }) => {
    renders.push({ scene, formats });
    progress("rendering_blender");
    if (formats.includes("png") && formats.length === 1)
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return localResult;
  }, () => assert.fail("unexpected paid request"));
  const ref = identity(await call("scene_create", recipe));
  const preview = await call("scene_preview", ref);
  assert.equal((await call("scene_preview", ref)).jobId, preview.jobId);
  const update = await call("scene_update", { ...ref, changes: { title: "Edited", ground: "none" } });
  assert.equal((await call("scene_export", update)).code, "THREE_D_RENDER_BUSY");
  assert.equal((await call("scene_cancel", { jobId: preview.jobId })).state, "cancelled");
  const full = await call("scene_export", update);
  const result = await status(call, full);
  assert.equal(result.state, "completed");
  assert.deepEqual(renders[0].formats, ["png"]);
  assert.equal(renders[0].scene.title, "Small scene");
  assert.equal(renders[1].scene.ground, null);
  assert.deepEqual(renders[1].formats, ["blend", "glb", "godot", "mp4", "png", "web"]);
  assert.equal((await call("scene_export", update)).jobId, full.jobId);
  const selected = await call("scene_export", { ...update, formats: ["glb", "blend"] });
  assert.deepEqual((await status(call, selected)).formats, ["blend", "glb"]);
  assert.equal((await call("scene_export", { ...update, formats: ["blend", "glb"] })).jobId, selected.jobId);
  assert.equal(renders.length, 3);
  assert.ok(result.timings.some(({ stage, ms }) => stage === "rendering_blender" && ms >= 0));
});

test("a failed local job cannot start a paid fallback or leak raw errors", async () => {
  let requests = 0;
  const call = createSceneTools(grant, async () => { throw new Error("private body"); }, () => requests++);
  const exportJob = await call("scene_export", identity(await call("scene_create", recipe)));
  const result = await status(call, exportJob);
  assert.equal(result.state, "failed");
  assert.doesNotMatch(JSON.stringify(result), /private body/u);
  assert.equal(requests, 0);
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "orchestra-paid-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const options = { outputRoot: join(dir, "output"), scratch: join(dir, "scratch"), cache: join(dir, "cache") };
  await Promise.all([mkdir(options.outputRoot), mkdir(options.scratch)]);
  return options;
}

test("denials and uncertain payments are single-use across simultaneous calls and launcher restarts", async t => {
  const options = await fixture(t);
  let prompts = 0, submitted = 0, downloads = 0;
  const create = () => createSceneTools(options, undefined, (opts, args, context) =>
    requestAsset(opts, args, context, async ({ prompt }, { progress }) => {
      prompts++;
      if (prompt === "decline") throw new Error("THREE_D_APPROVAL_DECLINED");
      progress("submitting");
      submitted++;
      throw new Error("private provider error");
    }, () => downloads++));
  for (const [prompt, code] of [["decline", "THREE_D_APPROVAL_DECLINED"], ["ship", "THREE_D_PAYMENT_UNCERTAIN"]]) {
    const first = create(), second = create(), args = { requestId: randomUUID(), prompt };
    const job = await first("scene_request_asset", args);
    assert.equal((await first("scene_request_asset", args)).jobId, job.jobId);
    assert.equal((await first("scene_request_asset", { ...args, prompt: "changed" })).code, "THREE_D_REQUEST_CONFLICT");
    const other = await second("scene_request_asset", args);
    const outcomes = await Promise.all([status(first, job), status(second, other)]);
    assert.deepEqual(outcomes.map(s => s.code).sort(), [code, "THREE_D_REQUEST_USED"].sort());
    const restarted = create();
    assert.equal((await status(restarted, await restarted("scene_request_asset", args))).code, "THREE_D_REQUEST_USED");
    assert.doesNotMatch(JSON.stringify(outcomes), /private provider error|prompt/u);
    assert.equal(await readFile(join(options.cache, "requests", args.requestId), "utf8"), "reserved");
  }
  assert.deepEqual([prompts, submitted, downloads], [2, 1, 0]);
  assert.deepEqual(await readdir(options.outputRoot), []);
});

function glb(external) {
  const obj = { asset: { version: "2.0" }, buffers: [{ byteLength: 36, ...(external ? { uri: "outside" } : {}) }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, type: "VEC3", componentType: 5126, count: 3 }] };
  const json = JSON.stringify(obj);
  const length = Math.ceil(json.length / 4) * 4;
  const bytes = Buffer.alloc(28 + length + 36);
  bytes.write("glTF"); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(length, 12); bytes.write("JSON", 16); bytes.write(json.padEnd(length), 20);
  bytes.writeUInt32LE(36, length + 20); bytes.writeUInt32LE(0x004e4942, length + 24);
  return bytes;
}

test("approved asset retrieval allows only a bounded standalone GLB from fal, never sends credentials to media", async t => {
  const opts = await fixture(t);
  let downloads = 0;
  const request = async (address, body) => {
    const call = createSceneTools(opts, undefined, (o, args, context) =>
      requestAsset(o, args, context, async (_, controls) => { controls.progress("submitting"); return address; },
        async (url, init) => {
          downloads++;
          assert.equal(url.hostname, "v3b.fal.media");
          assert.equal(init.redirect, "error");
          assert.equal(init.credentials, "omit");
          assert.equal(init.headers, undefined);
          return new Response(body);
        }));
    return status(call, await call("scene_request_asset", { requestId: randomUUID(), prompt: "Test" }));
  };
  const address = "https://v3b.fal.media/signed";
  assert.equal((await request("https://example.org/model", glb())).code, "THREE_D_PAID_ASSET_UNAVAILABLE");
  assert.equal(downloads, 0);
  for (const bad of [glb(true), Buffer.alloc(32), glb().subarray(0, -1)])
    assert.equal((await request(address, bad)).code, "THREE_D_PAID_ASSET_UNAVAILABLE");
  const ok = await request(address, glb());
  assert.equal(ok.state, "completed");
  assert.match(ok.files[0].path, /^output\/three-d\/[a-f0-9-]+\/asset\.glb$/u);
  assert.doesNotMatch(JSON.stringify(ok), /signed|https:/u);
  assert.equal((await readdir(join(opts.outputRoot, "three-d"))).length, 1);
});
