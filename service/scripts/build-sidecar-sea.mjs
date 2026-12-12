/** Build the Windows development sidecar SEA and stage separate release-owned Node and runner executables. */

import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";

import { build } from "esbuild";
import postject from "postject";
import { sidecarBundleOptions, stageSidecarNode } from "../../app/src-tauri/scripts/sidecar-packaging.mjs";

if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error("The Phase 2 Development sidecar build requires Windows x64");
}

const serviceRoot = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(serviceRoot, "..");
const buildRoot = join(serviceRoot, ".sidecar-build");
const output = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "binaries",
  "orchestra-sidecar-x86_64-pc-windows-msvc.exe",
);
const privateNodeOutput = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "binaries",
  "orchestra-preview-node-x86_64-pc-windows-msvc.exe",
);
const runnerOutput = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "binaries",
  "orchestra-runner-x86_64-pc-windows-msvc.exe",
);
const agentNodeOutput = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "binaries",
  "orchestra-agent-node-x86_64-pc-windows-msvc.exe",
);
const bundle = join(buildRoot, "orchestra-sidecar.cjs");
const blob = join(buildRoot, "orchestra-sidecar.blob");
const config = join(buildRoot, "sea-config.json");
const checkoutWorker = join(buildRoot, "checkout-archive-worker.cjs");

await rm(buildRoot, { recursive: true, force: true });
await mkdir(buildRoot, { recursive: true });
await mkdir(dirname(output), { recursive: true });
// Development packaging inherits the release resource vocabulary, but the release trust
// files are deliberately inert there. Materialize them before expensive compilation so
// an unrelated SEA failure cannot leave Tauri's declared resource set incomplete.
const releaseTrustRoot = join(repositoryRoot, "app", "src-tauri", "resources", "release-trust");
await mkdir(releaseTrustRoot, { recursive: true });
await writeInertReleaseTrustResource(
  join(releaseTrustRoot, "installed-payload-manifest.json"),
  "{}\n",
);
await writeInertReleaseTrustResource(
  join(releaseTrustRoot, "installed-payload-manifest.json.p7"),
  "",
);
await writeInertReleaseTrustResource(join(releaseTrustRoot, "trusted-time-recovery.json"), "");
await writeInertReleaseTrustResource(join(releaseTrustRoot, "trusted-time-recovery.json.p7"), "");
// The private preview runtime is admitted by runnerd, so the runner is part of the
// release payload rather than a machine prerequisite. Build it before Tauri consumes
// externalBin; no Git, Rust, or MSVC is needed on the installed machine.
execFileSync("cargo.exe", ["build", "-p", "orchestra-runner", "--release"], {
  cwd: repositoryRoot,
  stdio: "inherit",
});
await copyFile(
  join(repositoryRoot, "target", "release", "orchestra-runner.exe"),
  runnerOutput,
);
await build({
  absWorkingDir: serviceRoot,
  // An absolute entry keeps esbuild anchored to this checkout even when npm resolves
  // the shared dependency installation from another Git worktree.
  entryPoints: [join(serviceRoot, "src", "composition", "sidecar", "main.ts")],
  outfile: bundle,
  ...sidecarBundleOptions,
});
// The optional archive worker is an embedded release-owned asset. Never resolve
// executable cleanup code from a project checkout, PATH or the user's data folder.
await build({
  absWorkingDir: serviceRoot,
  entryPoints: [join(serviceRoot, "src", "infrastructure", "runtime", "task-checkout-archive-worker.ts")],
  outfile: checkoutWorker, bundle: true, platform: "node", target: "node22", format: "cjs",
  sourcemap: false, minify: false,
});
await writeFile(
  config,
  JSON.stringify({
    main: bundle,
    output: blob,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets: { "orchestra.checkout-archive-worker.cjs": checkoutWorker },
  }),
  "utf8",
);
execFileSync(process.execPath, ["--experimental-sea-config", config], {
  stdio: "inherit",
});
const staged = stageSidecarNode(buildRoot);
await postject.inject(staged, "NODE_SEA_BLOB", await readFile(blob), {
  sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
});
await rename(staged, output);
// ADR-074/P5-32: generated Node applications never depend on PATH or a global
// installation. Package the exact build-time Node runtime as a separate release-owned
// binary; the sidecar SEA remains a different executable with an injected application.
await copyFile(process.execPath, privateNodeOutput);
// ACP agents remain a separately supervised child-process boundary. Give the
// managed host its own release-owned Node image so Preview and runtime-host
// integrity/lifecycle receipts cannot be confused (FR-RUNTIME-005/008).
await copyFile(process.execPath, agentNodeOutput);

process.stdout.write(
  `${output}\n${privateNodeOutput}\n${runnerOutput}\n${agentNodeOutput}\n`,
);

/** Replace ignored development trust resources so metadata from a previous release attempt cannot be inherited. */
async function writeInertReleaseTrustResource(path, contents) {
  // Ignored build resources can survive a previous local release attempt. Development
  // packaging must replace them, not inherit signed metadata from that attempt.
  await writeFile(path, contents);
}
