/** Trace query contracts using synthetic sidecar and desktop log segments. */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiagnosticTraceReader } from "../../../../dist/infrastructure/diagnostics/diagnostic-trace-reader.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify project-scoped joins, export screening, ordering, pagination and unavailable-record results. */
export async function verifyContract() {
  /** Serialize a sidecar record with case-specific identity, time or malformed fields. */
  const v1 = (overrides) =>
    JSON.stringify({
      schemaVersion: "orchestra.diagnostic.v1",
      component: "sidecar",
      severity: "error",
      ...overrides,
    });

  /** Serialize the desktop record shape accepted by the trace compatibility reader. */
  const legacyDesktop = (overrides) =>
    JSON.stringify({ component: "desktop", severity: "error", ...overrides });

  const segmentOpen = JSON.stringify({
    schemaVersion: "orchestra.diagnostic.v1",
    eventCode: "DIAGNOSTIC_SEGMENT_OPENED",
    segmentId: "segment-1",
    component: "sidecar",
    observedAt: "2026-07-29T00:00:00.000Z",
  });

  /** Write the supplied synthetic segments into a temporary directory and expose its trace reader. */
  async function fixture(files) {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-trace-"));
    for (const [name, lines] of Object.entries(files)) {
      await writeFile(join(directory, name), `${lines.join("\n")}\n`, "utf8");
    }
    return {
      directory,
      reader: new DiagnosticTraceReader({ logDirectory: directory }),
      close: () => rm(directory, { recursive: true, force: true }),
    };
  }

  await assertContractCase("FR-COST-003: recent Task measurements include the newest exact turn across rotated segments", async () => {
    const timing = (second, overrides = {}) => v1({ projectId: "p1", workItemId: "task:one", code: "ACP_TURN_TIMING",
      diagnosticId: "d-" + second, observedAt: `2026-07-29T00:00:0${second}.000Z`, ...overrides });
    const context = await fixture({
      "sidecar.jsonl.1": [timing(1), timing(2)],
      "sidecar.jsonl": [timing(3), timing(4, { code: "UNRELATED" }), timing(5, { workItemId: "task:other" }),
        timing(6, { projectId: "p2" }), timing(7, { workItemId: undefined, operationId: "task:one" })],
    });
    try {
      const result = await context.reader.query({ component: "sidecar", projectId: "p1", workItemId: "task:one",
        recentTaskCodes: ["ACP_TURN_TIMING"], limit: 2 });
      assert.deepEqual(result.records.map(r => r.diagnosticId), ["d-2", "d-3"]);
      assert.equal(result.scanned, 7);
      assert.equal(result.truncatedScan, true);
      assert.equal(result.nextCursor, undefined);
    } finally { await context.close(); }
  });

  await assertContractCase("segment bookkeeping is excluded from query results", async () => {
    // A reader counting records should see diagnostics, not file management.
    const context = await fixture({
      "sidecar.jsonl": [
        segmentOpen,
        v1({ diagnosticId: "d-1", code: "A_CODE", observedAt: "2026-07-29T00:00:01.000Z" }),
      ],
    });
    try {
      const result = await context.reader.query();
      assert.equal(result.status, "ok");
      assert.equal(result.records.length, 1);
      assert.equal(result.records[0].diagnosticId, "d-1");
    } finally {
      await context.close();
    }
  });

  await assertContractCase("NFR-SUP-001/NFR-SEC-001: agent traces join only proven project evidence and rescreen stored records", async () => {
    const at = "2026-09-17T12:00:00.000Z";
    const context = await fixture({
      "sidecar.jsonl": [
        v1({ diagnosticId: "own", code: "TASK_STARTED", projectId: "project:one", workItemId: "task:one", attemptId: "attempt:one", correlationId: "trace:one", observedAt: at }),
        v1({ diagnosticId: "related", code: "TURN_FAILED", correlationId: "trace:one", reasonCode: "PROVIDER_UNAVAILABLE", observedAt: at }),
        v1({ diagnosticId: "operation", code: "CODING_CLI_DISPATCHED", operationId: "task:one", observedAt: at }),
        v1({ diagnosticId: "other", code: "TASK_STARTED", projectId: "project:two", workItemId: "task:two", correlationId: "trace:two", observedAt: at }),
        v1({ diagnosticId: "other-related", code: "TURN_FAILED", correlationId: "trace:two", observedAt: at }),
        v1({ diagnosticId: "collision-own", code: "TASK_STARTED", projectId: "project:one", correlationId: "shared", observedAt: at }),
        v1({ diagnosticId: "collision-other", code: "TASK_STARTED", projectId: "project:two", correlationId: "shared", observedAt: at }),
        v1({ diagnosticId: "ambiguous", code: "TURN_FAILED", correlationId: "shared", observedAt: at }),
        v1({ diagnosticId: "unsafe", code: "TURN_FAILED", projectId: "project:one", prompt: "Never return raw provider content", observedAt: at }),
        v1({ diagnosticId: "malformed", code: "TURN_FAILED", projectId: "project:one", counters: null, observedAt: at }),
        "null", "[]", "42", JSON.stringify({ timestampMs: 1e30 }),
      ],
      "desktop.jsonl": [legacyDesktop({ diagnosticId: "desktop-related", code: "APP_REQUEST_FAILED", correlationId: "trace:one", timestampMs: Date.parse(at) })],
    });
    try {
      const scope = { projectId: "project:one" };
      const result = await context.reader.query(scope);
      assert.deepEqual(new Set(result.records.map(r => r.diagnosticId)), new Set(["own", "related", "operation", "collision-own", "desktop-related"]));
      assert.equal(result.omittedUnsafeRecords, 2);
      for (const diagnosticId of ["other", "other-related", "ambiguous", "unsafe", "malformed", "missing"]) {
        assert.equal((await context.reader.query({ ...scope, diagnosticId, includeRelated: true })).status, "unavailable");
      }
      const joined = await context.reader.query({ ...scope, diagnosticId: "related", includeRelated: true });
      assert.deepEqual(new Set(joined.records.map(r => r.diagnosticId)), new Set(["own", "related", "desktop-related"]));
      for (const selector of [{ traceId: "trace:one" }, { workItemId: "task:one" }, { attemptId: "attempt:one" }]) {
        const selected = await context.reader.query({ ...scope, ...selector, includeRelated: true });
        assert.ok(selected.records.some(r => r.diagnosticId === "own"));
        assert.ok(selected.records.some(r => r.diagnosticId === "related"));
        assert.equal(selected.records.some(r => r.diagnosticId === "other"), false);
      }
      const first = await context.reader.query({ ...scope, traceId: "trace:one", limit: 1 });
      const rest = await context.reader.query({ ...scope, traceId: "trace:one", cursor: first.nextCursor });
      assert.equal(new Set([...first.records, ...rest.records].map(r => r.diagnosticId)).size, 3);
    } finally { await context.close(); }
  });

  await assertContractCase("a trace joins v1 records and legacy desktop records in one journey", async () => {
    // Join this desktop correlationId to the sidecar traceId.
    const context = await fixture({
      "sidecar.jsonl": [
        v1({
          diagnosticId: "d-svc",
          code: "HTTP_HANDLER_FAILED",
          traceId: "trace-42",
          observedAt: "2026-07-29T00:00:02.000Z",
        }),
      ],
      "desktop.jsonl": [
        legacyDesktop({
          diagnosticId: "d-shell",
          code: "APP_SERVICE_START_FAILED",
          correlationId: "trace-42",
          timestampMs: Date.parse("2026-07-29T00:00:01.000Z"),
        }),
      ],
    });
    try {
      const result = await context.reader.query({ traceId: "trace-42" });
      assert.equal(result.status, "ok");
      assert.equal(result.records.length, 2);
      // Ordered by observed time: the shell failure precedes the service failure.
      assert.equal(result.records[0].diagnosticId, "d-shell");
      assert.equal(result.records[0].plane, "legacyDesktop");
      assert.equal(result.records[1].diagnosticId, "d-svc");
      assert.equal(result.records[1].plane, "v1");
    } finally {
      await context.close();
    }
  });

  await assertContractCase("ADR-274: exact request evidence joins ACP, MCP and sidecar records only within the project", async () => {
    const at = "2026-09-24T06:00:00.000Z";
    const context = await fixture({ "sidecar.jsonl": [
      v1({ diagnosticId: "a", code: "ACP_TURN_STARTED", projectId: "project:one", requestId: "request:one", observedAt: at }),
      v1({ diagnosticId: "b", code: "MCP_REQUEST_FAILED", requestId: "request:one", reasonCode: "MCP_ENDPOINT_NOT_FOUND", observedAt: at }),
      v1({ diagnosticId: "c", code: "HTTP_HANDLER_FAILED", projectId: "project:two", requestId: "request:other", observedAt: at }),
      v1({ diagnosticId: "d", code: "PROVIDER_CALL_FAILED", requestId: "request:other", observedAt: at }),
      v1({ diagnosticId: "own-shared", code: "ACP_TURN_STARTED", projectId: "project:one", requestId: "request:shared", observedAt: at }),
      v1({ diagnosticId: "foreign-shared", code: "ACP_TURN_STARTED", projectId: "project:two", requestId: "request:shared", observedAt: at }),
      v1({ diagnosticId: "ambiguous-shared", code: "ACP_TURN_FAILED", requestId: "request:shared", observedAt: at }),
    ] });
    try {
      const result = await context.reader.query({ projectId: "project:one", requestId: "request:one", includeRelated: true });
      assert.deepEqual(result.records.map(record => record.diagnosticId), ["a", "b"]);
      const traceSelector = await context.reader.query({ projectId: "project:one", traceId: "request:one" });
      assert.deepEqual(traceSelector.records, [], "request identity does not masquerade as a trace ID");
      const foreign = await context.reader.query({ projectId: "project:one", requestId: "request:other", includeRelated: true });
      assert.deepEqual(foreign.records, []);
      const ambiguous = await context.reader.query({ projectId: "project:one", requestId: "request:shared", includeRelated: true });
      assert.deepEqual(ambiguous.records.map(record => record.diagnosticId), ["own-shared"]);
    } finally { await context.close(); }
  });

  await assertContractCase("a legacy epoch timestamp is normalised to the same representation as v1", async () => {
    const context = await fixture({
      "desktop.jsonl": [
        legacyDesktop({
          diagnosticId: "d-shell",
          timestampMs: Date.parse("2026-07-29T09:30:00.000Z"),
        }),
      ],
    });
    try {
      const result = await context.reader.query();
      assert.equal(result.records[0].observedAt, "2026-07-29T09:30:00.000Z");
      assert.equal(result.records[0].plane, "legacyDesktop");
    } finally {
      await context.close();
    }
  });

  await assertContractCase("an unresolvable diagnostic ID reports unavailable, not an empty result", async () => {
    // An allocated ID can outlive a refused append or retained record (ADR-069 §9).
    const context = await fixture({
      "sidecar.jsonl": [v1({ diagnosticId: "d-1", observedAt: "2026-07-29T00:00:01.000Z" })],
    });
    try {
      const result = await context.reader.query({ diagnosticId: "d-missing" });
      assert.equal(result.status, "unavailable");
      assert.equal(result.reasonCode, "DIAGNOSTIC_RECORD_UNAVAILABLE");
    } finally {
      await context.close();
    }
  });

  await assertContractCase("pagination neither repeats nor skips a record", async () => {
    const lines = Array.from({ length: 10 }, (_, index) =>
      v1({
        diagnosticId: `d-${index}`,
        observedAt: new Date(Date.parse("2026-07-29T00:00:00.000Z") + index * 1000)
          .toISOString(),
      }),
    );
    const context = await fixture({ "sidecar.jsonl": lines });
    try {
      const seen = [];
      let cursor;
      for (let page = 0; page < 10; page += 1) {
        const result = await context.reader.query({ limit: 3, ...(cursor === undefined ? {} : { cursor }) });
        assert.equal(result.status, "ok");
        seen.push(...result.records.map((record) => record.diagnosticId));
        if (result.nextCursor === undefined) break;
        cursor = result.nextCursor;
      }
      assert.equal(seen.length, 10, "every record appears exactly once");
      assert.equal(new Set(seen).size, 10, "no record is repeated");
      assert.deepEqual(
        seen,
        Array.from({ length: 10 }, (_, index) => `d-${index}`),
        "order is preserved across pages",
      );
    } finally {
      await context.close();
    }
  });

  await assertContractCase("records with identical timestamps still order deterministically", async () => {
    // Wall clock is not an ordering across processes, so the writer sequence breaks ties.
    const at = "2026-07-29T00:00:00.000Z";
    const context = await fixture({
      "sidecar.jsonl": [
        v1({ diagnosticId: "d-a", observedAt: at }),
        v1({ diagnosticId: "d-b", observedAt: at }),
        v1({ diagnosticId: "d-c", observedAt: at }),
      ],
    });
    try {
      const first = await context.reader.query({ limit: 2 });
      const second = await context.reader.query({ limit: 2, cursor: first.nextCursor });
      assert.deepEqual(
        [...first.records, ...second.records].map((r) => r.diagnosticId),
        ["d-a", "d-b", "d-c"],
      );
    } finally {
      await context.close();
    }
  });

  await assertContractCase("filters compose and bound the result", async () => {
    const context = await fixture({
      "sidecar.jsonl": [
        v1({ diagnosticId: "d-1", code: "A_CODE", severity: "error", observedAt: "2026-07-29T00:00:01.000Z" }),
        v1({ diagnosticId: "d-2", code: "B_CODE", severity: "error", observedAt: "2026-07-29T00:00:02.000Z" }),
        v1({ diagnosticId: "d-3", code: "A_CODE", severity: "info", observedAt: "2026-07-29T00:00:03.000Z" }),
      ],
      "desktop.jsonl": [
        legacyDesktop({ diagnosticId: "d-4", code: "A_CODE", timestampMs: Date.parse("2026-07-29T00:00:04.000Z") }),
      ],
    });
    try {
      const byCode = await context.reader.query({ code: "A_CODE" });
      assert.deepEqual(byCode.records.map((r) => r.diagnosticId), ["d-1", "d-3", "d-4"]);

      const byComponent = await context.reader.query({ component: "sidecar", code: "A_CODE" });
      assert.deepEqual(byComponent.records.map((r) => r.diagnosticId), ["d-1", "d-3"]);

      const bySeverity = await context.reader.query({ severity: "info" });
      assert.deepEqual(bySeverity.records.map((r) => r.diagnosticId), ["d-3"]);

      const byWindow = await context.reader.query({
        from: "2026-07-29T00:00:02.000Z",
        to: "2026-07-29T00:00:03.000Z",
      });
      assert.deepEqual(byWindow.records.map((r) => r.diagnosticId), ["d-2", "d-3"]);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("rotated generations are read oldest-first alongside the active segment", async () => {
    const context = await fixture({
      "sidecar.jsonl.2": [v1({ diagnosticId: "d-oldest", observedAt: "2026-07-29T00:00:01.000Z" })],
      "sidecar.jsonl.1": [v1({ diagnosticId: "d-middle", observedAt: "2026-07-29T00:00:02.000Z" })],
      "sidecar.jsonl": [v1({ diagnosticId: "d-newest", observedAt: "2026-07-29T00:00:03.000Z" })],
      // In-flight bookkeeping must not be read as a generation.
      "sidecar.jsonl.staging": [v1({ diagnosticId: "d-staged", observedAt: "2026-07-29T00:00:04.000Z" })],
    });
    try {
      const result = await context.reader.query();
      assert.deepEqual(
        result.records.map((r) => r.diagnosticId),
        ["d-oldest", "d-middle", "d-newest"],
      );
    } finally {
      await context.close();
    }
  });

  await assertContractCase("a malformed cursor restarts rather than reporting an empty plane", async () => {
    // Returning nothing would read as "no diagnostics" instead of "bad cursor".
    const context = await fixture({
      "sidecar.jsonl": [v1({ diagnosticId: "d-1", observedAt: "2026-07-29T00:00:01.000Z" })],
    });
    try {
      const result = await context.reader.query({ cursor: "not-a-cursor" });
      assert.equal(result.status, "ok");
      assert.equal(result.records.length, 1);
    } finally {
      await context.close();
    }
  });

  await assertContractCase("a truncated final record does not stop the rest of the segment being readable", async () => {
    const context = await fixture({});
    try {
      await writeFile(
        join(context.directory, "sidecar.jsonl"),
        `${v1({ diagnosticId: "d-1", observedAt: "2026-07-29T00:00:01.000Z" })}\n{"partial`,
        "utf8",
      );
      const result = await context.reader.query();
      assert.equal(result.records.length, 1);
      assert.equal(result.records[0].diagnosticId, "d-1");
    } finally {
      await context.close();
    }
  });
}
