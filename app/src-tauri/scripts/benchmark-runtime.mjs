/** Reuse a verified local Development installation for isolated checks. Never join a running project. */
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { frozenPayload, selectRuntimePayload } from "../../../scripts/p10-project-git-e2e.mjs";

const repo = resolve(import.meta.dirname, "../../..");
const check = (test, code) => {
  if (!test) throw new Error(code);
};

/** Return the SHA-256 digest for comparison to the installation receipt. */
export const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Read a bounded regular fixture file, refusing symlinks. */
export async function read(path, max = 32 * 1024 * 1024) {
  const info = await lstat(path);
  check(info.isFile() && !info.isSymbolicLink() && info.size <= max, "FIXTURE_FILE_INVALID");
  return readFile(path);
}

/** Verify helper, runtime and supervisor digests. A model-only check has no Preview dependencies. */
export async function install({ preview: withPreview = true } = {}) {
  const payload = await frozenPayload();
  const receipt = JSON.parse(await read(join(payload.protectedDataRoot, "install/development-launch.json"), 32768));
  const digest = receipt.supervisorSha256?.replace(/^sha256:/, "");
  check(
    receipt.descriptor.trustMode === "development" &&
      receipt.descriptor.helperSha256 === payload.helperDigest &&
      receipt.descriptor.agentRuntimeSha256?.replace(/^sha256:/, "") === payload.runtimeDigest &&
      /^[a-f0-9]{64}$/.test(digest),
    "DEVELOPMENT_RECEIPT_MISMATCH",
  );
  const supervisor = join(payload.protectedDataRoot, "runtime-supervisor", digest, "orchestra-runtime-supervisor.exe");
  check(sha(await read(supervisor, 256 * 1024 * 1024)) === digest, "SUPERVISOR_INTEGRITY_FAILED");
  const manifest = await read(join(repo, "app/src-tauri/resources/agent-runtime/runtime-manifest.json"));
  const build = await selectRuntimePayload(payload, { serviceRoot: repo, developmentRuntimeSha256: sha(manifest) });
  if (!withPreview) return { ...build, supervisor };
  const current = JSON.parse(await read(join(payload.protectedDataRoot, "install/current.json"), 8192));
  const preview = {};
  for (const [key, name, digest] of [
    ["PRIVATE_NODE", "orchestra-preview-node.exe", current.previewNodeSha256],
    ["RUNNER", "orchestra-runner.exe", current.runnerSha256],
  ]) {
    const file = resolve(payload.helper, "..", name);
    check(sha(await read(file, 256 * 1024 * 1024)) === digest.replace(/^sha256:/, ""), "INVALID_PREVIEW_INSTALLATION");
    preview["ORCHESTRA_" + key + "_BINARY"] = file;
    preview["ORCHESTRA_" + key + "_SHA256"] = digest;
  }
  return { ...build, supervisor, preview };
}

/** Copy the Windows variables required by subscription CLIs, excluding API keys, project state and overrides. */
export function fixtureEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(APPDATA|LOCALAPPDATA|USERPROFILE|PATH|PATHEXT|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|SYSTEMDRIVE|SYSTEMROOT|WINDIR|COMSPEC|HOME|HOMEDRIVE|HOMEPATH|USERNAME|USERDOMAIN|XDG_CONFIG_HOME|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS|LANG|LOCALAPPDATALOW|PUBLIC|COMPUTERNAME)$/i.test(
        key,
      ),
    ),
  );
}
