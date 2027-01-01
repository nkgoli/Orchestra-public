/**
 * ADR-366: draw design screens with the packaged Chromium. The service runs this with the agent Node
 * runtime and sends the shots on stdin. Browser state stays private, no credentials are inherited, and
 * every request outside the design view listener is blocked. Each shot comes back as one JSON line on
 * stdout: the screen's PNG, or the code of why it could not be drawn. ADR-404: an HTML design's screen
 * is a page of its own, drawn at its device's size once its fonts load, down to the cut.
 *
 * ADR-498: with `mode: "elements"` each HTML screen comes back as the elements a person can point at instead: where each sits in
 * the screen's picture, its place in the page, its tag and the words it shows. With `page`, one loopback page (the project's
 * running Preview) is drawn and mapped the same way, scripts on and every request to another origin refused.
 */

import { playtest } from "./playtest.mjs";
import { scrubEnvironment } from "./playwright.mjs";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_SHOTS = 12;
/** ADR-498: at most this many elements of one screen or page can be pointed at; later ones in the page's order are left out. */
const MAX_ELEMENTS = 400;
/** ADR-498: how long a running page may keep loading before it is drawn as it is. */
const PAGE_SETTLE_MS = 3_000;
/** A screen taller than this is cut at this height. */
const MAX_SCREEN_HEIGHT = 4096;
const BROWSER_ARGUMENTS = [
  "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-extensions",
  "--disable-sync", "--force-color-profile=srgb", "--hide-scrollbars", "--mute-audio", "--no-default-browser-check", "--no-first-run",
];

/** Select a renderer before browser launch. An isolated playtest always uses
 * software and retains its own network restrictions regardless of host load. */
export function renderingOptions(trial, environment) {
  return { ...(trial ? { chromiumSandbox: true } : {}), args: [
    ...BROWSER_ARGUMENTS,
    ...(trial || environment.ORCHESTRA_DESIGN_SOFTWARE === "1" ? ["--disable-gpu", "--use-angle=swiftshader"] : []),
    ...(trial ? ["--host-resolver-rules=MAP * ~NOTFOUND", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] : []),
  ] };
}

/** Read the shots, draw each and write one line per shot. */
export async function main() {
  const stateRoot = path.resolve(requiredArgument(2));
  const trial = process.argv[3] === "--playtest";
  const launch = renderingOptions(trial, process.env);
  const overrides = developmentOverrides(process.argv.slice(trial ? 4 : 3));
  const runtimeRoot = path.resolve(import.meta.dirname, "..", "..");
  const request = trial ? JSON.parse(await readStdin(34 * 1024 * 1024)) : parseRequest(await readStdin());
  const executablePath = overrides.executablePath ?? installedBrowser(runtimeRoot);
  const playwrightRoot = overrides.playwrightCore ?? path.join(runtimeRoot, "node_modules", "playwright-core");
  scrubEnvironment(stateRoot, runtimeRoot);
  const { chromium } = createRequire(path.join(playwrightRoot, "package.json"))("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true, ...launch });
  try {
    if (trial) {
      process.stdout.write(JSON.stringify(await playtest(browser, request)) + "\n");
      return;
    }
    const origin = new URL(request.shots[0].url).origin;
    const context = await browser.newContext({
      deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce", serviceWorkers: "block", acceptDownloads: false,
    });
    // Only the design view listener (or the one running page's own server) answers; anything else is refused.
    await context.route("**/*", (route) => (new URL(route.request().url()).origin === origin ? route.continue() : route.abort()));
    // Two static screens at most share a single Chromium process. Keep output
    // ordered and release both pages before starting the next pair. Interactive
    // previews, element mapping and model inspection always run individually.
    const draw = request.mode === "models" ? inspectModels : request.mode === "page" ? snapshot
      : request.mode === "elements" ? mapScreen : capture;
    const batch = request.pairedScreens ? 2 : 1;
    for (let i = 0; i < request.shots.length; i += batch) {
      const results = await Promise.all(request.shots.slice(i, i + batch).map(shot => draw(context, shot, request)));
      for (const result of results) process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  } finally {
    await browser.close();
  }
}

/** Draw one screen at its width and capture it, or say why not. */
async function capture(context, shot, request) {
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: shot.width, height: shot.height ?? 800 });
    await page.goto(shot.url, { waitUntil: "load", timeout: request.timeoutMs });
    await page.waitForFunction(() => document.documentElement.dataset.designReady === "true" || document.documentElement.dataset.designError !== undefined,
      undefined, { timeout: request.timeoutMs });
    const failed = await page.evaluate(() => document.documentElement.dataset.designError ?? null);
    if (failed !== null) return { screenId: shot.screenId, ok: false, code: /^DESIGN_RENDER_[A-Z_]{1,60}$/u.test(failed) ? failed : "DESIGN_RENDER_PAGE_FAILED" };
    if (await page.evaluate(() => document.documentElement.dataset.designFormat === "html")) {
      // The page is the screen: its whole length, at least the device's height, cut where any screen is cut.
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const png = await page.screenshot({ type: "png", fullPage: true, animations: "disabled", caret: "hide", timeout: request.timeoutMs,
        clip: { x: 0, y: 0, width: shot.width, height: MAX_SCREEN_HEIGHT } });
      if (png.byteLength > request.maxBytes) return { screenId: shot.screenId, ok: false, code: "DESIGN_IMAGE_TOO_LARGE" };
      return { screenId: shot.screenId, ok: true, png: png.toString("base64") };
    }
    const box = await page.locator(".design-screen").first().boundingBox();
    if (box === null) return { screenId: shot.screenId, ok: false, code: "DESIGN_RENDER_SCREEN_MISSING" };
    const png = await page.screenshot({
      type: "png", fullPage: true, animations: "disabled", caret: "hide", timeout: request.timeoutMs,
      clip: { x: box.x, y: box.y, width: Math.ceil(box.width), height: Math.min(Math.ceil(box.height), MAX_SCREEN_HEIGHT) },
    });
    if (png.byteLength > request.maxBytes) return { screenId: shot.screenId, ok: false, code: "DESIGN_IMAGE_TOO_LARGE" };
    return { screenId: shot.screenId, ok: true, png: png.toString("base64") };
  } catch {
    return { screenId: shot.screenId, ok: false, code: "DESIGN_RENDER_CAPTURE_FAILED" };
  } finally {
    await page.close().catch(() => undefined);
  }
}

/**
 * ADR-498: an HTML screen's elements, in the same coordinates as its picture: the page is the screen, drawn from its top-left corner.
 * A block design's screen has no element places an agent can edit, so it is refused.
 */
async function mapScreen(context, shot, request) {
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: shot.width, height: shot.height ?? 800 });
    await page.goto(shot.url, { waitUntil: "load", timeout: request.timeoutMs });
    await page.waitForFunction(() => document.documentElement.dataset.designReady === "true" || document.documentElement.dataset.designError !== undefined,
      undefined, { timeout: request.timeoutMs });
    if (await page.evaluate(() => document.documentElement.dataset.designError ?? null) !== null) {
      return { screenId: shot.screenId, ok: false, code: "DESIGN_RENDER_PAGE_FAILED" };
    }
    if (!await page.evaluate(() => document.documentElement.dataset.designFormat === "html")) {
      return { screenId: shot.screenId, ok: false, code: "DESIGN_ELEMENTS_UNSUPPORTED" };
    }
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const mapped = await page.evaluate(pointableElements, { maxElements: MAX_ELEMENTS, maxHeight: MAX_SCREEN_HEIGHT });
    return { screenId: shot.screenId, ok: true, ...mapped };
  } catch {
    return { screenId: shot.screenId, ok: false, code: "DESIGN_RENDER_CAPTURE_FAILED" };
  } finally {
    await page.close().catch(() => undefined);
  }
}

/** The page owns its Three objects and shaders. Observe the game's normal render in the isolated
 * browser, then frame named geometry with its own material. Only inert contact sheets leave the page. */
function observeModels() {
  const hook = new EventTarget();
  window.__THREE_DEVTOOLS__ = hook;
  window.__orchestraScenes = new Map();
  hook.addEventListener("observe", ({ detail: renderer }) => {
    if (!renderer?.isWebGLRenderer) return;
    const draw = renderer.render.bind(renderer);
    renderer.render = (scene, camera) => {
      const result = draw(scene, camera);
      if (scene?.isScene && camera?.isCamera && window.__orchestraScenes.size < 32)
        window.__orchestraScenes.set(scene, { renderer, scene, camera, draw });
      return result;
    };
  });
}

/** Run in the disposable context after initialization. Keep the original instance attributes and
 * shader uniforms, but replace world transforms with an evenly spaced inspection grid. */
function modelSheets() {
  const models = [];
  const owners = new Map();
  for (const state of window.__orchestraScenes.values()) state.scene.traverse(node => {
    if (!node.isMesh || !node.name || !node.geometry?.attributes.position || node.isSkinnedMesh ||
        !node.material || node.userData?.gltfExtensions || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(node.name)) return;
    if (node.isInstancedMesh || node.userData?.orchestraReview === true) {
      owners.set(node, state);
      models.push(node);
    }
  });
  // Animated instances and author-tagged features take precedence over repeated scenery.
  const priority = mesh => (mesh.userData?.orchestraReview === true ? 4 : 0) +
    (mesh.instanceMatrix?.usage === 35048 ? 2 : 0) + Number(!!mesh.material.isShaderMaterial);
  models.sort((a, b) => priority(b) - priority(a));
  const sheets = [];
  for (const mesh of models.slice(0, 24)) {
    if (sheets.length >= 12) break;
    try {
      const { renderer, scene, camera, draw } = owners.get(mesh);
      renderer.setPixelRatio(1);
      renderer.setSize(640, 400, false);
      renderer.setClearColor(0x6a878b, 1);
      renderer.setRenderTarget(null);
      const count = mesh.isInstancedMesh ? mesh.count : 1;
      if (!count || count > 100000 || sheets.some(sheet => sheet.name === mesh.name)) continue;
      const stage = new scene.constructor();
      stage.environment = scene.environment;
      scene.traverseVisible(node => { if (node.isLight) stage.add(node.clone(false)); });
      const copy = mesh.clone(false);
      copy.matrixAutoUpdate = true;
      copy.position.set(0, 0, 0);
      copy.rotation.set(0, 0, 0);
      copy.scale.setScalar(1);
      copy.visible = true;
      copy.frustumCulled = false;
      stage.add(copy);
      const shown = Math.min(count, 15);
      const cols = Math.min(shown, Math.ceil(Math.sqrt(shown * 1.5)));
      const rows = Math.ceil(shown / cols);
      const geo = copy.geometry;
      geo.computeBoundingBox();
      const size = geo.boundingBox.getSize(camera.position.clone());
      const center = geo.boundingBox.getCenter(camera.position.clone());
      const step = Math.max(size.x, size.y, size.z) * 1.12;
      if (!Number.isFinite(step) || step <= 0) continue;
      if (copy.isInstancedMesh) {
        copy.count = shown;
        for (let i = 0; i < shown; i++) {
          const matrix = copy.matrix.clone().makeTranslation(
            (i % cols - (cols - 1) / 2) * step - center.x, -center.y,
            (Math.floor(i / cols) - (rows - 1) / 2) * step - center.z);
          copy.setMatrixAt(i, matrix);
        }
        copy.instanceMatrix.needsUpdate = true;
      } else copy.position.copy(center).negate();
      const eye = camera.clone(false);
      const half = Math.max(rows, cols / 1.6) * step * 0.56;
      const sheet = document.createElement("canvas");
      sheet.width = 640;
      sheet.height = 1200;
      const ctx = sheet.getContext("2d");
      for (const [index, pitch] of [Math.PI / 2 - 0.001, Math.PI / 4, 0.12].entries()) {
        // Stagger rows vertically as the camera lowers so side profiles never overlap.
        if (copy.isInstancedMesh && rows > 1) {
          for (let i = 0; i < shown; i++) {
            const offset = (Math.floor(i / cols) - (rows - 1) / 2) * step;
            copy.instanceMatrix.array[i * 16 + 13] = -center.y - offset * Math.cos(pitch);
            copy.instanceMatrix.array[i * 16 + 14] = -center.z + offset * Math.sin(pitch);
          }
          copy.instanceMatrix.needsUpdate = true;
        }
        eye.position.set(0, Math.sin(pitch) * half * 6, Math.cos(pitch) * half * 6);
        eye.lookAt(0, 0, 0);
        eye.projectionMatrix.makeOrthographic(-1.6 * half, 1.6 * half, half, -half, half * 0.01, half * 15);
        eye.projectionMatrixInverse.copy(eye.projectionMatrix).invert();
        draw(stage, eye);
        ctx.drawImage(renderer.domElement, 0, index * 400, 640, 400);
      }
      sheets.push({ name: mesh.name, count, png: sheet.toDataURL("image/png").split(",")[1] });
    } catch { /* An unsupported material must not hide the other models. */ }
  }
  return sheets;
}

/** Inspect only a sealed local game. No session headers, service connection or project file paths enter this browser. */
async function inspectModels(context, shot, request) {
  const page = await context.newPage();
  try {
    await context.routeWebSocket("**/*", socket => socket.close());
    await page.setViewportSize({ width: shot.width, height: shot.height });
    await page.addInitScript(observeModels);
    await page.goto(shot.url, { waitUntil: "load", timeout: request.timeoutMs });
    await page.waitForLoadState("networkidle", { timeout: PAGE_SETTLE_MS }).catch(() => undefined);
    await page.waitForFunction(() => !!window.__orchestraScenes?.size, undefined, { timeout: PAGE_SETTLE_MS }).catch(() => undefined);
    const models = await page.evaluate(modelSheets);
    if (!Array.isArray(models) || models.length > 12 || JSON.stringify(models).length > Math.ceil(request.maxBytes / 3) * 4 + 4096)
      throw new Error("DESIGN_IMAGE_TOO_LARGE");
    return { ok: true, models };
  } catch {
    return { ok: false, code: "DESIGN_RENDER_CAPTURE_FAILED" };
  } finally { await page.close().catch(() => undefined); }
}

/** ADR-498: one running page drawn as it is and mapped: its picture and the elements a person can point at in it. */
async function snapshot(context, shot, request) {
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: shot.width, height: shot.height ?? 800 });
    await page.goto(shot.url, { waitUntil: "load", timeout: request.timeoutMs });
    await page.waitForLoadState("networkidle", { timeout: PAGE_SETTLE_MS }).catch(() => undefined);
    await page.evaluate(() => document.fonts.ready.then(() => undefined)).catch(() => undefined);
    const mapped = await page.evaluate(pointableElements, { maxElements: MAX_ELEMENTS, maxHeight: MAX_SCREEN_HEIGHT });
    const png = await page.screenshot({ type: "png", fullPage: true, animations: "disabled", caret: "hide", timeout: request.timeoutMs,
      clip: { x: 0, y: 0, width: shot.width, height: mapped.height } });
    if (png.byteLength > request.maxBytes) return { screenId: shot.screenId, ok: false, code: "DESIGN_IMAGE_TOO_LARGE" };
    const path = new URL(page.url()).pathname;
    return { screenId: shot.screenId, ok: true, png: png.toString("base64"), path: path.length <= 512 ? path : "/", ...mapped };
  } catch {
    return { screenId: shot.screenId, ok: false, code: "DESIGN_RENDER_CAPTURE_FAILED" };
  } finally {
    await page.close().catch(() => undefined);
  }
}

/**
 * ADR-498, run inside the page: the elements a person can point at, in page order. Each has its place as a path of tags from the body
 * (a tag repeated among its siblings carries its position), its tag, up to 120 characters of the words it shows, its label, and its
 * box in the page's own pixels. Hidden, tiny and purely structural elements, and the parts of a drawing, are left out.
 */
function pointableElements({ maxElements, maxHeight }) {
  const KEEP = new Set(["a", "button", "input", "select", "textarea", "img", "svg", "picture", "video", "canvas", "h1", "h2", "h3", "h4", "h5", "h6",
    "p", "li", "ul", "ol", "dl", "nav", "header", "footer", "main", "section", "article", "aside", "form", "label", "figure", "figcaption",
    "table", "thead", "tbody", "tr", "td", "th", "blockquote", "pre", "code", "summary", "details", "dialog", "span", "div", "small", "strong", "em", "hr"]);
  const SPARSE = new Set(["span", "div", "small", "strong", "em"]);
  const words = (value, limit = 120) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, limit) : "");
  const step = (element) => {
    const tag = element.tagName.toLowerCase();
    const same = element.parentElement === null ? [element] : [...element.parentElement.children].filter((child) => child.tagName === element.tagName);
    return same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(element) + 1})` : tag;
  };
  const pathOf = (element) => {
    const parts = [];
    for (let node = element; node !== null && node !== document.body && node !== document.documentElement; node = node.parentElement) parts.unshift(step(node));
    return parts.join(" > ");
  };
  const ownText = (element) => [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim().length > 0);
  const height = Math.min(maxHeight, Math.max(document.documentElement.scrollHeight, document.body.scrollHeight, window.innerHeight));
  const elements = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
  for (let element = walker.nextNode(); element !== null && elements.length < maxElements; element = walker.nextNode()) {
    const tag = element.tagName.toLowerCase();
    if (!KEEP.has(tag) || element.closest("svg") !== element && element.closest("svg") !== null) continue;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
    const rect = element.getBoundingClientRect();
    const box = { x: Math.round(rect.left + window.scrollX), y: Math.round(rect.top + window.scrollY), width: Math.round(rect.width), height: Math.round(rect.height) };
    if (box.width < 4 || box.height < 4 || box.y >= height || box.x >= window.innerWidth || box.x + box.width <= 0 || box.y + box.height <= 0) continue;
    const label = words(element.getAttribute("aria-label") ?? element.getAttribute("alt") ?? element.getAttribute("title") ?? element.getAttribute("placeholder") ?? "");
    if (SPARSE.has(tag) && !ownText(element) && label === "" && !element.hasAttribute("role") && !element.hasAttribute("data-picture")) continue;
    const path = pathOf(element);
    if (path.length === 0 || path.length > 400) continue;
    const text = ["input", "select", "textarea", "img", "svg", "canvas", "video", "hr"].includes(tag) ? "" : words(element.innerText);
    elements.push({ path, tag, ...(text === "" ? {} : { text }), ...(label === "" ? {} : { label }), box });
  }
  return { width: window.innerWidth, height, elements };
}

/** The packaged Chromium the installed browser runtime names, inside the runtime root. */
function installedBrowser(runtimeRoot) {
  const manifest = JSON.parse(readFileSync(path.join(runtimeRoot, "browser-runtime", "installed-browser-runtime.json"), "utf8"));
  const executable = manifest?.browser?.executable;
  if (typeof executable !== "string" || executable.length === 0 || path.isAbsolute(executable)) throw new Error("DESIGN_RENDER_BROWSER_UNAVAILABLE");
  const resolved = path.resolve(runtimeRoot, executable);
  if (!resolved.startsWith(`${runtimeRoot}${path.sep}`)) throw new Error("DESIGN_RENDER_BROWSER_UNAVAILABLE");
  return resolved;
}

/** Development only: an absolute Chromium executable and Playwright core folder outside a prepared runtime. */
function developmentOverrides(argumentsList) {
  const overrides = {};
  for (let index = 0; index < argumentsList.length; index += 2) {
    const [flag, value] = [argumentsList[index], argumentsList[index + 1]];
    if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0")) throw new Error("DESIGN_RENDER_ARGUMENT_INVALID");
    if (flag === "--executable-path") overrides.executablePath = value;
    else if (flag === "--playwright-core") overrides.playwrightCore = value;
    else throw new Error("DESIGN_RENDER_ARGUMENT_INVALID");
  }
  return overrides;
}

/** The shots, each a loopback design view URL and a width, with the time and size each may take. ADR-498: and what to return. */
function parseRequest(text) {
  const value = JSON.parse(text);
  const shots = value?.shots;
  const mode = value?.mode ?? "images";
  if (!["images", "elements", "page", "models"].includes(mode) || (["page", "models"].includes(mode) && shots?.length !== 1)) throw new Error("DESIGN_RENDER_REQUEST_INVALID");
  if (!Array.isArray(shots) || shots.length === 0 || shots.length > MAX_SHOTS ||
    !Number.isSafeInteger(value.timeoutMs) || value.timeoutMs < 1000 || value.timeoutMs > 600_000 ||
    !Number.isSafeInteger(value.maxBytes) || value.maxBytes < 1024 || value.maxBytes > 128 * 1024 * 1024) throw new Error("DESIGN_RENDER_REQUEST_INVALID");
  const origins = new Set();
  for (const shot of shots) {
    const url = typeof shot?.url === "string" ? new URL(shot.url) : undefined;
    if (url === undefined || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || typeof shot.screenId !== "string" || shot.screenId.length === 0 ||
      shot.screenId.length > 80 || !Number.isSafeInteger(shot.width) || shot.width < 200 || shot.width > 4096 ||
      (shot.height !== undefined && (!Number.isSafeInteger(shot.height) || shot.height < 200 || shot.height > MAX_SCREEN_HEIGHT))) {
      throw new Error("DESIGN_RENDER_REQUEST_INVALID");
    }
    origins.add(url.origin);
  }
  if (origins.size !== 1) throw new Error("DESIGN_RENDER_REQUEST_INVALID");
  const pairedScreens = mode === "images" && value.pairedScreens === true && shots.every(shot => shot.height !== undefined);
  return { mode, shots, pairedScreens, timeoutMs: value.timeoutMs, maxBytes: value.maxBytes };
}

/** Standard input, bounded. */
async function readStdin(limit = MAX_REQUEST_BYTES) {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > limit) throw new Error("DESIGN_RENDER_REQUEST_INVALID");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Reject missing or NUL-bearing launch coordinates before path resolution. */
function requiredArgument(index) {
  const value = process.argv[index];
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) throw new Error("DESIGN_RENDER_ARGUMENT_MISSING");
  return value;
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main().catch(() => { process.exitCode = 1; });
}
