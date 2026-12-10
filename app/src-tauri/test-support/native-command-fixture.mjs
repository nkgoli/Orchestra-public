/** FR-RUNTIME-004/NFR-SEC-001: self-contained native command ownership for tests, without a GUI build or hidden setup. */
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const manifest = fileURLToPath(new URL("./native-command-supervisor/Cargo.toml", import.meta.url));
const target = join(repository, "target", "test-native-supervisor");

/** Keep non-Windows process groups and explicit native owners unchanged; otherwise build only the tiny test owner. */
export function prepareNativeCommandTestSupervisor({ platform = process.platform, environment = process.env,
  run = spawnSync, inspect = lstatSync } = {}) {
  if (platform !== "win32") return undefined;
  const configured = environment.ORCHESTRA_ACP_PROCESS_SUPERVISOR;
  if (configured) {
    if (!isAbsolute(configured) || !inspect(configured).isFile()) throw new Error("NATIVE_COMMAND_TEST_SUPERVISOR_INVALID");
    return configured;
  }
  // Cargo reuses its input fingerprints on an unchanged fixture. --locked pins the normal clean-CI dependency fetch;
  // CARGO_NET_OFFLINE, when explicitly set by the caller, retains its ordinary Cargo meaning.
  const build = run("cargo", ["build", "--locked", "--manifest-path", manifest, "--target-dir", target], {
    cwd: repository, env: environment, encoding: "utf8", windowsHide: true, timeout: 120_000, maxBuffer: 256 * 1024,
  });
  if (build.error || build.status !== 0) throw new Error("NATIVE_COMMAND_TEST_SUPERVISOR_BUILD_FAILED", {
    cause: { status: build.status, signal: build.signal, reasonCode: build.error?.code },
  });
  const executable = resolve(target, "debug", "orchestra-test-command-supervisor.exe");
  if (!inspect(executable).isFile()) throw new Error("NATIVE_COMMAND_TEST_SUPERVISOR_MISSING");
  return executable;
}
