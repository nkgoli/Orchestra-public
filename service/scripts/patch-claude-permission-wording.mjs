/** Correct the pinned adapter's client-rejection wording in the packaged copy. */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ORIGINAL_HASH = "f2d2ce76f2012b6062ad565b079c2078ae4dbf9282f505876ff38313c521745b";
const ORIGINAL = '"User refused permission to run tool"';
const CORRECTED = '"Tool permission was refused by the runtime client. For local Git checks use the Orchestra git_inspect tool on the assigned checkout."';

export function patchClaudePermissionWording(source, version) {
  if (version !== "0.81.2") throw new Error("CLAUDE_PERMISSION_PATCH_VERSION_UNSUPPORTED");
  const original = source.replace(CORRECTED, ORIGINAL);
  if (createHash("sha256").update(original).digest("hex") !== ORIGINAL_HASH) {
    throw new Error("CLAUDE_PERMISSION_PATCH_SOURCE_MISMATCH");
  }
  return original.replace(ORIGINAL, CORRECTED);
}

export async function stageClaudePermissionWording(runtimeRoot) {
  const root = join(runtimeRoot, "node_modules", "@agentclientprotocol", "claude-agent-acp");
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const file = join(root, "dist", "permissions", "effects.js");
  await writeFile(file, patchClaudePermissionWording(await readFile(file, "utf8"), version), "utf8");
}
