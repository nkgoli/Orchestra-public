/** Opt-in Windows render. Run after building the service and preparing the managed browser. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { launchManagedMcp } from "../../integrations/acp/runtime-host/managed-mcp-launch.js";
import { HttpMcpClient } from "../../service/dist/infrastructure/runtime/http-mcp-client.js";

import { ProjectOutputFileReader } from "../../service/dist/infrastructure/runtime/project-output-file-reader.js";

const root = resolve(import.meta.dirname, "../..");
const staging = join(root, "service", ".live-evidence", "video-windows");
await mkdir(staging, { recursive: true });
const run = await mkdtemp(join(staging, "run-"));
const recipe = process.argv[2] ? JSON.parse(await readFile(resolve(process.argv[2]), "utf8")) : {
  title: "Successive changes",
  scenes: [
    { kind: "title", title: "Do equal percentages cancel?", lines: ["Up 20%, then down 20%"], narration: "Do two equal percentage changes cancel out?" },
    { kind: "math", title: "Check the base", lines: ["100 × 1.20 = 120", "120 × 0.80 = 96", "A decrease of 4%"], narration: "Twenty percent of one hundred twenty is twenty four. We finish at ninety six." },
  ],
};
const output = join(run, "task", "output");
const manifest = JSON.parse(await readFile(join(root, "app/src-tauri/mcp/launch-manifest.json"), "utf8"));
const id = "bundled:video-creation", descriptor = manifest.servers[id];
// Use the prepared browser and managed Playwright, without copying a second Chromium into test output.
descriptor.arguments = descriptor.arguments.map(arg => arg.endsWith("/chrome.exe")
  ? arg.replace("$" + "{ROOT}/browser-runtime", join(root, "integrations/acp/browser-runtime/.prepared"))
  : arg.endsWith("/node_modules/playwright-core") ? join(root, "integrations/acp/managed-runtime/node_modules/playwright-core") : arg);
await mkdir(join(run, "managed-mcp"));
await mkdir(output, { recursive: true });
await writeFile(join(run, "managed-mcp/launch-manifest.json"), JSON.stringify(manifest));
await cp(join(root, "integrations/acp/browser-runtime/launchers"), join(run, "browser-runtime/launchers"), { recursive: true });
const bearerToken = randomBytes(32).toString("hex"), client = new HttpMcpClient();
const config = { id, bearerToken, runtimeRoot: run, stateRoot: join(staging, "sessions", "test"),
  temporaryRoot: join(run, "scratch"), workspaceRoot: output, hasWorkspaceRoot: true };
const cache = join(staging, "sessions", "video-tools");
const inventory = async () => (await readdir(cache).catch(() => [])).sort();
const before = await inventory();
const { child, url } = await launchManagedMcp(config);
try {
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  const context = { runtimeSessionId: "fixture", projectId: "test", workItemId: "task:demo", attemptId: "local-test", correlationId: "test", configurationVersion: 1 };
  const binding = { id, url, runtimeAuthorization: "Bearer " + bearerToken };
  const discovery = await client.discover(binding, context);
  const connection = { ...binding, discovery, enabled: true, revision: 1 };
  const tools = await client.request(connection, context, "tools/list", {});
  assert.equal(tools.tools.length, 7);
  const call = async (name, args) => {
    // The server returns review frames as MCP images, never in the text or in Task Output.
    const result = await client.request(connection, context, "tools/call", { name, arguments: args });
    const parsed = JSON.parse(result.content[0].text);
    assert.ok(!result.isError, parsed.code);
    if (name === "video_status" && parsed.state === "completed" && parsed.preview) {
      assert.equal(parsed.previewJpeg, undefined);
      assert.equal(result.content[1]?.mimeType, "image/jpeg");
      const sheet = Buffer.from(result.content[1].data, "base64");
      assert.equal(sheet.readUInt16BE(0), 0xffd8);
      assert.ok(sheet.length < 384 * 1024);
      await writeFile(join(run, "review.jpg"), sheet);
    }
    return parsed;
  };
  const { videoId, revision, canExport } = await call("video_create", recipe);
  assert.ok(canExport);
  assert.deepEqual(await inventory(), before);
  console.log("Authenticated discovery, draft and no install before first use passed");
  async function wait(job) {
    const { jobId } = job;
    while (job.state === "running") {
      job = await call("video_status", { jobId, waitSeconds: 5 });
      console.log(job.state, job.stage, job.currentScene ?? "", job.code ?? "");
    }
    assert.equal(job.state, "completed", job.code);
    return job;
  }
  const single = { videoId, revision, format: "mp4" };
  const review = await wait(await call("video_preview", single));
  assert.deepEqual(review.outputs, []);
  assert.ok(review.sampleTimes.length >= recipe.scenes.length);
  assert.deepEqual(await readdir(output), [], "a preview must not require cleanup in Task Output");
  const movie = await wait(await call("video_export", single));
  assert.notEqual(movie.jobId, review.jobId);
  assert.equal(movie.reusedScenes, recipe.scenes.length);
  assert.equal(movie.outputs.length, 1);
  assert.equal(movie.outputs[0].path.endsWith("/video.mp4"), true);
  assert.equal((await call("video_export", single)).jobId, movie.jobId);
  assert.deepEqual(await readdir(join(output, "videos")), [movie.outputs[0].path.split("/")[2]]);
  assert.deepEqual(await readdir(join(run, "task", movie.outputs[0].path, "..")), ["video.mp4"]);
  console.log("Private review and standalone export passed", join(run, "task", movie.outputs[0].path));
  const start = await call("video_export", { videoId, revision });
  assert.notEqual(start.jobId, movie.jobId);
  assert.equal((await call("video_export", { videoId, revision })).jobId, start.jobId);
  const result = await wait(start);
  const file = result.outputs.find(item => item.path.endsWith("video.mp4"));
  assert.ok(file.bytes > 1000);
  const reader = new ProjectOutputFileReader(() => output);
  const preview = await reader.readMedia("test", file.path.slice(7), undefined, {
    workItemId: context.workItemId, submissionId: "submission:demo", outputRevision: "a".repeat(64),
  });
  assert.equal(preview.mediaType, "video/mp4");
  assert.equal(preview.content.length, file.bytes);
  assert.ok(result.outputs.some(item => item.path.endsWith("captions.vtt")));
  console.log("Saved", join(run, "task", file.path), result.seconds, "seconds", file.bytes, "bytes");
  const update = await call("video_edit_scene", { videoId, revision, number: 1,
    scene: { ...recipe.scenes[0], title: "A second look" } });
  const revised = await wait(await call("video_export", { videoId, revision: update.revision }));
  assert.equal(revised.reusedScenes, recipe.scenes.length - 1);
  assert.notEqual(result.outputs[0].path, revised.outputs[0].path);
  console.log("Revised export reused", revised.reusedScenes, "unchanged scenes");
} finally {
  await client.close();
  child.kill();
}
