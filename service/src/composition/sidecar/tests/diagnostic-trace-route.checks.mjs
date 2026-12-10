// Verifies bounded diagnostic trace retrieval through the sidecar route.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { FileOperationalDiagnostics } from "../../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await assertContractCase("P10USAGECLOSE-01/FR-COST-003/NFR-REL-001: failed listener startup releases every database connection", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-listener-close-"));
    try {
      await assert.rejects(startSidecar({ dataRoot,
        onListenerReady() { throw new Error("fixture-listener-failure"); },
      }), /fixture-listener-failure/);
    } finally {
      // Windows refuses this deletion while any SQLite store still owns the file.
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
  /**
   * ADR-069 §7 — the trace projection is reachable through the packaged sidecar.
   *
   * A query implementation that no route serves is the same defect as a component no screen
   * renders: it passes its own tests forever while being unusable. These assertions run
   * against the real composed sidecar, over the authenticated loopback boundary, so the
   * reachability is proven rather than assumed.
   */

  async function withSidecar(assertions) {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-trace-route-"));
    // The real file writer, not a fake sink: this exercises the whole chain — record
    // boundary, segment store, reader, and route — which is the only way the reachability
    // claim means anything.
    const runtime = await startSidecar({
      dataRoot,
      diagnostics: new FileOperationalDiagnostics({ dataRoot, component: "sidecar" }),
    });

    const call = (path, headers = { "x-orchestra-session": runtime.sessionToken }) =>
      fetch(`http://127.0.0.1:${runtime.port}${path}`, { headers });
    try {
      await assertions({ call, runtime, dataRoot });
    } finally {
      await runtime.close();
      await rm(dataRoot, { recursive: true, force: true });
    }
  }

  await assertContractCase("the trace projection is served over authenticated loopback", async () => {
    await withSidecar(async ({ call }) => {
      const response = await call("/diagnostics/trace");
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.status, "ok");
      assert.ok(Array.isArray(body.records));
      // The sidecar records its own startup, so the plane is not empty by the time it serves.
      assert.ok(
        body.records.some((record) => typeof record.code === "string"),
        "startup diagnostics should be queryable",
      );
    });
  });

  await assertContractCase("an unauthenticated caller cannot read the diagnostic plane", async () => {
    await withSidecar(async ({ call }) => {
      const response = await call("/diagnostics/trace", {});
      assert.notEqual(
        response.status,
        200,
        "diagnostics must not be readable without the loopback session token",
      );
    });
  });

  await assertContractCase("an invalid filter is refused rather than silently widened", async () => {
    // Dropping an unparseable filter would return MORE than the caller asked for — the wrong
    // direction to fail when someone asked to see less.
    await withSidecar(async ({ call }) => {
      const response = await call("/diagnostics/trace?severity=catastrophic");
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.equal(body.code, "DIAGNOSTIC_QUERY_INVALID");
      assert.equal(body.parameter, "severity");
    });
  });

  await assertContractCase("an unresolvable diagnostic ID reports unavailable, not an empty page", async () => {
    await withSidecar(async ({ call }) => {
      const response = await call("/diagnostics/trace?diagnosticId=diagnostic-absent");
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.status, "unavailable");
      assert.equal(body.reasonCode, "DIAGNOSTIC_RECORD_UNAVAILABLE");
    });
  });

  await assertContractCase("the route accepts no caller-supplied path", async () => {
    // §7: the renderer never names a location. A path-shaped parameter must not be honoured
    // as a filter, let alone as a file to read.
    await withSidecar(async ({ call }) => {
      const response = await call(
        "/diagnostics/trace?traceId=" + encodeURIComponent("../../../orchestra.db"),
      );
      assert.equal(response.status, 400);
      assert.equal((await response.json()).parameter, "traceId");
    });
  });

  await assertContractCase("support preview and build are reachable, exact, and authenticated", async () => {
    await withSidecar(async ({ call, runtime }) => {
      const trace = await (await call("/diagnostics/trace")).json();
      const diagnosticId = trace.records.find((record) => record.diagnosticId)?.diagnosticId;
      assert.equal(typeof diagnosticId, "string");
      const headers = {
        "content-type": "application/json",
        "x-orchestra-session": runtime.sessionToken,
      };
      const previewResponse = await fetch(
        `http://127.0.0.1:${runtime.port}/diagnostics/support-bundle/preview`,
        { method: "POST", headers, body: JSON.stringify({ scope: { diagnosticId } }) },
      );
      assert.equal(previewResponse.status, 200);
      const preview = await previewResponse.json();
      assert.equal(preview.status, "ready");
      assert.ok(preview.preview.archiveBytes > 0);
      assert.equal(preview.preview.omittedCategories.includes("prompts"), true);

      const buildResponse = await fetch(
        `http://127.0.0.1:${runtime.port}/diagnostics/support-bundle/build`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ scope: { diagnosticId }, confirmed: preview.preview }),
        },
      );
      assert.equal(buildResponse.status, 200);
      const built = await buildResponse.json();
      assert.equal(built.status, "built");
      assert.equal(built.sha256, preview.preview.archiveSha256);
      const document = JSON.parse(gunzipSync(Buffer.from(built.archiveBase64, "base64")));
      assert.equal(document.omittedCategories.includes("chatAndTranscripts"), true);

      const unauthenticated = await fetch(
        `http://127.0.0.1:${runtime.port}/diagnostics/support-bundle/preview`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scope: { diagnosticId } }),
        },
      );
      assert.equal(unauthenticated.status, 401);
    });
  });
}
