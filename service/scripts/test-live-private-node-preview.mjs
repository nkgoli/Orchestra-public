/** Opt-in live check of private Node Preview using externally provisioned Windows sandbox controls and disposable output. */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DeliveryPreviewSupervisor,
  PrivateNodePreviewRuntime,
  RunnerdClient,
  RunnerdNodePreviewLauncher,
} from "../dist/infrastructure/index.js";

for (const name of [
  "ORCHESTRA_RUNNER_BINARY",
  "ORCHESTRA_PRIVATE_NODE_BINARY",
  "ORCHESTRA_PRIVATE_NODE_SHA256",
  "ORCHESTRA_RUNNER_SANDBOX_ACCOUNT",
  "ORCHESTRA_RUNNER_SANDBOX_DOMAIN",
  "ORCHESTRA_RUNNER_SANDBOX_PASSWORD",
  "ORCHESTRA_RUNNER_SANDBOX_FIREWALL_RULE",
]) {
  if (!process.env[name]) throw new Error(`P5_50_LIVE_MISSING_${name}`);
}

const outputRoot = await mkdtemp(join(tmpdir(), "orchestra-p5-50-preview-"));
let requestSequence = 0;
const diagnostics = [];
const runner = new RunnerdClient({
  binaryPath: process.env.ORCHESTRA_RUNNER_BINARY,
  requestIds: { nextId: () => `p5-50-${(requestSequence += 1)}` },
  sandboxIdentity: {
    account: process.env.ORCHESTRA_RUNNER_SANDBOX_ACCOUNT,
    domain: process.env.ORCHESTRA_RUNNER_SANDBOX_DOMAIN,
    password: process.env.ORCHESTRA_RUNNER_SANDBOX_PASSWORD,
    firewallRule: process.env.ORCHESTRA_RUNNER_SANDBOX_FIREWALL_RULE,
  },
  diagnostics: {

    /** Retain a cloned diagnostic event in the test recorder and return a synthetic diagnostic ID. */
    async record(event) {
      diagnostics.push(structuredClone(event));
      return { diagnosticId: `diagnostic-p5-50-${diagnostics.length}` };
    },
  },
});
const supervisor = new DeliveryPreviewSupervisor({
  rootFor: () => outputRoot,
  nodeRuntime: new PrivateNodePreviewRuntime({
    privateNodeExecutable: process.env.ORCHESTRA_PRIVATE_NODE_BINARY,
    privateNodeSha256: process.env.ORCHESTRA_PRIVATE_NODE_SHA256,
    launcher: new RunnerdNodePreviewLauncher({ runner }),
  }),
  diagnostics: {

    /** Retain a cloned diagnostic event in the test recorder and return a synthetic diagnostic ID. */
    async record(event) {
      diagnostics.push(structuredClone(event));
      return { diagnosticId: `diagnostic-p5-50-${diagnostics.length}` };
    },
  },
});

try {
  await writeFile(
    join(outputRoot, "package.json"),
    JSON.stringify({ scripts: { preview: "node server.mjs" } }),
    "utf8",
  );
  await writeFile(
    join(outputRoot, "server.mjs"),
    `import { createServer } from "node:http";
const host = process.env.HOST;
const port = Number(process.env.PORT);
if (host !== "127.0.0.1" || !Number.isInteger(port) || port <= 0) process.exit(12);
createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  response.end(request.url === "/health" ? "ready" : "private-node-preview-ok");
}).listen(port, host);`,
    "utf8",
  );

  const projection = await supervisor.publishNodeWeb(
    "p5-50-live",
    {
      kind: "nodeWeb",
      packageRoot: ".",
      packageScript: "preview",
      initialRoute: "/",
      readinessPath: "/health",
      expectedStatusClass: 2,
    },
    outputRoot,
  );
  assert.equal(projection.state, "ready", JSON.stringify(projection));
  assert.equal(
    projection.descriptor?.effectiveIsolationProfile,
    "containerStrong",
  );
  assert.equal(
    projection.descriptor?.isolationMechanism,
    "windowsNativeRestrictedUser",
  );
  const response = await fetch(projection.url);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "private-node-preview-ok");
  const stopped = await supervisor.stop("p5-50-live");
  assert.equal(stopped.state, "stopped");
  assert.ok(
    diagnostics.some((event) => event.code === "RUNNER_REQUEST_DISPATCHED"),
  );
  assert.doesNotMatch(JSON.stringify(diagnostics), /server\.mjs|private-node-preview-ok/u);
  process.stdout.write(
    `${JSON.stringify({
      state: projection.state,
      isolation: projection.descriptor?.effectiveIsolationProfile,
      mechanism: projection.descriptor?.isolationMechanism,
      diagnosticEvents: diagnostics.length,
    })}\n`,
  );
} finally {
  await supervisor.close().catch(() => undefined);
  await runner.close().catch(() => undefined);
  await rm(outputRoot, { recursive: true, force: true });
}
