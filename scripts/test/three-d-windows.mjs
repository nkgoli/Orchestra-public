/** Windows end-to-end test through the packaged MCP boundary with a synthetic, local-only Task. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HttpMcpClient } from "../../service/dist/infrastructure/runtime/http-mcp-client.js";
import { seaTurtle, swimmingTurtle, samplePlaque } from "./three-d-turtle.mjs";

const studio = process.argv.includes("--studio");
const organic = studio || process.argv.includes("--organic");
const root = resolve(import.meta.dirname, "../..");
const staging = join(root, "service", ".live-evidence");
await mkdir(staging, { recursive: true });
const run = await mkdtemp(join(staging, "three-d-smoke-"));
const output = join(run, "task", "output");
const id = "bundled:3d-creation";
await mkdir(output, { recursive: true });
const packaged = process.argv.includes("--packaged");
const runtimeRoot = packaged ? join(root, "app/src-tauri/resources/agent-runtime") : run;
if (!packaged) {
  await cp(join(root, "app/src-tauri/mcp"), join(run, "managed-mcp"), { recursive: true });
  await cp(join(root, "integrations/acp/browser-runtime/launchers"), join(run, "browser-runtime/launchers"), { recursive: true });
}
const host = packaged ? join(runtimeRoot, "orchestra-runtime-host") : join(root, "integrations/acp/runtime-host");
const { launchManagedMcp } = await import(pathToFileURL(join(host, "managed-mcp-launch.js")).href);
const client = new HttpMcpClient(), bearerToken = randomBytes(32).toString("hex");
const config = { id, bearerToken, runtimeRoot, stateRoot: join(staging, "scene-" + randomBytes(8).toString("hex")),
  temporaryRoot: join(run, "scratch"), workspaceRoot: output, hasWorkspaceRoot: true };
// An explicit local reference fixture can be used to compare a previous render with the revised model.
const reference = { assetId: "tidepool", revision: 1 };
if (studio) {
  const path = resolve(process.env.ORCHESTRA_TEST_3D_REFERENCE || join(root, "app/src-tauri/icons/128x128.png"));
  const sha256 = createHash("sha256").update(await readFile(path)).digest("hex");
  config.sceneInputs = [{ ...reference, path, format: "png", sha256 }];
}
const cache = join(staging, "three-d-cache");
const inventory = async () => (await readdir(cache).catch(() => [])).sort();
const before = await inventory();
const { child, url } = await launchManagedMcp(config);

function lighthouse() {
  const objects = [];
  const add = (name, shape, position, size, color, bevel = 0, rotation = [0, 0, 0]) =>
    objects.push({ name, shape, position, size, color, bevel, rotation });
  const dark = "#20394A", red = "#D84026", ivory = "#FFF4DC", pine = "#11665A";
  const disk = (name, z, diameter, height, color, bevel = 0) =>
    add(name, "cylinder", [0, 0, z], [diameter, diameter, height], color, bevel);
  disk("Ocean", 0.19, 6.4, 0.36, "#106780", 0.08);
  disk("Lagoon", 0.38, 6.36, 0.1, "#2998A3", 0.024);
  disk("Cliff", 0.64, 3.94, 0.56, "#796354", 0.12);
  disk("Meadow", 0.935, 3.92, 0.2, "#95B759", 0.04);
  disk("Foundation", 1.15, 1.54, 0.26, dark, 0.05);
  for (let i = 0; i < 5; i++) disk("Tower " + i, 1.52 + 0.5 * i, 1.26 - 0.045 * i, 0.5, i % 2 ? red : ivory, 0.014);
  disk("Gallery", 3.83, 1.49, 0.16, dark, 0.035);
  disk("Lantern", 4.25, 0.83, 0.7, "#FFB32A", 0.05);
  for (let i = 0; i < 8; i++) {
    const a = Math.PI / 4 * i;
    add("Pillar " + i, "cylinder", [Math.cos(a) * 0.43, Math.sin(a) * 0.43, 4.25], [0.05, 0.05, 0.7], dark);
  }
  disk("Eaves", 4.61, 1.18, 0.11, dark, 0.018);
  add("Canopy", "cone", [0, 0, 4.9], [1.34, 1.34, 0.56], red, 0.025);
  add("Beacon", "sphere", [0, 0, 5.19], [0.16, 0.16, 0.16], "#FFBD35");
  add("Door", "box", [0, -0.6, 1.58], [0.32, 0.14, 0.64], dark, 0.032);
  for (let i = 0; i < 3; i++)
    add("Step " + i, "box", [0, -0.81 - i * 0.26, 1.22 - i * 0.072], [0.55, 0.28, 0.1], ivory, 0.02);
  for (const [x, y, height] of [[-1.28, -0.32, 1.1], [-1.05, 0.65, 1.4], [1.23, 0.45, 1.2], [1.45, -0.25, 0.87]]) {
    add("Trunk", "cylinder", [x, y, 1.17], [0.12, 0.12, 0.34], "#51362C");
    add("Fir", "cone", [x, y, 1.2 + height / 2], [0.74, 0.74, height], pine, 0.015);
    add("Crown", "cone", [x, y, 1.38 + height * 0.67], [0.58, 0.58, height * 0.83], "#23866A", 0.01);
  }
  for (let i = 0; i < 12; i++) {
    const a = Math.PI / 6 * i, r = 1.97 + (i % 3) * 0.18;
    add("Rocks", "icosphere", [r * Math.cos(a), r * Math.sin(a), 0.47], [0.75, 0.58, i % 2 ? 0.74 : 0.5],
      i % 2 ? "#495363" : "#737D85", 0, [0, 13, i * 30]);
  }
  add("Life ring", "torus", [0.47, -0.48, 1.58], [0.21, 0.21, 0.058], red, 0, [90, 0, 37]);
  for (const side of [-1, 1]) {
    const a = side * 0.5, x = Math.sin(a), y = -Math.cos(a);
    add("Window", "cylinder", [x * 0.58, y * 0.58, 2.52], [0.215, 0.215, 0.044], dark, 0.009, [90, 0, side * 28.65]);
    add("Brass", "torus", [x * 0.607, y * 0.607, 2.52], [0.22, 0.22, 0.036], "#FFBC4A", 0, [90, 0, side * 28.65]);
  }
  for (const [x, y] of [[1.38, -2.42], [-1.54, -2.23], [-2.43, 1.16], [1.9, 2.05]]) {
    add("Foam", "sphere", [x, y, 0.43], [0.45, 0.085, 0.045], "#E2F8F5", 0, [0, 0, 19]);
  }
  add("Buoy", "sphere", [2.6, -0.64, 0.48], [0.31, 0.31, 0.29], red);
  add("Buoy cap", "cylinder", [2.6, -0.64, 0.65], [0.095, 0.095, 0.13], ivory);
  add("Wake", "torus", [2.6, -0.64, 0.428], [0.54, 0.54, 0.034], "#C0E4DE");
  return { title: "Harbor Light", resolution: "960x540", duration: 4, ground: "#B7D3D9", objects,
    camera: { target: [0, 0, 1.97], distance: 12.8, azimuth: 27, elevation: 22, fov: 36 } };
}

try {
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  const context = { runtimeSessionId: "fixture", projectId: "test", workItemId: "task:demo", attemptId: "smoke", correlationId: "test", configurationVersion: 1 };
  const binding = { id, url, runtimeAuthorization: "Bearer " + bearerToken };
  const discovery = await client.discover(binding, context);
  const connection = { ...binding, discovery, enabled: true, revision: 1 };
  const tools = await client.request(connection, context, "tools/list", {});
  assert.equal(tools.tools.length, 8);
  const call = async (name, args, expected) => {
    const result = await client.request(connection, context, "tools/call", { name, arguments: args });
    const parsed = JSON.parse(result.content[0].text);
    assert.ok(!result.isError || parsed.jobId, parsed.code);
    if (name === "scene_status" && parsed.views && parsed.state === "completed") {
      assert.deepEqual(parsed.views, expected?.inspection
        ? ["front", "right", "back", "top", "authored", "close-up", "silhouette", "wireframe", "reference"]
        : ["front", "right", "top", "authored"]);
      assert.equal(parsed.previewJpeg, undefined);
      const picture = result.content[1];
      assert.equal(picture?.type, "image");
      assert.equal(picture.mimeType, "image/jpeg");
      const bytes = Buffer.from(picture.data, "base64");
      assert.ok(bytes.length > 1024 && bytes.length <= 384 * 1024);
      assert.ok(expected, "unexpected review job");
      await writeFile(join(run, expected.label + "-thumbnail.jpg"), bytes);
      assert.ok(parsed.reviewMetrics.triangles > 0);
      assert.equal(parsed.reviewMetrics.belowGround, expected.belowGround);
      assert.equal(parsed.reviewMetrics.clipped, expected.clipped);
      assert.ok(parsed.reviewMetrics.dimensions.every(value => value > 0));
      if (expected.auto) {
        assert.equal(parsed.refinement.before.clipped, true);
        assert.equal(parsed.revision, parsed.refinement.fromRevision + 1);
      }
      const { quality, referenceMatch } = parsed.reviewMetrics;
      if (!expected.clipped && !expected.belowGround) assert.ok(Number.isInteger(quality.score));
      if (expected.inspection) {
        assert.ok(parsed.reviewMetrics.poseSamples >= 2);
        assert.ok(Number.isInteger(referenceMatch.score) || referenceMatch.unavailable === "reference");
      } else assert.equal(referenceMatch, undefined);
      console.log("Measured model", parsed.reviewMetrics);
    } else assert.equal(result.content.length, 1);
    return parsed;
  };
  if (studio) {
    const { sceneInputs } = await call("scene_get", {});
    assert.equal(sceneInputs[0].assetId, reference.assetId);
    assert.equal(sceneInputs[0].path, undefined);
  }
  const recipe = studio ? swimmingTurtle(reference) : organic ? seaTurtle() : lighthouse();
  await writeFile(join(run, "example.json"), JSON.stringify(recipe, null, 2));
  const { sceneId, revision, canExport } = await call("scene_create", recipe);
  assert.ok(canExport);
  assert.deepEqual(await inventory(), before);
  console.log("Authenticated draft with no installs", run);
  async function wait(job, expected) {
    while (job.state === "running") {
      job = await call("scene_status", { jobId: job.jobId, waitSeconds: 8 }, expected);
      console.log(job.state, job.stage, job.code ?? "");
    }
    assert.equal(job.state, "completed", job.code);
    for (const entry of job.files) {
      const bytes = await readFile(join(run, "task", entry.path));
      assert.equal(bytes.length, entry.bytes);
      if (entry.path.endsWith("/scene.blend")) {
        // A short replacement path can leave the old Windows user folder after a NUL byte.
        const raw = bytes.toString("utf8").toLowerCase().replaceAll("\\", "/");
        for (const folder of [homedir(), run]) {
          const privatePath = folder.replaceAll("\\", "/").replace(/^[A-Za-z]:\//, "").toLowerCase();
          assert.ok(!raw.includes(privatePath), "Blender export retains a local path");
        }
      }
      assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256);
    }
    if (expected) expected.fix = job.recommendedChanges;
    if (studio && job.mode === "export") {
      assert.ok(job.performanceReport.afterBytes <= job.performanceReport.beforeBytes);
      console.log("Export metrics", job.performanceReport);
    }
    return job.files;
  }
  const preview = await wait(await call("scene_preview", { sceneId, revision }));
  assert.equal(preview.length, 1);
  assert.ok(preview[0].path.endsWith("/preview.png"));
  const title = recipe.title + " • 3D";
  const changes = { title };
  if (organic) {
    const draft = await call("scene_get", { sceneId, includePartIds: true });
    const rim = draft.scene.objects.find(part => part.name === "Shell rim");
    changes.partEdits = [{ id: rim.id, color: "#FFBE51" }];
  }
  const next = await call("scene_update", { sceneId, revision, changes });
  if (organic) {
    // Each warning must fire independently, including off-center cameras and non-square frames.
    for (const probe of [
      { label: "cropped", resolution: "720x1280", belowGround: false, clipped: true },
      { label: "buried", resolution: "960x540", belowGround: true, clipped: false },
    ]) {
      const { sceneId, revision } = await call("scene_create", {
        title: probe.label, resolution: probe.resolution,
        objects: [{ shape: "box", position: [0, 0, probe.belowGround ? 0.2 : 1] }],
        camera: probe.clipped ? { distance: 2, target: [1, 0, 1], azimuth: 0, elevation: 0 } : {},
      });
      if (studio && probe.clipped) {
        const expected = { label: "auto-fit", belowGround: false, clipped: false, auto: true };
        await wait(await call("scene_preview", { sceneId, revision, refine: true }), expected);
        const updated = await call("scene_get", { sceneId });
        assert.equal(updated.revision, revision + 1);
        assert.equal(updated.scene.camera.distance, undefined);
      } else {
        await wait(await call("scene_preview", { sceneId, revision, review: true }), probe);
        if (studio) {
          assert.ok(probe.fix);
          const fixed = await call("scene_update", { sceneId, revision, changes: probe.fix });
          await wait(await call("scene_preview", { ...fixed, review: true }),
            { label: probe.label + "-fixed", belowGround: false, clipped: false });
        }
      }
    }
    const sheet = await wait(await call("scene_preview", { ...next, review: true }),
      { label: "review", belowGround: false, clipped: false, inspection: studio });
    assert.equal(sheet.length, 1);
    assert.ok(sheet[0].path.endsWith("/review.png"));
    console.log("Review sheet", join(run, "task", sheet[0].path));
  }
  if (studio) {
    const { sceneId, revision } = await call("scene_create", samplePlaque(reference));
    const plaque = await wait(await call("scene_export", { sceneId, revision, formats: ["blend", "glb", "png"] }));
    console.log("Relief", join(run, "task", plaque.find(f => f.path.endsWith("/render.png")).path));
  }
  const full = await call("scene_export", next);
  assert.equal((await call("scene_export", next)).jobId, full.jobId);
  const files = await wait(full);
  for (const name of ["model.glb", "scene.json", "render.png", "orbit.mp4", "scene.blend", "index.html", "godot/project.godot"])
    assert.ok(files.some(entry => entry.path.endsWith("/" + name) && entry.bytes > 100), name);
  const source = files.find(file => file.path.endsWith("/scene.json"));
  const recipeBytes = await readFile(join(run, "task", source.path));
  const editable = JSON.parse(recipeBytes);
  if (organic) {
    const [edit] = changes.partEdits;
    assert.equal(editable.objects.find(part => part.id === edit.id).color, edit.color);
  }
  const mesh = await readFile(join(run, "task", source.path.replace(/scene\.json$/u, "model.glb")));
  const gltf = JSON.parse(mesh.subarray(20, 20 + mesh.readUInt32LE(12)));
  assert.deepEqual(gltf.nodes.map(node => node.extras?.orchestraId).filter(Boolean).sort(),
    editable.objects.map(part => part.id).sort());
  if (studio) {
    assert.ok(gltf.animations.some(clip => clip.name === "Swim"));
    assert.ok(gltf.skins.length && gltf.images.length && gltf.images.every(image => !image.uri));
    assert.ok(gltf.meshes.some(mesh => mesh.primitives.some(p => p.targets?.length)));
  }
  assert.ok((await call("scene_create", editable)).sceneId);
  const viewer = files.find(file => file.path.endsWith("/index.html"));
  const modules = packaged ? runtimeRoot : join(root, "integrations/acp/managed-runtime");
  const { chromium } = await import(pathToFileURL(join(modules, "node_modules/playwright-core/index.mjs")).href);
  const manifest = JSON.parse(await readFile(join(runtimeRoot, "managed-mcp/launch-manifest.json"), "utf8"));
  const browserRoot = packaged ? join(runtimeRoot, "browser-runtime") : join(root, "integrations/acp/browser-runtime/.prepared");
  const exe = manifest.servers[id].arguments.find(value => value.endsWith("/chrome.exe"));
  const executablePath = exe.replace("$" + "{ROOT}/browser-runtime", browserRoot);
  const browser = await chromium.launch({ executablePath, headless: true, args: ["--enable-unsafe-swiftshader"] });
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 540 }, offline: true });
    const errors = [];
    page.on("pageerror", error => errors.push(error.name));
    const file = join(run, "task", viewer.path);
    // Replay the same bytes under the managed Preview script policy. No external connection is needed.
    const preview = "https://preview.test/index.html";
    await page.route(preview, route => route.fulfill({
      path: file, contentType: "text/html", headers: { "Content-Security-Policy": "script-src 'self' 'unsafe-inline'" },
    }));
    for (const target of [pathToFileURL(file).href, preview]) {
      await page.goto(target);
      await page.locator("p").waitFor({ state: "detached", timeout: 15_000 });
      assert.equal(await page.title(), title);
      if (studio) assert.equal(await page.innerText("#play"), "Play motion");
      await page.click("#play");
      assert.equal(await page.getAttribute("#play", "aria-pressed"), "true");
      await page.click("#reset");
      assert.equal(await page.getAttribute("#play", "aria-pressed"), "false");
      assert.deepEqual(errors, []);
    }
    await page.screenshot({ path: join(run, "viewer.png") });
    if (studio) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.click("#play");
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(run, "phone.png") });
      assert.deepEqual(errors, []);
    }
  } finally {
    await browser.close();
  }
  console.log("Verified all", files.length, "files in", join(run, "task", files[0].path, ".."));
} finally {
  await client.close();
  child.kill();
}
