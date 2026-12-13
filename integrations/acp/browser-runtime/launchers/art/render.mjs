/** Rasterize the passive SVG as an image in a private offline browser. Only an export reaches Task Output. */
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { saveOutput } from "../creation-session.mjs";
import { createComfySession } from "./comfy.mjs";
import { drawArt } from "./svg.mjs";

// Evaluated as a fixed function in a blank page. The SVG is never inserted into the document.
async function rasterize({ svg, width, height, preview }) {
  const source = new Image();
  source.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await source.decode();
  if (source.naturalWidth !== width || source.naturalHeight !== height) throw new Error("ART_SIZE_INVALID");
  const canvas = document.createElement("canvas");
  if (!preview) {
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(source, 0, 0);
    return canvas.toDataURL("image/png").split(",")[1];
  }
  for (const side of [720, 480, 300]) {
    const scale = Math.min(side / Math.max(width, height), 16);
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#f4f5f7";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#e2e5ea";
    for (let y = 0; y < canvas.height; y += 12)
      for (let x = y % 24 ? 12 : 0; x < canvas.width; x += 24) ctx.fillRect(x, y, 12, 12);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL("image/jpeg", 0.84).split(",")[1];
    if (jpeg?.length <= 100 * 1024) return jpeg;
  }
  throw new Error("ART_PREVIEW_TOO_LARGE");
}

async function offlineImage({ chrome, scratch, playwrightCore }, input, signal) {
  signal.throwIfAborted();
  if (![chrome, scratch, playwrightCore].every(p => p && isAbsolute(p))) throw new Error("ART_RUNTIME_INVALID");
  const { chromium } = createRequire(import.meta.url)(playwrightCore);
  const env = { HOME: scratch, USERPROFILE: scratch, TMP: scratch, TEMP: scratch, TMPDIR: scratch,
    APPDATA: scratch, LOCALAPPDATA: scratch };
  for (const key of ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const browser = await chromium.launch({
    executablePath: chrome, env, headless: true, timeout: 30_000,
    args: ["--disable-background-networking", "--disable-component-update", "--disable-extensions",
      "--disable-sync", "--force-color-profile=srgb", "--mute-audio", "--no-first-run"],
  });
  const stop = () => { void browser.close().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
    await context.route("**/*", route => route.abort());
    const page = await context.newPage();
    return await page.evaluate(rasterize, input);
  } finally {
    signal.removeEventListener("abort", stop);
    await browser.close().catch(() => {});
  }
}

/** Render one immutable revision. Preview returns only a bounded JPEG. Saving preserves prior exports. */
export async function renderArt(options, recipe, { signal, mode, progress }) {
  const preview = mode === "preview";
  let image;
  if (recipe.ai) {
    options.localAI ??= createComfySession(options);
    image = await options.localAI(recipe.ai, { signal, mode, progress });
  }
  const sheet = drawArt(recipe, image);
  progress("rendering_art");
  const data = await offlineImage(options, { ...sheet, preview }, signal);
  signal.throwIfAborted();
  const metrics = { width: sheet.width, height: sheet.height, frames: recipe.frames ?? 1 };
  if (preview) return { ...metrics, previewJpeg: data, files: [] };
  const png = Buffer.from(data, "base64");
  if (png.length < 32 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(16) !== sheet.width ||
      png.readUInt32BE(20) !== sheet.height) throw new Error("ART_PNG_INVALID");
  progress("saving");
  const files = await saveOutput(options.outputRoot, "art", {
    "art.png": png, "art.svg": sheet.svg, "art.json": JSON.stringify(recipe),
  }, signal);
  return { ...metrics, files };
}
