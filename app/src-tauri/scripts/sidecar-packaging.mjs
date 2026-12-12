import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** esbuild emits a single CommonJS file for Node's single-executable loader.
 * Native ESM uses import.meta.url directly. Give the bundle the corresponding
 * file URL at runtime without embedding the build machine's source path.
 */
export const sidecarBundleOptions = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  define: { "import.meta.url": "orchestraSidecarModuleUrl" },
  banner: { js: '"use strict";\nconst orchestraSidecarModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
};

/** Use Windows PowerShell and the SDK to prepare only the disposable SEA input. */
export function stageSidecarNode(buildDirectory, nodeExecutable = process.execPath, options = {}) {
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  execFileSync(powershell, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
    join(import.meta.dirname, "prepare-sidecar-node.ps1"),
    "-NodeExecutable", nodeExecutable, "-BuildDirectory", buildDirectory,
  ], { windowsHide: true, stdio: options.stdio ?? "inherit", env: options.env ?? process.env });
  return join(buildDirectory, "orchestra-sidecar.exe");
}
