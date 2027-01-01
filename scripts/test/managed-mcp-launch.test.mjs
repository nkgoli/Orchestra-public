/** ADR-481, FR-TOOL-001, NFR-PRV-001: a bundled browser server runs hidden unless the human chose to show its windows. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchManagedMcp } from "../../integrations/acp/runtime-host/managed-mcp-launch.js";

const shippedManifest = JSON.parse(
  await readFile(new URL("../../app/src-tauri/mcp/launch-manifest.json", import.meta.url), "utf8"),
);

/** Start the fixture server through the real launcher and return the arguments it received. */
async function launchedArguments(root, packet) {
  const { child } = await launchManagedMcp({
    id: "bundled:playwright",
    bearerToken: "a".repeat(64),
    runtimeRoot: root,
    stateRoot: join(root, "state"),
    temporaryRoot: join(root, "temp"),
    workspaceRoot: join(root, "workspace"),
    hasWorkspaceRoot: false,
    listenTimeoutMs: 10_000,
    ...packet,
  });
  try {
    return JSON.parse(await readFile(join(root, "state", "argv.json"), "utf8"));
  } finally {
    // Windows holds the fixture's working directory until the child has actually exited.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }
}

test("the bundled Playwright launch adds --headless unless the window is shown", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-launch-window-"));
  try {
    await mkdir(join(root, "managed-mcp"), { recursive: true });
    await mkdir(join(root, "workspace"), { recursive: true });
    // Records its arguments, then listens where the launcher waits for it.
    await writeFile(join(root, "server.mjs"), `import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));
createServer().listen(Number(process.argv[3]), "127.0.0.1");
`);
    await writeFile(join(root, "managed-mcp", "launch-manifest.json"), JSON.stringify({
      schemaVersion: "orchestra.managed-mcp-launch.v1",
      inheritEnvironment: ["PATH", "SYSTEMROOT"],
      environment: {},
      servers: {
        "bundled:playwright": {
          command: "${NODE}",
          arguments: ["${ROOT}/server.mjs", "${STATE}/argv.json", "${PORT}", "--isolated"],
          hiddenArguments: ["--headless"],
          endpoint: "/mcp",
          environment: {},
        },
      },
    }));
    assert.deepEqual((await launchedArguments(root, {})).slice(1), ["--isolated", "--headless"], "hidden by default");
    assert.deepEqual((await launchedArguments(root, { showBrowserWindow: false })).slice(1), ["--isolated", "--headless"]);
    assert.deepEqual((await launchedArguments(root, { showBrowserWindow: "yes" })).slice(1), ["--isolated", "--headless"],
      "only an exact true shows the window");
    assert.deepEqual((await launchedArguments(root, { showBrowserWindow: true })).slice(1), ["--isolated"], "shown when chosen");
    for (const playwrightSettleMs of [100, 150, 500]) {
      assert.deepEqual((await launchedArguments(root, { playwrightSettleMs })).slice(1),
        ["--isolated", "--headless", "--timeout-settle", String(playwrightSettleMs)]);
    }
    assert.deepEqual((await launchedArguments(root, { showBrowserWindow: true, playwrightSettleMs: 150 })).slice(1),
      ["--isolated"], "visible browsers retain the vendor delay");
    for (const playwrightSettleMs of [99, 501, 150.5, null, "150", "--timeout-action"]) {
      await assert.rejects(launchedArguments(root, { playwrightSettleMs }), /MCP_BUNDLED_CONFIGURATION_INVALID/u);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Exercise the supervisor's actual streaming boundary. Calling launchManagedMcp directly
// would miss the private launcher's input size check.
test("a large 3D Task starts with its exact image list on a single private stream", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-launch-images-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await mkdir(join(root, "managed-mcp"));
  await mkdir(join(root, "workspace"));
  await writeFile(join(root, "server.mjs"), `
    import { createServer } from "node:net";
    import { writeFileSync } from "node:fs";
    import { createHash } from "node:crypto";
    const hash = createHash("sha256");
    for await (const part of process.stdin) hash.update(part);
    writeFileSync(process.argv[2], JSON.stringify({
      hash: hash.digest("hex"),
      stream: process.env.ORCHESTRA_SCENE_INPUTS_STDIN,
      exposed: [...process.argv, ...Object.values(process.env)].some(item => item.includes("private-image-"))
    }));
    // The readiness probe is this fixture's only client. Close even if the parent fails.
    const server = createServer(socket => { socket.end(); server.close(); });
    server.listen(Number(process.argv[3]), "127.0.0.1");
    setTimeout(() => server.close(), 5000).unref();
  `);
  const id = "bundled:3d-creation";
  await writeFile(join(root, "managed-mcp", "launch-manifest.json"), JSON.stringify({
    schemaVersion: "orchestra.managed-mcp-launch.v1",
    inheritEnvironment: ["PATH", "SYSTEMROOT"], environment: {},
    servers: { [id]: { command: "${NODE}", arguments: ["${ROOT}/server.mjs", "${STATE}/receipt.json", "${PORT}"],
      endpoint: "/mcp", environment: {} } },
  }));
  const sceneInputs = Array.from({ length: 128 }, (_, n) => ({
    assetId: "input-" + n, revision: 1, format: "png", sha256: "b".repeat(64),
    path: join(root, "workspace", "private-image-" + n, "庭".repeat(110) + ".png"),
  }));
  const packet = { id, sceneInputs, bearerToken: "a".repeat(64), runtimeRoot: root,
    stateRoot: join(root, "state"), temporaryRoot: join(root, "tmp"), workspaceRoot: join(root, "workspace"),
    hasWorkspaceRoot: true, listenTimeoutMs: 5_000 };
  const input = JSON.stringify(packet) + "\n";
  assert.ok(Buffer.byteLength(input) > 32_768);
  const launcher = fileURLToPath(new URL("../../integrations/acp/runtime-host/managed-mcp-launch.js", import.meta.url));
  const child = spawn(process.execPath, [launcher], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const closed = once(child, "close");
  try {
    const output = [];
    child.stdout.on("data", chunk => output.push(chunk));
    child.stdin.write(input);
    await closed;
    const result = JSON.parse(Buffer.concat(output).toString());
    assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
    const receipt = await readFile(join(root, "state", "receipt.json"), "utf8");
    assert.deepEqual(JSON.parse(receipt), {
      hash: createHash("sha256").update(JSON.stringify(sceneInputs)).digest("hex"), stream: "1", exposed: false,
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
  for (const unsupported of [[...sceneInputs, sceneInputs[0]], [{ ...sceneInputs[0], path: "x".repeat(260 * 1024) }]]) {
    await assert.rejects(launchManagedMcp({ ...packet, sceneInputs: unsupported }), /MCP_BUNDLED_CONFIGURATION_INVALID/u);
  }
});

test("the shipped manifest hides Playwright's browser and keeps Chrome DevTools headless", () => {
  const playwright = shippedManifest.servers["bundled:playwright"];
  assert.deepEqual(playwright.hiddenArguments, ["--headless"]);
  assert.equal(playwright.arguments.includes("--headless"), false, "showing the window must remove every headless flag");
  const devtools = shippedManifest.servers["bundled:chrome-devtools"];
  assert.equal(devtools.arguments.includes("--headless"), true);
  assert.equal(devtools.hiddenArguments, undefined, "audits never open a window");
  for (const [id, server] of Object.entries(shippedManifest.servers))
    if (id !== "bundled:playwright") assert.equal(server.hiddenArguments, undefined, `${id} has no window switch`);
});
