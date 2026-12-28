/** FR-TOOL-001/004, UI-160. Offline tests use no installed encoders or voice models. */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { bundledMcpSettings, MCP_COMPONENTS } from "@orchestra/schemas/wire/mcp";
import { createVideoTools, videoTools } from "../../integrations/acp/browser-runtime/launchers/video/tools.mjs";
import { waveSeconds } from "../../integrations/acp/browser-runtime/launchers/video/render.mjs";
import { captions, openCaptions } from "../../integrations/acp/browser-runtime/launchers/video/captions.mjs";

const title = { kind: "title", title: "Warm up" };
const recipe = { title: "A quick lesson", scenes: [title, { kind: "math", title: "Add", lines: ["1 + 1 = 2"] }] };
const outputRoot = "granted";
function identity({ videoId, revision }) { return { videoId, revision }; }

test("video defaults on for new and missing settings and is registered in the verified runtime manifest", async () => {
  const id = "bundled:video-creation";
  for (const [saved, enabled] of [
    [undefined, true],
    [[{ id: "bundled:serena", enabled: false }], true],
    [[{ id, enabled: true }], true],
    [[{ id, enabled: false }], false],
  ]) {
    assert.equal(bundledMcpSettings(saved).find(server => server.id === id).enabled, enabled);
  }
  assert.equal(MCP_COMPONENTS.find(s => s.id === "video-creation").bundledId, id);
  const manifest = JSON.parse(await readFile(new URL("../../app/src-tauri/mcp/launch-manifest.json", import.meta.url)));
  assert.deepEqual(manifest.servers[id].workspaceArguments, ["$" + "{WORKSPACE}"]);
  assert.equal(manifest.servers[id].arguments[0], "$" + "{ROOT}/browser-runtime/launchers/video/server.mjs");
  assert.equal(new Set(videoTools.map(t => t.name)).size, 7);
});

test("no writable Task Output means no export, preview, installation or model-selected path", async () => {
  let renders = 0;
  const call = createVideoTools({}, () => { renders++; });
  const draft = await call("video_create", recipe);
  assert.equal(draft.canExport, false);
  const request = identity(draft);
  assert.equal((await call("video_export", request)).code, "VIDEO_TASK_OUTPUT_REQUIRED");
  assert.equal((await call("video_preview", { ...request, number: 1 })).code, "VIDEO_TASK_OUTPUT_REQUIRED");
  for (const bad of [{ ...recipe, output: "../other" }, { ...recipe, scenes: [{ ...title, code: "untrusted" }] },
    { ...recipe, scenes: Array(17).fill(title) }, { ...recipe, scenes: [{ ...title, duration: 70 }] },
    { ...recipe, scenes: [{ ...title, title: " " }] }, { ...recipe, title: "line\nbreak" }])
    assert.equal((await call("video_create", bad)).code, "VIDEO_INPUT_INVALID");
  assert.equal((await call("video_create", { ...recipe, scenes: [{ kind: "math", title: "Missing" }] })).code, "VIDEO_SCENE_NEEDS_LINES");
  assert.equal(renders, 0);
});

test("drafts stay per launch, rendered revisions are immutable, concurrent calls cannot start a second job", async () => {
  const rendered = [];
  let finish;
  const call = createVideoTools({ outputRoot }, (_options, recipe, { progress }) => {
    progress("animating", 1);
    rendered.push(recipe);
    return new Promise(resolve => { finish = resolve; });
  });
  const request = identity(await call("video_create", recipe));
  assert.equal((await createVideoTools({ outputRoot })("video_storyboard", { videoId: request.videoId })).code, "VIDEO_DRAFT_NOT_FOUND");
  const { jobId } = await call("video_export", request);
  assert.equal((await call("video_export", request)).jobId, jobId);
  assert.equal((await call("video_status", { jobId })).currentScene, 1);
  const revised = await call("video_edit_scene", { ...request, number: 1, scene: { ...title, title: "New" } });
  assert.equal(revised.revision, 2);
  assert.equal((await call("video_export", request)).code, "VIDEO_REVISION_CHANGED");
  assert.equal((await call("video_preview", revised)).activeJobId, jobId);
  assert.equal(rendered[0].scenes[0].title, "Warm up");
  finish({ outputs: [] });
  assert.equal((await call("video_status", { jobId, waitSeconds: 1 })).state, "completed");
  const preview = await call("video_preview", revised);
  assert.equal(rendered.length, 2);
  assert.equal(rendered[1].scenes.length, 1);
  assert.equal(rendered[1].scenes[0].title, "New");
  finish({ outputs: [] });
  assert.equal((await call("video_status", { jobId: preview.jobId, waitSeconds: 1 })).state, "completed");
});

test("review a draft without publishing, then export it exactly once per format", async () => {
  const renders = [];
  const call = createVideoTools({ outputRoot }, async ({ preview, format }, draft) => {
    renders.push([preview, format, draft.scenes.length]);
    return preview ? { previewJpeg: "private", outputs: [] } : { outputs: [{ path: "output/videos/final/video.mp4" }] };
  });
  const request = identity(await call("video_create", recipe));
  const single = { ...request, format: "mp4" };
  const status = job => call("video_status", { jobId: job.jobId, waitSeconds: 1 });
  const preview = await status(await call("video_preview", single));
  assert.equal(preview.stage, "review");
  assert.equal(preview.previewJpeg, "private");
  assert.deepEqual(preview.outputs, []);
  assert.doesNotMatch(JSON.stringify(await call("video_storyboard")), /private/u);
  assert.equal((await call("video_preview", single)).jobId, preview.jobId);
  const final = await status(await call("video_export", single));
  assert.equal(final.stage, "saved");
  assert.notEqual(final.jobId, preview.jobId);
  assert.equal(final.outputs.length, 1);
  assert.equal((await call("video_export", single)).jobId, final.jobId);
  assert.equal((await call("video_export", { ...single, number: 1 })).code, "VIDEO_INPUT_INVALID");
  assert.equal((await call("video_preview", { ...single, format: "remote" })).code, "VIDEO_INPUT_INVALID");
  assert.equal((await call("video_preview", { ...single, output: "output" })).code, "VIDEO_INPUT_INVALID");
  await status(await call("video_preview", { ...request, number: 1 }));
  await status(await call("video_export", request));
  assert.deepEqual(renders, [[true, "mp4", 2], [false, "mp4", 2], [true, "bundle", 1], [false, "bundle", 2]]);
});

test("cancellation reaches the renderer and failures cannot leak tool output", async () => {
  let count = 0;
  const call = createVideoTools({ outputRoot }, async (_options, _recipe, { signal }) => {
    if (count++) throw new Error("private output");
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const request = identity(await call("video_create", recipe));
  const { jobId } = await call("video_export", request);
  assert.equal((await call("video_cancel", { jobId })).state, "cancelled");
  const retry = await call("video_export", request);
  assert.notEqual(retry.jobId, jobId);
  const status = await call("video_status", { jobId: retry.jobId, waitSeconds: 1 });
  assert.equal(status.code, "VIDEO_RENDER_FAILED");
  assert.doesNotMatch(JSON.stringify(status), /private output/);
});

test("caption times follow measured speech and silent scenes with escaped WebVTT cue text", () => {
  const header = Buffer.alloc(44 + 48000);
  header.write("RIFF"); header.write("WAVEfmt ", 8); header.writeUInt32LE(16, 16);
  header.writeUInt32LE(48000, 28); header.write("data", 36); header.writeUInt32LE(48000, 40);
  assert.equal(waveSeconds(header), 1);
  assert.throws(() => waveSeconds(header.subarray(0, 80)), /VIDEO_AUDIO_INVALID/);
  const text = captions([{ scene: { duration: 3.5, narration: "" }, seconds: 0 }, { scene: { duration: 6, narration: "x < 5 & y > 2" }, seconds: 1 }]);
  assert.match(text, /00:00:03.500 --> 00:00:04.500\nx &lt; 5 &amp; y &gt; 2/);
});

test("visible captions use measured times and never turn narration into formatting commands", () => {
  const clips = [{ scene: { duration: 3.5, narration: "" }, seconds: 0 },
    { scene: { duration: 5, narration: "Look at the moving particles. They slow down." }, seconds: 4 },
    { scene: { duration: 3, narration: "{\\pos(20,10)}\\N<hello>" }, seconds: 1 }];
  const track = openCaptions(clips);
  const events = track.split("\n").filter(line => line.startsWith("Dialogue:"));
  assert.equal(events.length, 3);
  assert.match(events[0], /0:00:03\.50,.+Look at the moving particles\.$/u);
  assert.match(events[1], /,0:00:07\.50,.+They slow down\.$/u);
  assert.match(events[2], /0:00:08\.50,0:00:09\.50/u);
  assert.doesNotMatch(track, /\\pos|\\N/u);
});
