/** ADR-481, FR-TOOL-001, NFR-PRV-001: a bundled browser server runs hidden unless the human chose to show its windows. */
import assert from "node:assert/strict";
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
  } finally {
    await rm(root, { recursive: true, force: true });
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
