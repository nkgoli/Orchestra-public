/** File-backed diagnostic contracts for screening, record shape, retention and append recovery. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileOperationalDiagnostics } from "../../../../dist/infrastructure/diagnostics/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify validated records reach bounded segments and a failed append does not block later writes. */
export async function verifyContract() {

  /** Create a diagnostic writer in an owned temporary directory with fixed time and sequential IDs. */
  async function fixture(options = {}) {
    const root = await mkdtemp(join(tmpdir(), "orchestra-diagnostics-"));
    let id = 0;
    return {
      root,
      diagnostics: new FileOperationalDiagnostics({
        dataRoot: root,
        component: "sidecar",
        clock: { now: () => "2026-07-26T19:00:00.000Z" },
        ids: { nextId: () => `diagnostic-${++id}` },
        ...options,
      }),

      /** Remove only the temporary directory created for this diagnostic writer. */
      async close() {
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  await assertContractCase("NFR-SUP-001: writes one stable, content-free diagnostic record", async () => {
    const context = await fixture();
    try {
      const receipt = await context.diagnostics.record({
        severity: "error",
        code: "SIDECAR_START_FAILED",
        stage: "storage",
        instanceId: "instance-1",
        processId: 42,
        retryable: true,
      });
      assert.equal(receipt.diagnosticId, "diagnostic-1");
      const contents = await readFile(
        join(context.root, "logs", "sidecar.jsonl"),
        "utf8",
      );
      // ADR-069 §5: every active segment opens with a registered segment record, so the
      // diagnostic is the line after it rather than the whole file.
      const lines = contents.trim().split("\n");
      assert.equal(
        JSON.parse(lines[0]).eventCode,
        "DIAGNOSTIC_SEGMENT_OPENED",
        "the segment must announce itself first",
      );
      const record = JSON.parse(lines[1]);
      // ADR-069 §2: persisted records use the v1 schema and observedAt timestamp.
      assert.deepEqual(record, {
        schemaVersion: "orchestra.diagnostic.v1",
        severity: "error",
        code: "SIDECAR_START_FAILED",
        stage: "storage",
        instanceId: "instance-1",
        processId: 42,
        retryable: true,
        observedAt: "2026-07-26T19:00:00.000Z",
        diagnosticId: "diagnostic-1",
        component: "sidecar",
      });
      assert.doesNotMatch(contents, /token|authorization|prompt|payload|stack/i);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("ADR-028 §7: rejects messages, URLs, paths, and malformed identifiers structurally", async () => {
    const context = await fixture();
    try {
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "bad code",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "HTTP_REQUEST_FAILED",
          routeId: "https://example.test/?secret=value",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      // Unrecognized roots are refused; the next case covers recognized path classes.
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "SIDECAR_START_FAILED",
          operationId: "D:/private/plans",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "SIDECAR_START_FAILED",
          payload: "secret content",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      await assert.rejects(
        context.diagnostics.record({
          severity: "secret content",
          code: "SIDECAR_START_FAILED",
        }),
        /OPERATIONAL_DIAGNOSTIC_INVALID/,
      );
      assert.deepEqual(await readdir(context.root).catch(() => []), []);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("ADR-069 §6: a classifiable path is normalised, and the record survives", async () => {
    // ADR-069 §6: persist the path class without user or project identifiers.
    const context = await fixture();
    try {
      await context.diagnostics.record({
        severity: "error",
        code: "SIDECAR_START_FAILED",
        operationId: "C:/Users/example/secret-project",
      });
      const contents = await readFile(
        join(context.root, "logs", "sidecar.jsonl"),
        "utf8",
      );
      assert.match(contents, /"operationId":"path:userProfile"/u);
      assert.doesNotMatch(contents, /secret-project/u);
      assert.doesNotMatch(contents, /example/u);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("NFR-SUP-001: rotates before exceeding the bounded retention generations", async () => {
    const context = await fixture({ maxBytes: 512, generations: 2 });
    try {
      for (let index = 0; index < 20; index += 1) {
        await context.diagnostics.record({
          severity: "info",
          code: "HTTP_REQUEST_COMPLETED",
          requestId: `request-${index}`,
          correlationId: `correlation-${index}`,
          routeId: "/api/projects/:projectId",
          method: "GET",
          statusCode: 200,
        });
      }

      const names = (await readdir(join(context.root, "logs"))).sort();
      assert.deepEqual(names, [
        "sidecar.jsonl",
        "sidecar.jsonl.1",
        "sidecar.jsonl.2",
      ]);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("NFR-REL-003: a failed append does not poison later diagnostic writes", async () => {
    const context = await fixture();
    try {
      await writeFile(join(context.root, "logs"), "blocks directory creation");
      await assert.rejects(
        context.diagnostics.record({
          severity: "error",
          code: "SIDECAR_START_FAILED",
        }),
      );
      await rm(join(context.root, "logs"));

      const receipt = await context.diagnostics.record({
        severity: "info",
        code: "SIDECAR_START_REQUESTED",
      });

      assert.equal(receipt.diagnosticId, "diagnostic-2");
      assert.match(
        await readFile(join(context.root, "logs", "sidecar.jsonl"), "utf8"),
        /SIDECAR_START_REQUESTED/,
      );
    } finally {
      await context.close();
    }
  });
}
