/** Checks declared preview scripts resolve to the private Node launcher without shell interpretation. */

import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PrivateNodePreviewRuntime,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies entry-point resolution and rejects shell-shaped scripts before invoking the launcher. */
export async function verifyContract() {
  await assertContractCase("P5-32: a declared script resolves to the private Node runtime without shell or npm", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-private-node-"));
    const packageRoot = join(root, "app");
    await mkdir(packageRoot);
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ scripts: { preview: "node --no-warnings server.mjs" } }),
    );
    await writeFile(join(packageRoot, "server.mjs"), "// server");
    const launches = [];
    const session = {
      port: 49152,
      effectiveIsolationProfile: "containerStrong",
      isolationMechanism: "windowsNativeRestrictedUser",
      exited: new Promise(() => undefined),

      /** Implements the unused stop port for a session with no running process. */
      async stop() {},
    };
    const runtime = new PrivateNodePreviewRuntime({
      privateNodeExecutable: join(root, "orchestra-preview-node"),
      privateNodeSha256: "a".repeat(64),
      launcher: {

        /** Records a launcher invocation so the case can verify whether script admission reached this boundary. */
        async start(input) {
          launches.push(input);
          return session;
        },
      },
    });
    try {
      assert.equal(
        await runtime.start({
          projectId: "project:one",
          sessionGeneration: 3,
          outputRoot: root,
          packageRoot,
          packageScript: "preview",
          readinessPath: "/health",
        }),
        session,
      );
      assert.equal(launches.length, 1);
      assert.equal(launches[0].entryPoint, await realpath(join(packageRoot, "server.mjs")));
      assert.equal(launches[0].environmentProfile, "nodeWebV1");
      assert.equal("command" in launches[0], false);
      assert.equal("arguments" in launches[0], false);
      assert.equal("environment" in launches[0], false);
      assert.equal("port" in launches[0], false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P5-32: shell-shaped and package-manager scripts fail before strong launch", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-private-node-deny-"));
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ scripts: { preview: "vite --host 0.0.0.0 && calc.exe" } }),
    );
    let launches = 0;
    const runtime = new PrivateNodePreviewRuntime({
      privateNodeExecutable: join(root, "orchestra-preview-node"),
      privateNodeSha256: "b".repeat(64),
      launcher: {

        /** Records a launcher invocation so the case can verify whether script admission reached this boundary. */
        async start() {
          launches += 1;
          throw new Error("unreachable");
        },
      },
    });
    try {
      await assert.rejects(
        runtime.start({
          projectId: "project:one",
          sessionGeneration: 1,
          outputRoot: root,
          packageRoot: root,
          packageScript: "preview",
          readinessPath: "/",
        }),
        /DELIVERY_PREVIEW_PACKAGE_SCRIPT_UNSUPPORTED/u,
      );
      assert.equal(launches, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
