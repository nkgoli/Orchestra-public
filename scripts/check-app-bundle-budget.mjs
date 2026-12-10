/**
 * Enforce the gzip budget for each page's main bundle. A page is built on its own, as the desktop
 * app was when P8-44 set the ceiling, and its entry chunk is measured. A multi-page build moves code
 * the pages share into shared chunks, so measuring its entry files would let growth hide there.
 * Lazy chunks, the small chunks a page shares with its own lazy code, and aggregate download size
 * remain outside this check.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// P8-44 removes the legacy terminal renderer while preserving the established
// executable main-bundle ceiling.
export const MAIN_GZIP_BUDGET_BYTES = 113 * 1024;

/** Check every declared entry so an additional page cannot hide an oversized desktop bundle. */
export async function inspectAppBundle(
  manifest,
  {
    readAsset,
    gzipByteLength = (bytes) => gzipSync(bytes).byteLength,
  },
) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("APP_BUNDLE_MANIFEST_INVALID");
  }
  const entries = Object.entries(manifest);
  const entryRecords = entries.filter(([, record]) => record?.isEntry === true);
  if (entryRecords.length === 0) throw new Error("APP_BUNDLE_ENTRY_MISSING");
  const reports = [];
  for (const [name, record] of entryRecords) {
    const file = recordFile(record);
    const gzipBytes = gzipByteLength(await readAsset(file));
    if (!Number.isSafeInteger(gzipBytes) || gzipBytes < 0 || gzipBytes > MAIN_GZIP_BUDGET_BYTES) {
      throw new Error(`APP_MAIN_BUNDLE_BUDGET_EXCEEDED:${gzipBytes}:${MAIN_GZIP_BUDGET_BYTES}:${name}`);
    }
    reports.push({ name, file, gzipBytes });
  }
  const main = reports.find(report => report.name === "index.html") ?? reports[0];
  return {
    mainFile: main.file,
    mainGzipBytes: main.gzipBytes,
    entries: reports,
  };
}

/** Require a nonempty asset filename in the selected manifest record. */
function recordFile(record) {
  if (
    record === null ||
    typeof record !== "object" ||
    typeof record.file !== "string" ||
    record.file.length === 0
  ) {
    throw new Error("APP_BUNDLE_MANIFEST_INVALID");
  }
  return record.file;
}

/** The app's pages as `[name, path]` pairs, read from its Vite build input. */
export function pageInputs(config) {
  const input = config?.build?.rolldownOptions?.input;
  const pages = typeof input === "string" ? [["app", input]]
    : Array.isArray(input) ? input.map((path, index) => [`page${index}`, path])
      : input !== null && typeof input === "object" ? Object.entries(input) : [];
  if (pages.length === 0 || pages.some(([, path]) => typeof path !== "string" || path.length === 0)) {
    throw new Error("APP_BUNDLE_PAGES_MISSING");
  }
  return pages;
}

/** The app's build configuration narrowed to one page, written to its own folder with a manifest. */
export function singlePageConfig(config, root, [name, path], outDir) {
  return {
    ...config,
    configFile: false,
    root,
    logLevel: "error",
    build: {
      ...config.build,
      outDir,
      emptyOutDir: true,
      manifest: true,
      rolldownOptions: { ...config.build?.rolldownOptions, input: { [name]: path } },
    },
  };
}

/** Build each page on its own and measure its entry chunk against the ceiling. */
async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "app");
  const { build, loadConfigFromFile } = await import("vite");
  const load = async () => (
    await loadConfigFromFile({ command: "build", mode: "production" }, join(root, "vite.config.ts"), root)
  )?.config;
  const reports = [];
  for (const page of pageInputs(await load())) {
    const outDir = await mkdtemp(join(tmpdir(), "orchestra-bundle-budget-"));
    try {
      // A fresh configuration per page, so no plugin instance carries state between builds.
      await build(singlePageConfig(await load(), root, page, outDir));
      const manifest = JSON.parse(await readFile(join(outDir, ".vite", "manifest.json"), "utf8"));
      reports.push(...(await inspectAppBundle(manifest, { readAsset: (file) => readFile(join(outDir, file)) })).entries);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }
  console.log(
    `App bundle budget valid: ${reports.map(entry => `${entry.name} ${entry.gzipBytes}/${MAIN_GZIP_BUDGET_BYTES}`).join(", ")} gzip bytes (each page built alone).`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
