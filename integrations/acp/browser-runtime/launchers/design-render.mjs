/**
 * ADR-366: draw design screens with the packaged Chromium. The service runs this with the agent Node
 * runtime and sends the shots on stdin. Browser state stays private, no credentials are inherited, and
 * every request outside the design view listener is blocked. Each shot comes back as one JSON line on
 * stdout: the screen's PNG, or the code of why it could not be drawn. ADR-404: an HTML design's screen
 * is a page of its own, drawn at its device's size once its fonts load, down to the cut.
 */

import { scrubEnvironment } from "./playwright.mjs";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_SHOTS = 12;
/** A screen taller than this is cut at this height. */
const MAX_SCREEN_HEIGHT = 4096;
const BROWSER_ARGUMENTS = [
  "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-extensions",
  "--disable-sync", "--force-color-profile=srgb", "--hide-scrollbars", "--mute-audio", "--no-default-browser-check", "--no-first-run",
];

/** Read the shots, draw each and write one line per shot. */
export async function main() {
  const stateRoot = path.resolve(requiredArgument(2));
  const overrides = developmentOverrides(process.argv.slice(3));
  const runtimeRoot = path.resolve(import.meta.dirname, "..", "..");
  const request = parseRequest(await readStdin());
  const executablePath = overrides.executablePath ?? installedBrowser(runtimeRoot);
  const playwrightRoot = overrides.playwrightCore ?? path.join(runtimeRoot, "node_modules", "playwright-core");
  scrubEnvironment(stateRoot, runtimeRoot);
  const { chromium } = createRequire(path.join(playwrightRoot, "package.json"))("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true, args: BROWSER_ARGUMENTS });
  try {
    const origin = new URL(request.shots[0].url).origin;
    const context = await browser.newContext({
      deviceScaleFactor: 1, colorScheme: "light", reducedMotion: "reduce", serviceWorkers: "block", acceptDownloads: false,
    });
    // Only the design view listener answers; anything else the page might ask for is refused.
    await context.route("**/*", (route) => (new URL(route.request().url()).origin === origin ? route.continue() : route.abort()));
    for (const shot of request.shots) process.stdout.write(`${JSON.stringify(await capture(context, shot, request))}\n`);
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

/** The shots, each a loopback design view URL and a width, with the time and size each may take. */
function parseRequest(text) {
  const value = JSON.parse(text);
  const shots = value?.shots;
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
  return { shots, timeoutMs: value.timeoutMs, maxBytes: value.maxBytes };
}

/** Standard input, bounded. */
async function readStdin() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > MAX_REQUEST_BYTES) throw new Error("DESIGN_RENDER_REQUEST_INVALID");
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
