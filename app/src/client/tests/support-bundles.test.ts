/** Checks authenticated diagnostic-preview requests and rejection of malformed archive metadata; no bundle is exported. */

import { it, expect, vi } from "vitest";
import { SupportBundleClient } from "../support-bundles.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { stubBrowserFetch } from "../../tests/browser-fetch.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:49152/",
  sessionAuthorization: "s".repeat(48),
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};

const preview = {
  diagnosticId: "diagnostic-1",
  traceId: "trace-1",
  from: "2026-08-30T11:30:00.000Z",
  to: "2026-08-30T12:30:00.000Z",
  windowMinutes: 30,
  maxRecords: 10_000,
  linkDepth: 1,
  maxSegments: 6,
  records: 2,
  omittedRecords: 0,
  segments: 1,
  archiveBytes: 512,
  archiveSha256: "a".repeat(64),
  selectionSha256: "b".repeat(64),
  previewedAt: "2026-08-30T12:01:00.000Z",
  includedCategories: ["selectedTraceRecords"],
  omittedCategories: ["credentials"],
  retentionNotice: "Saved locally and never uploaded.",
};

it("UI-157/NFR-MNT-001: support-bundles scenario", async () => {
  {
    await assertUICase("requests an authenticated exact preview without browser credentials", async () => {
        /** Returns the fixed preview so the test can inspect the authenticated request. */
        const fetchPort = vi.fn(async () => Response.json({ status: "ready", preview }));
        const client = new SupportBundleClient(bootstrap, fetchPort);
        const outcome = await client.preview({ diagnosticId: "diagnostic-1" });

        expect(outcome).toEqual({ status: "ready", preview });
        expect(fetchPort).toHaveBeenCalledWith(
          new URL("http://127.0.0.1:49152/diagnostics/support-bundle/preview"),
          expect.objectContaining({
            method: "POST",
            credentials: "omit",
            redirect: "error",
            headers: expect.objectContaining({ "x-orchestra-session": "s".repeat(48) }),
          }),
        );
      }, { before: [], after: [] });

    await assertUICase("rejects an unbounded or malformed service response", async () => {
        const client = new SupportBundleClient(
          bootstrap,
          vi.fn(async () => Response.json({
            status: "ready",
            preview: { ...preview, archiveSha256: "not-a-hash" },
          })),
        );
        await expect(client.preview({ diagnosticId: "diagnostic-1" }))
          .rejects.toThrow("SUPPORT_BUNDLE_RESPONSE_INVALID");
      }, { before: [], after: [] });

    await assertUICase("the default transport is the WebView's fetch, called as a plain function", async () => {
        const { urls } = stubBrowserFetch(() => Response.json({ status: "ready", preview }));
        expect(await new SupportBundleClient(bootstrap).preview({ diagnosticId: "diagnostic-1" })).toEqual({ status: "ready", preview });
        expect(urls).toEqual(["http://127.0.0.1:49152/diagnostics/support-bundle/preview"]);
      }, { before: [], after: [() => vi.unstubAllGlobals()] });
  }
}, 120_000);
