/** Runner client protocol contracts against a Node subprocess stub; no native sandbox is launched. */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunnerdClient,
  RunnerdProtocolError,
} from "../../../../dist/infrastructure/runner/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify typed request and response handling and exclusion of command content from operational diagnostics. */
export async function verifyContract() {
  const WORKER_SOURCE = String.raw`
  import { createInterface } from "node:readline";
  const lines = createInterface({ input: process.stdin });
  const record = {
    repository: "C:\\repo",
    executionRoot: "C:\\runs",
    path: "C:\\runs\\attempt-1",
    attemptId: "attempt-1",
    branch: "agent/attempt/attempt-1",
    baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    initialHead: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  };
  for await (const line of lines) {
    const request = JSON.parse(line);
    let response;
    if (request.command === "ping") {
      response = { requestId: request.requestId, ok: true, result: {
        protocolVersion: "orchestra.runnerd.v1", nativeSandboxConfigured: false
      }};
    } else if (request.command === "allocate") {
      response = { requestId: request.requestId, ok: true, result: { record }};
    } else if (request.command === "capture") {
      response = { requestId: request.requestId, ok: true, result: { capture: {
        head: record.initialHead,
        statusPorcelainV2: "",
        diffBase64: Buffer.from("diff").toString("base64")
      }}};
    } else if (request.command === "status") {
      response = { requestId: request.requestId, ok: true, result: {
        status: "running"
      }};
    } else if (request.command === "cleanup") {
      response = { requestId: request.requestId, ok: true, result: {
        cleanup: { status: "removed" }
      }};
    } else if (request.command === "previewStart") {
      response = { requestId: request.requestId, ok: true, result: { outcome: {
        isolation: {
          profile: "containerStrong",
          mechanism: "windowsNativeRestrictedUser",
          evidence: ["tokenElevated=false"]
        },
        warnings: [],
        termination: "cancelled",
        statusCode: null,
        stdoutBase64: "",
        stderrBase64: ""
      }}};
    } else if (request.command === "run") {
      response = { requestId: request.requestId, ok: false, error: {
        code: "SANDBOX_UNAVAILABLE",
        message: "strong sandbox unavailable",
        retryable: false,
        outcomeKnown: true
      }};
    } else {
      response = { requestId: request.requestId, ok: false, error: {
        code: "INVALID_REQUEST", message: "unknown command",
        retryable: false, outcomeKnown: true
      }};
    }
    process.stdout.write(JSON.stringify(response) + "\n");
  }
  `;

  /** Launch the synthetic runner protocol worker, execute the case and close its process and temporary files. */
  async function withClient(run, diagnostics) {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-runner-client-"));
    const workerPath = join(directory, "worker.mjs");
    await writeFile(workerPath, WORKER_SOURCE, "utf8");
    let sequence = 0;
    const client = new RunnerdClient({
      binaryPath: process.execPath,
      arguments: [workerPath],
      requestIds: { nextId: () => `request-${(sequence += 1)}` },
      ...(diagnostics === undefined ? {} : { diagnostics }),
    });
    try {
      return await run(client);
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  }

  await assertContractCase("P1-38: runnerd client preserves the structured process boundary", async () => {
    await withClient(async (client) => {
      assert.deepEqual(await client.ping(), {
        protocolVersion: "orchestra.runnerd.v1",
        nativeSandboxConfigured: false,
      });
      /** Capture diagnostic metadata by value and return a deterministic diagnostic ID. */
      const record = await client.allocate({
        attemptId: "attempt-1",
        fence: 3,
        repository: "C:\\repo",
        executionRoot: "C:\\runs",
        baseSha: "a".repeat(40),
      });
      assert.equal(record.attemptId, "attempt-1");

      const captured = await client.capture({
        attemptId: "attempt-1",
        fence: 3,
        record,
      });
      assert.equal(Buffer.from(captured.diff).toString("utf8"), "diff");
      assert.equal(
        await client.status({ attemptId: "attempt-1", fence: 3 }),
        "running",
      );

      const preview = await client.startPreview({
        attemptId: "preview-1",
        fence: 1,
        packageRoot: "C:\\preview",
        privateNodeExecutable: "C:\\runtime\\node.exe",
        privateNodeSha256: "a".repeat(64),
        entryPoint: "C:\\preview\\server.mjs",
        port: 43171,
        environmentProfile: "nodeWebV1",
      });
      assert.equal(preview.isolation.profile, "containerStrong");
      assert.equal(preview.termination, "cancelled");

      await assert.rejects(
        client.run({
          attemptId: "attempt-1",
          fence: 3,
          record,
          trust: "modelGenerated",
          program: "cmd.exe",
          arguments: ["/d", "/c", "exit 0"],
        }),
        (error) => {
          assert.ok(error instanceof RunnerdProtocolError);
          assert.equal(error.code, "SANDBOX_UNAVAILABLE");
          assert.equal(error.outcomeKnown, true);
          return true;
        },
      );
      assert.deepEqual(
        await client.cleanup({ attemptId: "attempt-1", fence: 3, record }),
        { status: "removed" },
      );
    });
  });

  await assertContractCase("NFR-SUP-001: runner diagnostics carry coordinates but no command content", async () => {
    const records = [];
    await withClient(

      async (client) => {
        await client.ping();
        await assert.rejects(
          client.run({
            attemptId: "attempt-secret",
            fence: 3,
            record: {
              repository: "C:\\secret-repository",
              executionRoot: "C:\\secret-runs",
              path: "C:\\secret-runs\\attempt-secret",
              attemptId: "attempt-secret",
              branch: "agent/attempt/attempt-secret",
              baseSha: "a".repeat(40),
              initialHead: "a".repeat(40),
            },
            trust: "modelGenerated",
            program: "secret-program.exe",
            arguments: ["secret-argument"],
          }),
        );
      },
      {

        /** Capture diagnostic metadata by value and return a deterministic diagnostic ID. */
        async record(event) {
          records.push(structuredClone(event));
          return { diagnosticId: `diagnostic-${records.length}` };
        },
      },
    );
    assert.ok(
      records.some(
        (record) =>
          record.code === "RUNNER_REQUEST_FAILED" &&
          record.reasonCode === "SANDBOX_UNAVAILABLE" &&
          record.stage === "run",
      ),
    );
    assert.doesNotMatch(
      JSON.stringify(records),
      /secret-program|secret-argument|secret-repository|attempt-secret/i,
    );
  });
}
