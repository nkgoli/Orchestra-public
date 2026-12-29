/** Stage maintained native runtime hooks beside their platform-neutral plugin entry, before hashing runtime packs. */
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

/** Include the native hook's maintained bytes in the preparation-cache digest. */
export function nativeRuntimeHookSources(repositoryRoot) {
  return ["managed-command-process.mjs", "managed-command-entry.mjs", "prepare-muse-sandbox.mjs"]
    .map(file => join(repositoryRoot, "app", "src-tauri", "scripts", file));
}

/** The packaged bridge loads a sibling instead of referring back to the checkout. */
export const stagedCommandBridge = '/** Load the release-owned command process owner. */\nexport { startManagedCommand } from "./managed-command-process.mjs";\n';

/** Relocate only maintained modules into the release-owned host; installed plugins never read the repository. */
export async function stageNativeRuntimeHooks(repositoryRoot, runtimeRoot) {
  const host = join(runtimeRoot, "orchestra-runtime-host");
  await mkdir(host, { recursive: true });
  for (const source of nativeRuntimeHookSources(repositoryRoot)) await copyFile(source, join(host, basename(source)));
  await writeFile(join(host, "managed-command-process.js"),
    stagedCommandBridge, "utf8");
}
