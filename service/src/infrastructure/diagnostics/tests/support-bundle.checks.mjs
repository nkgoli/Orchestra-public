/** Support bundle contracts for confirmed selections, bounded causation links and safe exports. */

import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { SupportBundleBuilder } from "../../../../dist/infrastructure/diagnostics/support-bundle.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify preview-to-build binding, omission accounting and refusal of changed or oversized selections. */
export async function verifyContract() {

  /** Build a projected diagnostic with independently overridable stored fields. */
  const record = (diagnosticId, overrides = {}) => {
    const fields = {
      schemaVersion: "orchestra.diagnostic.v1",
      component: "sidecar",
      severity: "error",
      code: "SERVICE_OPERATION_FAILED",
      observedAt: "2026-08-30T12:00:00.000Z",
      diagnosticId,
      traceId: "trace-1",
      ...overrides,
    };
    return {
      plane: "v1",
      component: "sidecar",
      sourceSegment: "sidecar.jsonl",
      sequence: 1,
      observedAt: fields.observedAt,
      diagnosticId,
      code: fields.code,
      severity: fields.severity,
      traceId: fields.traceId,
      fields,
    };
  };

  /** Use deterministic identity and time with a mutable in-memory trace source. */
  function builder(source) {
    return new SupportBundleBuilder({

      /** Filter the fixture by diagnostic or trace ID, then apply the requested record limit. */
      async query(query) {
        let records = source.records;
        if (query.diagnosticId !== undefined) {
          records = records.filter((entry) => entry.diagnosticId === query.diagnosticId);
        }
        if (query.traceId !== undefined) {
          records = records.filter((entry) => entry.traceId === query.traceId);
        }
        const limit = query.limit ?? 100;
        return query.diagnosticId !== undefined && records.length === 0
          ? { status: "unavailable", reasonCode: "DIAGNOSTIC_RECORD_UNAVAILABLE" }
          : {
              status: "ok",
              records: records.slice(0, limit),
              scanned: source.records.length,
              truncatedScan: false,
            };
      },
      now: () => "2026-08-30T12:01:00.000Z",
      identity: () => ({
        serviceVersion: "0.0.1",
        schemaVersion: "orchestra.diagnostic.v1",
        osVersionClass: "win32",
      }),
      readiness: () => ({ sidecar: "ready", diagnostics: "ready" }),
      counters: () => ({ droppedRecords: 0 }),
    });
  }

  await assertContractCase("preview binds the exact safe selection and build reproduces its hash", async () => {
    const source = { records: [record("diagnostic-1")] };
    const support = builder(source);
    const preview = await support.preview({ diagnosticId: "diagnostic-1" });
    assert.equal(preview.status, "ready");
    assert.equal(preview.preview.records, 1);
    assert.equal(preview.preview.segments, 1);
    assert.equal(preview.preview.omittedCategories.includes("credentials"), true);

    const built = await support.build({
      scope: { diagnosticId: "diagnostic-1" },
      confirmed: preview.preview,
    });
    assert.equal(built.status, "built");
    assert.equal(built.sha256, preview.preview.archiveSha256);
    assert.equal(built.bytes, preview.preview.archiveBytes);
    const document = JSON.parse(gunzipSync(Buffer.from(built.archiveBase64, "base64")));
    assert.equal(document.records.length, 1);
    assert.equal(document.records[0].diagnosticId, "diagnostic-1");
    assert.deepEqual(document.readiness, { sidecar: "ready", diagnostics: "ready" });
    assert.equal(document.manifest.files[0].name, "records.json");
  });

  await assertContractCase("build refuses a selection that changed after human confirmation", async () => {
    const source = { records: [record("diagnostic-1")] };
    const support = builder(source);
    const preview = await support.preview({ diagnosticId: "diagnostic-1" });
    assert.equal(preview.status, "ready");
    source.records = [
      ...source.records,
      record("diagnostic-2", {
        diagnosticId: "diagnostic-2",
        observedAt: "2026-08-30T12:00:01.000Z",
      }),
    ];
    const built = await support.build({
      scope: { diagnosticId: "diagnostic-1" },
      confirmed: preview.preview,
    });
    assert.deepEqual(built, { status: "refused", reasonCode: "SUPPORT_SCOPE_CHANGED" });
  });

  await assertContractCase("bounded link depth includes direct cross-trace causation without broadening by content", async () => {
    const source = {
      records: [
        record("diagnostic-1", { spanId: "span-parent" }),
        record("diagnostic-2", {
          diagnosticId: "diagnostic-2",
          traceId: "trace-2",
          parentSpanId: "span-parent",
          observedAt: "2026-08-30T12:00:01.000Z",
        }),
        record("diagnostic-3", {
          diagnosticId: "diagnostic-3",
          traceId: "unrelated-trace",
          observedAt: "2026-08-30T12:00:02.000Z",
        }),
      ],
    };
    const support = builder(source);
    const noLinks = await support.preview({ diagnosticId: "diagnostic-1", linkDepth: 0 });
    const direct = await support.preview({ diagnosticId: "diagnostic-1", linkDepth: 1 });
    assert.equal(noLinks.status, "ready");
    assert.equal(noLinks.preview.records, 1);
    assert.equal(direct.status, "ready");
    assert.equal(direct.preview.records, 2);
  });

  await assertContractCase("current export allowlist omits a grandfathered unsafe record and discloses it", async () => {
    const unsafe = record("diagnostic-1");
    unsafe.fields.message = "product content that an old writer should never export";
    const preview = await builder({ records: [unsafe] }).preview({ diagnosticId: "diagnostic-1" });
    assert.equal(preview.status, "ready");
    assert.equal(preview.preview.records, 0);
    assert.equal(preview.preview.omittedRecords, 1);
  });

  await assertContractCase("segment and absolute scope ceilings refuse instead of truncating", async () => {
    const first = record("diagnostic-1");
    const second = { ...record("diagnostic-2"), sourceSegment: "sidecar.jsonl.1" };
    const support = builder({ records: [first, second] });
    const segments = await support.preview({ diagnosticId: "diagnostic-1", maxSegments: 1 });
    assert.equal(segments.status, "refused");
    assert.deepEqual(segments.exceeded, ["segments"]);
    const oversized = await support.preview({ diagnosticId: "diagnostic-1", windowMinutes: 1_441 });
    assert.equal(oversized.status, "refused");
    assert.deepEqual(oversized.exceeded, ["windowMinutes"]);
  });
}
