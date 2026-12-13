/** HyperFrames' standalone browser runtime runs in the managed Chromium. Nothing is installed on startup. */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { mountLayers } from "./layers.mjs";
import { illustration, prepareMotion } from "./visuals.mjs";

// @hyperframes/core/runtime (Apache-2.0). Hash the decoded bytes of the same file in the official npm tarball.
const VERSION = "0.10.39";
const RUNTIME_URL = `https://cdn.jsdelivr.net/npm/@hyperframes/core@${VERSION}/dist/hyperframe.runtime.iife.js`;
const BYTES = 856447;
const SHA256 = "5c1d6ca1e1712352363e9a70d4561b5cf83a4d69d4c0b7a16fca30bf45edb052";
const FPS = 30;
// A composition duration rounds up and a seek rounds down. Stay just inside each boundary.
const FRAME_EPSILON = 0.0001;

function verified(bytes) {
  return bytes.length === BYTES && createHash("sha256").update(bytes).digest("hex") === SHA256;
}

async function loadRuntime(cache, signal, progress) {
  const file = path.join(cache, `hyperframes-${VERSION}.js`);
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw new Error("HYPERFRAMES_CACHE_INVALID");
    if (info.size === BYTES) {
      const bytes = await readFile(file, { signal });
      if (verified(bytes)) return bytes.toString("utf8");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  progress?.("install_hyperframes");
  const response = await fetch(RUNTIME_URL, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]), redirect: "error",
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("HYPERFRAMES_DOWNLOAD_FAILED");
  }
  const bytes = Buffer.alloc(BYTES);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > BYTES) throw new Error("HYPERFRAMES_INTEGRITY_FAILED");
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== BYTES || !verified(bytes)) throw new Error("HYPERFRAMES_INTEGRITY_FAILED");
  await mkdir(cache, { recursive: true });
  // Concurrent installers publish identical verified bytes. A partial download never becomes executable.
  const staging = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, bytes, { signal, flag: "wx" });
    signal.throwIfAborted();
    await rename(staging, file);
  } finally {
    await rm(staging, { force: true });
  }
  return bytes.toString("utf8");
}

/** Load the verified runtime on demand and constrain the browser's environment to the render workspace. */
export async function prepareHyperframes({ cache, scratch, chrome, ffmpeg, playwrightCore, signal, progress, html = true }) {
  signal.throwIfAborted();
  if (![cache, scratch, chrome, ffmpeg, playwrightCore].every(p => typeof p === "string" && path.isAbsolute(p))) {
    throw new Error("HYPERFRAMES_RUNTIME_PATH_INVALID");
  }
  const script = html ? await loadRuntime(cache, signal, progress) : undefined;
  const { chromium } = createRequire(import.meta.url)(playwrightCore);
  const env = { HOME: scratch, USERPROFILE: scratch, TMP: scratch, TEMP: scratch, TMPDIR: scratch,
    APPDATA: scratch, LOCALAPPDATA: scratch };
  for (const key of ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { scratch, chrome, ffmpeg, chromium, script, env };
}

async function* capture(context, page, frames, signal) {
  const cdp = await context.newCDPSession(page);
  for (let frame = 0; frame < frames; frame++) {
    signal.throwIfAborted();
    await page.evaluate(async ({ seconds, position }) => {
      await window.__player.renderSeek(seconds);
      window.__drawIllustration?.(position);
      window.__drawLayers?.(seconds, false);
    }, { seconds: (frame + FRAME_EPSILON) / FPS, position: frame / Math.max(1, frames - 1) });
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    yield Buffer.from(data, "base64");
  }
}

// Layer-only canvases can go straight to the encoder, preserving alpha for a Manim underlay.
async function* canvasFrames(page, frames, signal) {
  for (let i = 0; i < frames; i++) {
    signal.throwIfAborted();
    const data = await page.evaluate(seconds => window.__drawLayers(seconds, true), i / FPS);
    yield Buffer.from(data, "base64");
  }
}

async function encode(runtime, output, images, signal, underlay) {
  const encoder = spawn(runtime.ffmpeg, [
    "-nostdin", "-v", "error", "-n", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "png", "-i", "pipe:0",
    ...(underlay ? ["-i", underlay, "-filter_complex", "[1:v]fps=30,scale=1280:720,tpad=stop_mode=clone:stop_duration=1[base];[base][0:v]overlay=shortest=1"] : []),
    "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", "-threads", "4",
    "-movflags", "+faststart", "-f", "mp4", output,
  ], { env: runtime.env, cwd: runtime.scratch, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  const closed = once(encoder, "close");
  const stop = () => encoder.kill();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const [[code]] = await Promise.all([closed, pipeline(images, encoder.stdin, { signal })]);
    signal.throwIfAborted();
    if (code !== 0) throw new Error("HYPERFRAMES_ENCODE_FAILED");
  } finally {
    signal.removeEventListener("abort", stop);
    if (encoder.exitCode === null) stop();
    await closed.catch(() => {});
  }
}

/** Capture one local scene at 30 fps. Abort closes Chromium and stops encoding the private clip. */
export async function renderHyperframe(runtime, { scene, output, signal, grants, underlay }) {
  signal.throwIfAborted();
  const frames = Math.round(scene.duration * FPS);
  if (!Number.isSafeInteger(frames) || frames < 1 || frames > 60 * FPS || !path.isAbsolute(output)) {
    throw new Error("HYPERFRAMES_SCENE_INVALID");
  }
  const browser = await runtime.chromium.launch({
    executablePath: runtime.chrome, env: runtime.env, headless: true, timeout: 30_000,
    args: ["--disable-background-networking", "--disable-component-update", "--disable-extensions",
      "--disable-sync", "--force-color-profile=srgb", "--mute-audio", "--no-first-run"],
  });
  const stop = () => { void browser.close().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, acceptDownloads: false, serviceWorkers: "block",
    });
    await context.route("**/*", route => route.abort());
    const page = await context.newPage();
    if (scene.backdrop || underlay) {
      await mountLayers(page, scene, grants, signal);
      await encode(runtime, output, canvasFrames(page, frames, signal), signal, underlay);
      return;
    }
    await page.setContent(composition(scene.visual));
    await page.evaluate(typeset, {
      cover: scene.kind === "title", title: scene.title, lines: scene.lines, visual: scene.visual,
      duration: (frames - FRAME_EPSILON) / FPS,
    });
    await page.addScriptTag({ content: runtime.script });
    await page.waitForFunction(() => window.__renderReady && typeof window.__player?.renderSeek === "function",
      null, { timeout: 10_000, polling: 50 });
    const count = await page.evaluate(() => window.__clipManifest.durationInFrames);
    if (count !== frames) throw new Error("HYPERFRAMES_DURATION_INVALID");
    if (scene.visual) await page.evaluate(prepareMotion, { visual: scene.visual, motion: scene.motion });
    if (scene.layers) await mountLayers(page, scene, grants, signal);
    await encode(runtime, output, capture(context, page, count, signal), signal);
  } finally {
    signal.removeEventListener("abort", stop);
    await browser.close();
  }
}

// Executed inside Chromium before the HyperFrames runtime discovers the composition and its CSS timelines.
// Text always enters the document through textContent. No supplied markup, script or resource URL runs.
function typeset({ cover, title, lines, visual, duration }) {
  window.__HF_RENDER_CAPTURE_MODE = true;
  const main = document.querySelector("main");
  main.dataset.duration = String(duration);
  const diagram = visual === "process";
  main.className = visual ? (diagram ? "illustrated diagram" : "illustrated") : (cover ? "cover" : "detail");
  main.style.setProperty("--span", duration + "s");
  const heading = document.querySelector("h1");
  const list = document.querySelector("ol");
  heading.textContent = title;
  for (const [index, text] of lines.entries()) {
    const item = document.createElement("li");
    const marker = document.createElement("b");
    marker.textContent = cover && !visual ? "" : String(index + 1).padStart(2, "0");
    const copy = document.createElement("span");
    copy.textContent = text;
    item.style.setProperty("--delay", 0.16 + index * 0.12 + "s");
    item.append(marker, copy);
    list.appendChild(item);
  }
  // Measure actual glyphs and line breaks, including localized and unbroken text, in the target browser.
  function fit(element, largest, height) {
    for (let size = largest; size >= 16; size--) {
      element.style.fontSize = size + "px";
      if (element.offsetHeight <= height && element.scrollWidth <= element.clientWidth + 1) return;
    }
    throw new Error("HYPERFRAMES_TEXT_OVERFLOW");
  }
  if (diagram) {
    fit(heading, 74, 502);
    fit(list, lines.length <= 2 ? 44 : 36, 515);
  } else if (visual) {
    fit(heading, cover ? 82 : 71, lines.length > 2 ? 173 : 265);
    fit(list, lines.length <= 2 ? 36 : 30, 500 - heading.offsetHeight);
  } else if (cover) {
    fit(heading, 102, lines.length > 2 ? 233 : 342);
    fit(list, 36, 554 - heading.offsetHeight);
  } else {
    fit(heading, 80, 176);
    fit(list, lines.length <= 2 ? 48 : 38, 513 - heading.offsetHeight);
  }
}

// Only predefined artwork and style rules are interpolated here. Scene copy stays in typeset.
function composition(visual) {
  return `<!doctype html>
<meta charset="utf-8">
<style>
* { box-sizing:border-box; margin:0; padding:0 }
:root { --navy:#0e223a; --paper:#fbf9f0; --mint:#32d6bc; --accent:#ffce66 }
body { font-family:'Segoe UI',Arial,sans-serif; overflow:hidden }
main { width:1280px; height:720px; position:relative; overflow:hidden; display:flex; align-items:center }
.cover { background:var(--navy); color:var(--paper) }
.detail { background:var(--paper); color:var(--navy) }
article { margin:0 83px; width:1114px; position:relative; overflow-wrap:anywhere }
.cover article { width:710px }
header { width:93px; height:10px; border-radius:5px; margin-bottom:32px; background:var(--mint);
         transform-origin:left; animation:grow .64s cubic-bezier(.12,.75,.24,1) both }
.detail header { background:#067c74 }
h1 { font-weight:750; line-height:1.06; letter-spacing:-.036em; text-wrap:balance;
     animation:rise .63s cubic-bezier(.11,.64,.18,1) both }
ol { list-style:none; font-weight:500; line-height:1.19; letter-spacing:-.016em }
li { display:flex; align-items:baseline; column-gap:24px; animation:enter .51s var(--delay) cubic-bezier(.17,.75,.24,1) both }
li span { min-width:0; text-wrap:pretty }
.cover ol { color:#d1dfec }
.cover li { padding-top:13px; column-gap:16px }
.cover li:first-child { padding-top:31px }
.cover li:only-child b { display:none }
.cover b { height:9px; flex:0 0 9px; border-radius:50%; background:var(--mint); transform:translateY(-.19em) }
.detail ol { padding-top:32px }
.detail li { border-top:1px solid #cad6d2; padding:15px 0 17px }
.detail b { font:700 25px/1 Consolas,monospace; color:#057069; letter-spacing:-.04em; flex:0 0 43px }
.figure { position:absolute; width:606px; height:606px; right:-166px; top:57px;
          animation:rotate var(--span) linear both; color:var(--mint) }
.detail .figure { width:338px; height:338px; top:-242px; right:-176px; color:#0a9683 }
.orbit { transform-origin:50% 50%; animation:orbit var(--span) cubic-bezier(.23,.61,.32,.98) both }
.rule { position:absolute; bottom:0; width:100%; height:6px; background:var(--mint);
        animation:grow var(--span) linear both; transform-origin:left }
.illustrated { background:radial-gradient(ellipse at 74% 45%,#164552,#0d273a 47%,#0b1b30 78%);
               color:var(--paper); padding-bottom:108px }
.illustrated article { width:546px; margin:0 0 0 76px }
.illustrated header { width:68px; height:5px; margin-bottom:24px; background:#ecc990 }
.illustrated h1 { font-family:Georgia,'Times New Roman',serif; font-weight:500; line-height:1.08; letter-spacing:-.026em }
.illustrated ol { color:#d9eafa; line-height:1.23 }
.illustrated li { padding-top:14px; column-gap:16px }
.illustrated li:first-child { padding-top:26px }
.illustrated b { color:#72e9d5; font:700 .76em/1 Consolas,monospace; flex:none }
.illustrated li:only-child b { display:none }
.experiment { position:absolute; width:560px; height:560px; right:69px; top:34px }
.diagram article { display:grid; grid-template-columns:410px 638px; column-gap:80px;
                   align-items:center; width:1128px }
.diagram header { display:none }
.diagram li { padding:18px 0; gap:27px; align-items:center; position:relative }
.diagram li:first-child { padding-top:18px }
.diagram li:not(:last-child)::after, .diagram li:not(:first-child)::before {
  content:""; position:absolute; left:31px; height:50%; width:2px; background:#557584; z-index:-1
}
.diagram li::before { top:0 }
.diagram li::after { bottom:0 }
.diagram li.visited::before, .diagram li.current::before, .diagram li.visited::after { background:#72e9d5 }
.diagram b { display:grid; place-items:center; background:#102d40; color:#d9eafa;
             width:64px; height:64px; border:2px solid #7694a2; border-radius:50%; font-size:25px }
.diagram li.visited b { border-color:#72e9d5; color:#72e9d5 }
.diagram li.current b { border-color:#ffdc97; color:#0b2233; background:#ffdc97; box-shadow:0 0 0 9px #ffdc971a }
.diagram li.current span { color:#ffedc8 }
@keyframes rise { from { opacity:.80; transform:translateY(23px) } }
@keyframes enter { from { opacity:0; transform:translateX(-25px) } }
@keyframes rotate { from { transform:rotate(-20deg) } to { transform:rotate(38deg) } }
@keyframes orbit { from { transform:scale(.7) rotate(-38deg) } to { transform:scale(1) rotate(32deg) } }
@keyframes grow { from { transform:scaleX(0) } }
</style>
<main data-composition-id="instruction" data-start="0" data-width="1280" data-height="720" data-fps="30">
  ${visual ? illustration(visual) : `<svg class="figure" viewBox="0 0 600 600" fill="none" stroke="currentColor">
    <circle cx="300" cy="300" r="284" stroke-dasharray="2 10" stroke-width="2"/>
    <circle cx="300" cy="300" r="217" opacity=".52"/>
    <g class="orbit">
      ${Array.from({ length: 16 }, (_, i) =>
        `<ellipse cx="300" cy="300" rx="115" ry="252" transform="rotate(${i * 7} 300 300)" stroke-width="2" opacity="${.34 + .04 * i}"/>`).join("")}
      <circle cx="183" cy="117" r="16" stroke="none" fill="currentColor"/>
    </g>
    <circle cx="300" cy="300" r="65" fill="currentColor" stroke="none"/>
    <circle cx="16" cy="300" r="13" fill="var(--accent)" stroke="none"/>
  </svg>`}
  <article><header></header><h1></h1><ol></ol></article>
  <div class="rule"></div>
</main>`;
}
