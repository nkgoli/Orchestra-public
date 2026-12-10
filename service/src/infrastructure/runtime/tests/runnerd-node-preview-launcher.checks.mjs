/** Checks preview launcher protocol and stop handling with a scripted runner process. */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerdClient } from "../../../../dist/infrastructure/runner/index.js";
import { RunnerdNodePreviewLauncher } from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies session metadata and cancellation receipts; isolation claims come from the fixture, not a native sandbox test. */
export async function verifyContract() {
  /** Scripts runner readiness, running status, and cancellation output without creating a sandbox. */
  const WORKER_SOURCE = String.raw`
  import { createInterface } from "node:readline";
  const lines = createInterface({ input: process.stdin });
  let preview;
  for await (const line of lines) {
    const request = JSON.parse(line);
    if (request.command === "ping") {
      process.stdout.write(JSON.stringify({ requestId: request.requestId, ok: true, result: {
        protocolVersion: "orchestra.runnerd.v1", nativeSandboxConfigured: true
      }}) + "\n");
    } else if (request.command === "previewStart") {
      preview = request;
    } else if (request.command === "status") {
      process.stdout.write(JSON.stringify({ requestId: request.requestId, ok: true, result: {
        status: preview ? "running" : "starting"
      }}) + "\n");
    } else if (request.command === "cancel") {
      process.stdout.write(JSON.stringify({ requestId: request.requestId, ok: true, result: {
        cancelled: true
      }}) + "\n");
      process.stdout.write(JSON.stringify({ requestId: preview.requestId, ok: true, result: { outcome: {
        isolation: {
          profile: "containerStrong",
          mechanism: "windowsNativeRestrictedUser",
          evidence: ["restricted-token", "job-object", "outbound-deny"]
        },
        warnings: [],
        termination: "cancelled",
        statusCode: null,
        stdoutBase64: "",
        stderrBase64: ""
      }}}) + "\n");
    }
  }
  `;

  await assertContractCase("P5-50: runner admission creates one strongly isolated private-Node preview session", async () => {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-preview-launcher-"));
    const workerPath = join(directory, "runner-worker.mjs");
    await writeFile(workerPath, WORKER_SOURCE, "utf8");
    let sequence = 0;
    const runner = new RunnerdClient({
      binaryPath: process.execPath,
      arguments: [workerPath],
      requestIds: { nextId: () => `request-${(sequence += 1)}` },
    });
    try {
      const launcher = new RunnerdNodePreviewLauncher({ runner });
      const session = await launcher.start({
        projectId: "project:preview",
        sessionGeneration: 7,
        outputRoot: "C:\\project\\output",
        packageRoot: "C:\\project\\output\\web",
        privateNodeExecutable: "C:\\Program Files\\Orchestra\\orchestra-preview-node.exe",
        privateNodeSha256: "a".repeat(64),
        entryPoint: "C:\\project\\output\\web\\server.mjs",
        environmentProfile: "nodeWebV1",
        readinessPath: "/health",
      });

      assert.equal(session.effectiveIsolationProfile, "containerStrong");
      assert.equal(session.isolationMechanism, "windowsNativeRestrictedUser");
      assert.ok(Number.isSafeInteger(session.port));
      assert.ok(session.port > 0);

      await session.stop();
      assert.deepEqual(await session.exited, {
        reasonCode: "DELIVERY_PREVIEW_NODE_STOPPED",
      });
    } finally {
      await runner.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
