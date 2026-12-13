/** Optional Windows x64 integration test. Uses the verified video fixture cache for real Kokoro and FFmpeg. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { launchManagedMcp } from "../../integrations/acp/runtime-host/managed-mcp-launch.js";
import { HttpMcpClient } from "../../service/dist/infrastructure/runtime/http-mcp-client.js";

test("authenticated audio session renders an English winter greeting over a synthesized chime", async () => {
  const root = resolve(import.meta.dirname, "../..");
  const staging = join(root, "service", ".live-evidence");
  await mkdir(staging, { recursive: true });
  const run = await mkdtemp(join(staging, "audio-windows-"));
  const output = join(run, "task", "output");
  await mkdir(output, { recursive: true });
  await mkdir(join(run, "managed-mcp"));
  await cp(join(root, "app/src-tauri/mcp/launch-manifest.json"), join(run, "managed-mcp/launch-manifest.json"));
  await cp(join(root, "integrations/acp/browser-runtime/launchers"), join(run, "browser-runtime/launchers"), { recursive: true });
  const id = "bundled:audio-creation", bearerToken = randomBytes(32).toString("hex");
  const stateRoot = join(staging, "video-windows", "sessions", "audio-" + randomBytes(4).toString("hex"));
  const { child, url } = await launchManagedMcp({
    id, bearerToken, runtimeRoot: run, stateRoot, temporaryRoot: join(run, "scratch"), workspaceRoot: output, hasWorkspaceRoot: true,
  });
  const client = new HttpMcpClient();
  try {
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    const context = { runtimeSessionId: "fixture", projectId: "test", workItemId: "task:demo", attemptId: "local-test",
      correlationId: "test", configurationVersion: 1 };
    const binding = { id, url, runtimeAuthorization: "Bearer " + bearerToken };
    const discovery = await client.discover(binding, context);
    const connection = { ...binding, discovery, enabled: true, revision: 1 };
    const tools = await client.request(connection, context, "tools/list", {});
    assert.equal(tools.tools.length, 7);
    async function call(name, args) {
      const result = await client.request(connection, context, "tools/call", { name, arguments: args });
      const receipt = JSON.parse(result.content[0].text);
      assert.ok(!result.isError, receipt.code);
      assert.equal(receipt.previewWav, undefined);
      if (name === "audio_status" && receipt.mode === "preview" && receipt.state === "completed") {
        assert.equal(result.content[1]?.mimeType, "audio/wav");
        const clip = Buffer.from(result.content[1].data, "base64");
        assert.equal(clip.toString("ascii", 0, 4), "RIFF");
        assert.ok(clip.length <= 100 * 1024);
      }
      return receipt;
    }
    async function wait(job) {
      while (job.state === "running") job = await call("audio_status", { jobId: job.jobId, waitSeconds: 5 });
      assert.equal(job.state, "completed", job.code);
      return job;
    }
    const recipe = { title: "Twilight", duration: 4, narration: { text: "Welcome to the winter village.", start: 0.45 },
      tracks: [{ instrument: "bell", notes: [{ midi: 74, start: 0, duration: 0.4 }] }] };
    const { audioId, revision } = await call("audio_create", recipe);
    const preview = await wait(await call("audio_preview", { audioId, revision }));
    assert.deepEqual(await readdir(output), []);
    assert.ok(preview.waveform.slice(12).some(n => n > 0.01), "speech must continue beyond the chime");
    const saved = await wait(await call("audio_export", { audioId, revision, formats: ["wav", "ogg", "midi"] }));
    assert.deepEqual(saved.waveform, preview.waveform);
    assert.equal(saved.files.length, 4);
    const load = name => readFile(join(run, "task", saved.files.find(f => f.path.endsWith("/" + name)).path));
    assert.ok((await load("audio.ogg")).includes("OpusHead"));
    assert.ok((await load("audio.wav")).includes("WAVE"));
    assert.ok((await load("melody.mid")).includes("MThd"));
    assert.deepEqual(JSON.parse(await load("audio.json")), recipe);
  } finally {
    await client.close();
    child.kill();
  }
});
