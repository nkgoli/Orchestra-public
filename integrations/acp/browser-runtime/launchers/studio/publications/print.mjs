/** Print static HTML in a private, network-disabled browser. This module never opens project files or resolves URLs. */
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";

/** Return PDF bytes or a content-free error. On cancellation tear down this job's browser and preserve the abort reason. */
export async function printPublication(html, { chrome, playwrightCore, scratch, signal }) {
  signal?.throwIfAborted();
  if (![chrome, playwrightCore, scratch].every(path => typeof path === "string" && isAbsolute(path))) {
    throw new Error("PUBLICATION_BROWSER_UNAVAILABLE");
  }
  const env = { HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch,
    TMP: scratch, TEMP: scratch, TMPDIR: scratch };
  for (const key of ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  let browser;
  const stop = () => { void browser.close().catch(() => {}); };
  try {
    const { chromium } = createRequire(import.meta.url)(playwrightCore);
    browser = await chromium.launch({ executablePath: chrome, headless: true, env, timeout: 30_000,
      args: ["--disable-background-networking", "--disable-component-update", "--disable-extensions",
        "--disable-sync", "--no-first-run", "--mute-audio"] });
    signal?.throwIfAborted();
    signal?.addEventListener("abort", stop, { once: true });
    const context = await browser.newContext({ javaScriptEnabled: false, acceptDownloads: false, offline: true, serviceWorkers: "block" });
    await context.route("**/*", route => route.abort());
    const page = await context.newPage();
    await page.emulateMedia({ media: "print" });
    await page.setContent(html, { waitUntil: "load", timeout: 20_000 });
    const bytes = await page.pdf({ preferCSSPageSize: true, printBackground: true, tagged: true, outline: true, timeout: 30_000 });
    signal?.throwIfAborted();
    if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") throw new Error();
    return bytes;
  } catch {
    signal?.throwIfAborted();
    throw new Error("PUBLICATION_PRINT_FAILED");
  } finally {
    signal?.removeEventListener("abort", stop);
    if (browser) await browser.close().catch(() => {});
  }
}
