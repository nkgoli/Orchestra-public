/** Windows bindings for the private portable 3D cache. The launcher owns downloads and integrity checks. */
import { spawn } from "node:child_process";
import path from "node:path";

/** Refuse unsupported binaries or nonlocal cache and scratch paths before any installation. */
export function checkEnginePlatform(cache, scratch) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("THREE_D_WINDOWS_X64_REQUIRED");
  if (![cache, scratch, process.env.SystemRoot].every(p => typeof p === "string" && /^[a-z]:[\\/]/iu.test(p))) {
    throw new Error("THREE_D_RUNTIME_PATH_INVALID");
  }
}

/** Resolve the isolated Python interpreter inside the already verified Blender 4.5 tree. */
export function blenderPython(blender) {
  return path.join(path.dirname(blender), "4.5", "python", "bin", "python.exe");
}

/**
 * Give a renderer a private profile and a minimal executable search path, excluding project
 * plugins and provider credentials. Keep Python bytecode writes out of the verified cache.
 */
export function engineEnvironment(dir) {
  const env = {
    HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir,
    // Disabling writes alone still lets imports read pre-existing bytecode.
    PYTHONPYCACHEPREFIX: path.join(dir, "pycache"),
    PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1", PYTHONSAFEPATH: "1",
  };
  for (const key of ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (env.SYSTEMROOT) env.PATH = path.join(env.SYSTEMROOT, "System32");
  return env;
}

/**
 * Extract a verified archive into the launcher's empty private directory with the system tar.
 * Reject extraction failures and wait for the child to exit on cancellation.
 */
export async function extractEngine(name, archive, cwd, signal) {
  const root = process.env.SystemRoot;
  const system = path.join(root, "System32");
  async function unpack(...members) {
    signal.throwIfAborted();
    const ok = await new Promise(resolve => {
      const child = spawn(path.join(system, "tar.exe"), ["-xf", archive, ...members], {
        env: { SystemRoot: root, WINDIR: root, PATH: system, TEMP: cwd, TMP: cwd },
        cwd, signal, windowsHide: true, stdio: "ignore",
      });
      // Even on abort, wait until tar has closed its handles before removing the stage.
      let failed = false;
      child.on("error", () => { failed = true; });
      child.once("close", code => resolve(!failed && code === 0));
    });
    signal.throwIfAborted();
    if (!ok) throw new Error("THREE_D_EXTRACTION_FAILED");
  }
  if (name === "three") {
    await unpack("--strip-components", "1", "package/LICENSE");
    await unpack("--strip-components", "2", "package/build/three.module.js", "package/build/three.core.js");
    await unpack("--strip-components", "4", "package/examples/jsm/loaders/GLTFLoader.js",
      "package/examples/jsm/utils/BufferGeometryUtils.js", "package/examples/jsm/utils/SkeletonUtils.js");
  } else if (name === "blender") {
    await unpack("--strip-components", "1");
  } else if (name === "godot" || name === "onnx") {
    await unpack();
  } else {
    throw new Error("THREE_D_ENGINE_INVALID");
  }
}
