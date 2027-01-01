/** Launch one packaged HTTP server inside the existing native process-tree supervisor.
 * stdin carries a single private launch packet; stdout only returns its loopback URL.
 * No upstream output, command text or paths enter operational diagnostics.
 */
import { spawn } from "node:child_process";
import { readFile, mkdir, access } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Keep the 16 KiB launch envelope. Only a Task's bounded 3D image list gets extra room.
// Paths and digests travel over a private, one-use pipe rather than a Windows environment variable.
const envelopeBytes = 16_384;
const sceneInputBytes = 256 * 1024;
function sceneManifest(config) {
  if (config.id !== "bundled:3d-creation" || !config.hasWorkspaceRoot || config.sceneInputs === undefined) return;
  if (!Array.isArray(config.sceneInputs) || config.sceneInputs.length > 128)
    throw new Error("MCP_BUNDLED_CONFIGURATION_INVALID");
  if (!config.sceneInputs.length) return;
  const json = JSON.stringify(config.sceneInputs);
  if (Buffer.byteLength(json) > sceneInputBytes) throw new Error("MCP_BUNDLED_CONFIGURATION_INVALID");
  return json;
}

/** Resolve only packaged manifest commands, start one server and return its private loopback address. */
export async function launchManagedMcp(config) {
  if (
    !config ||
    !/^[a-f0-9]{64}$/u.test(config.bearerToken ?? "") ||
    ![config.runtimeRoot, config.stateRoot, config.temporaryRoot, config.workspaceRoot].every(
      (value) => typeof value === "string" && path.isAbsolute(value),
    )
  )
    throw new Error("MCP_BUNDLED_CONFIGURATION_INVALID");
  const images = sceneManifest(config);
  const manifest = JSON.parse(
    await readFile(path.join(config.runtimeRoot, "managed-mcp", "launch-manifest.json"), "utf8"),
  );
  const descriptor = manifest.servers?.[config.id];
  if (manifest.schemaVersion !== "orchestra.managed-mcp-launch.v1" || !descriptor)
    throw new Error("MCP_BUNDLED_CONFIGURATION_INVALID");
  const settle = config.playwrightSettleMs;
  // Only the pinned headless Playwright server understands this delay. Keep its
  // action, navigation and explicit waits. Old packets retain the vendor default.
  const tuneSettle = config.id === "bundled:playwright" && config.showBrowserWindow !== true &&
    descriptor.hiddenArguments?.includes("--headless") && settle !== undefined;
  if (tuneSettle && (!Number.isSafeInteger(settle) || settle < 100 || settle > 500))
    throw new Error("MCP_BUNDLED_CONFIGURATION_INVALID");
  const reservation = createServer();
  await new Promise((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const port = reservation.address().port;
  const tokens = {
    ROOT: config.runtimeRoot,
    STATE: config.stateRoot,
    TEMP: config.temporaryRoot,
    WORKSPACE: config.workspaceRoot,
    NODE: process.execPath,
    PORT: String(port),
  };
  /** Expand the closed manifest token vocabulary; unknown placeholders are configuration errors. */
  const expand = (value) =>
    value.replaceAll(/\$\{([A-Z]+)\}/gu, (_, key) => {
      if (!(key in tokens)) throw new Error("MCP_BUNDLED_CONFIGURATION_INVALID");
      return tokens[key];
    });
  let child;
  try {
    for (const directory of [config.stateRoot, config.temporaryRoot, "app-data", "local-app-data"].map(
      (value) => (path.isAbsolute(value) ? value : path.join(config.stateRoot, value)),
    ))
      await mkdir(directory, { recursive: true });
    // A Manager/catalog-only session gets its own empty workspace, never an inferred checkout.
    await access(config.workspaceRoot);
    const executable =
      descriptor.command === "${NODE}"
        ? process.execPath
        : path.resolve(config.runtimeRoot, descriptor.command);
    const distance = path.relative(config.runtimeRoot, executable);
    if (executable !== process.execPath && (distance.startsWith("..") || path.isAbsolute(distance)))
      throw new Error("MCP_BUNDLED_CONFIGURATION_INVALID");
    await access(executable);
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => manifest.inheritEnvironment.includes(key.toUpperCase())),
    );
    const env = {
      ...inherited,
      // Wrappers consume and erase this before upstream tools can spawn children.
      ORCHESTRA_MCP_BEARER_TOKEN: config.bearerToken,
      ...(images ? { ORCHESTRA_SCENE_INPUTS_STDIN: "1" } : {}),
      ...(config.id === "bundled:video-creation" && config.hasWorkspaceRoot && config.videoInputs?.length
        ? { ORCHESTRA_REVIEWED_VIDEO_INPUTS: JSON.stringify(config.videoInputs) } : {}),
      ...Object.fromEntries(
        Object.entries({ ...manifest.environment, ...descriptor.environment }).map(([key, value]) => [
          key,
          expand(value),
        ]),
      ),
    };
    await new Promise((resolve) => reservation.close(resolve));
    child = spawn(
      executable,
      [
        ...descriptor.arguments,
        ...(config.hasWorkspaceRoot ? (descriptor.workspaceArguments ?? []) : []),
        // ADR-481: a browser server runs hidden unless the human chose to show its windows.
        ...(config.showBrowserWindow === true ? [] : (descriptor.hiddenArguments ?? [])),
        ...(tuneSettle ? ["--timeout-settle", String(settle)] : []),
      ].map(expand),
      { cwd: config.workspaceRoot, env, windowsHide: true, stdio: [images ? "pipe" : "ignore", "ignore", "ignore"] },
    );
    let failed = false;
    child.on("error", () => {
      failed = true;
    });
    child.on("exit", () => {
      failed = true;
    });
    if (images) {
      child.stdin.on("error", () => { failed = true; });
      child.stdin.end(images);
    }
    // ADR-327: the service sends its start timeout less five seconds (50 seconds by default).
    const listenTimeoutMs = Number.isSafeInteger(config.listenTimeoutMs) && config.listenTimeoutMs >= 5_000 && config.listenTimeoutMs <= 600_000
      ? config.listenTimeoutMs : 50_000;
    const deadline = Date.now() + listenTimeoutMs;
    while (!failed && Date.now() < deadline) {
      if (await listening(port)) {
        return { url: `http://127.0.0.1:${port}${descriptor.endpoint}`, child };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(failed ? "MCP_BUNDLED_PROCESS_EXITED" : "MCP_BUNDLED_START_TIMEOUT");
  } catch (error) {
    reservation.close();
    child?.kill();
    throw error;
  }
}
/** Probe TCP readiness only; the parent performs MCP initialization and tool discovery separately. */
function listening(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    /** Close each readiness probe socket whether it connects, fails or times out. */
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(200, () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("connect", () => finish(true));
  });
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  let input = "",
    started = false;
  process.stdin.setEncoding("utf8");
  // Exiting this process causes the native Job Object to terminate all descendants.
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(1));
  process.stdin.on("data", (chunk) => {
    if (started) return;
    input += chunk;
    if (Buffer.byteLength(input) > envelopeBytes + sceneInputBytes) process.exit(1);
    if (!input.includes("\n")) return;
    started = true;
    let config;
    try {
      config = JSON.parse(input.slice(0, input.indexOf("\n")));
      if (Buffer.byteLength(input) > envelopeBytes) {
        const { sceneInputs, ...envelope } = config;
        if (!sceneInputs || !sceneManifest(config) || Buffer.byteLength(JSON.stringify(envelope) + "\n") > envelopeBytes)
          process.exit(1);
      }
    } catch { process.exit(1); }
    input = "";
    void launchManagedMcp(config).then(
      ({ url, child }) => {
        child.once("exit", () => process.exit(1));
        process.stdout.write(JSON.stringify({ url }) + "\n");
      },
      (error) => {
        const reason = /^MCP_BUNDLED_[A-Z_]+$/u.test(error?.message)
          ? error.message
          : "MCP_BUNDLED_RUNTIME_UNAVAILABLE";
        process.stdout.write(JSON.stringify({ error: reason }) + "\n", () => process.exit(1));
      },
    );
  });
}
