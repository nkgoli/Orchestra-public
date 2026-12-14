/** Checks project-scoped preview requests, safe entry points, and declared nodeWeb isolation; no preview process is launched. */

import { it, expect, vi } from "vitest";
import { DeliveryPreviewClient } from "../delivery-preview.js";
import { assertUICase, assertUICases } from "../../tests/scenario-case.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:4317/",
  sessionAuthorization: "session-authorization-value",
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};

const ready = {
  projectId: "project:one",
  state: "ready",
  sessionGeneration: 2,
  descriptor: {
    kind: "staticWeb",
    entryPoint: "index.html",
    outputRevision: "a".repeat(64),
  },
  url:
    "http://127.0.0.1:49152/orchestra-preview/" +
    "abcdefghijklmnopqrstuvwxyzABCDEF/",
  files: ["app.js", "index.html"],
  logs: [{
    sequence: 1,
    observedAt: "2026-07-30T00:00:00.000Z",
    stream: "lifecycle",
    message: "Preview is ready.",
  }],
};

it("UI-157/NFR-MNT-001: delivery-preview scenario", async () => {
  {
    await assertUICase("loads and controls only the authenticated project-scoped lifecycle", async () => {
        /** Returns the ready projection while Vitest records lifecycle request arguments. */
        const fetchPort = vi.fn(
          async (
            _input: string | URL | Request,
            _init?: RequestInit,
          ) =>
            new Response(JSON.stringify(ready), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );
        const client = new DeliveryPreviewClient(bootstrap, fetchPort);

        await expect(client.observe("project:one")).resolves.toEqual(ready);
        await expect(client.start("project:one")).resolves.toEqual(ready);

        await expect(client.review("project:one", "approval:stage")).resolves.toEqual(ready);
        expect(String(fetchPort.mock.calls[2]?.[0])).toContain("/phase5/delivery-preview/review");
        expect(fetchPort.mock.calls[2]?.[1]?.body).toBe(JSON.stringify({ projectId: "project:one", approvalId: "approval:stage" }));

        const observed = fetchPort.mock.calls[0];
        expect(String(observed?.[0])).toContain(
          "/phase5/delivery-preview?projectId=project%3Aone",
        );
        expect(observed?.[1]?.headers).toMatchObject({
          "X-Orchestra-Session": "session-authorization-value",
        });
        expect(fetchPort.mock.calls[1]?.[1]?.body).toBe(
          JSON.stringify({ projectId: "project:one" }),
        );
      }, { before: [], after: [] });

    await assertUICase("rejects public or malformed preview URLs at the client boundary", async () => {
        const client = new DeliveryPreviewClient(
          bootstrap,

          async () =>
            new Response(
              JSON.stringify({
                ...ready,
                url: "https://example.com/generated-app",
              }),
              { status: 200 },
            ),
        );
        await expect(client.observe("project:one")).rejects.toThrow(
          "DELIVERY_PREVIEW_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("UI-159/160: preserves the exact service-projected HTML report entry point", async () => {
        const report = {
          ...ready,
          descriptor: { ...ready.descriptor, entryPoint: "market-outlook-2026.html" },
          files: ["market-outlook-2026.html"],
        };
        const client = new DeliveryPreviewClient(bootstrap, async () =>
          new Response(JSON.stringify(report), { status: 200 }));
        await expect(client.observe("project:one")).resolves.toEqual(report);
      }, { before: [], after: [] });

    await assertUICases([
        "../report.html", "nested/report.html", "C:\\report.html", "/report.html",
        "https://example.com/report.html", ".hidden.html", "script.js",
        "report.html?x", "report.html#x", "report.html\0", `${"a".repeat(256)}.html`,
        "\u212a-report.html", "\u017f-report.html",
      ], "UI-160: rejects an unsafe static entry point: %s", async (entryPoint) => {
        const client = new DeliveryPreviewClient(bootstrap, async () =>
          new Response(JSON.stringify({
            ...ready, descriptor: { ...ready.descriptor, entryPoint },
          }), { status: 200 }));
        await expect(client.observe("project:one")).rejects.toThrow(
          "DELIVERY_PREVIEW_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("accepts only a strongly isolated typed nodeWeb descriptor", async () => {
        const nodeReady = {
          ...ready,
          descriptor: {
            kind: "nodeWeb",
            packageRoot: ".",
            packageScript: "preview",
            initialRoute: "/app",
            readinessPath: "/health",
            expectedStatusClass: 2,
            outputRevision: "b".repeat(64),
            effectiveIsolationProfile: "containerStrong",
            isolationMechanism: "windowsNativeRestrictedUser",
          },
        };
        const client = new DeliveryPreviewClient(
          bootstrap,

          async () => new Response(JSON.stringify(nodeReady), { status: 200 }),
        );
        await expect(client.observe("project:one")).resolves.toEqual(nodeReady);

        const weak = new DeliveryPreviewClient(
          bootstrap,

          async () => new Response(JSON.stringify({
            ...nodeReady,
            descriptor: {
              ...nodeReady.descriptor,
              effectiveIsolationProfile: "trustedLocalProcess",
            },
          }), { status: 200 }),
        );
        await expect(weak.observe("project:one")).rejects.toThrow(
          "DELIVERY_PREVIEW_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });
  }

  await assertUICase("ADR-498/UI-175: sends whole-pixel sizes and the WebView path, reads a valid snapshot, and refuses any other shape", async () => {
    const elements = [{ path: "main > form > button", tag: "button", text: "Save", box: { x: 24, y: 300, width: 120, height: 40 } }];
    let reply: unknown = { snapshot: { path: "/settings", width: 600, height: 480, image: "iVBORw0KGgo=", elements } };
    const fetchPort = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new DeliveryPreviewClient(bootstrap, fetchPort);
    await expect(client.snapshot("project:one", { width: 600.4, height: 479.6, path: "/orchestra-preview/x/settings" }))
      .resolves.toEqual({ path: "/settings", width: 600, height: 480, image: "iVBORw0KGgo=", elements });
    const [url, init] = fetchPort.mock.calls[0]!;
    expect([String(url), init?.method, init?.credentials, init?.redirect]).toEqual([
      "http://127.0.0.1:4317/phase5/delivery-preview/snapshot?projectId=project%3Aone&width=600&height=480&path=%2Forchestra-preview%2Fx%2Fsettings",
      "GET", "omit", "error"]);
    // A pane too small or too large to draw is refused before any request.
    await expect(client.snapshot("project:one", { width: 120, height: 480 })).rejects.toThrow("DELIVERY_PREVIEW_SNAPSHOT_INVALID");
    expect(fetchPort).toHaveBeenCalledTimes(1);
    for (const shape of [
      { snapshot: { path: "settings", width: 600, height: 480, image: "iVBORw0KGgo=", elements } },
      { snapshot: { path: "/settings", width: 600, height: 480, image: "not base64!", elements } },
      { snapshot: { path: "/settings", width: 600, height: 480, image: "iVBORw0KGgo=", elements: [{ ...elements[0], path: "main > a" }] } },
      { snapshot: { path: "/settings", width: 600, height: 480, image: "iVBORw0KGgo=", elements: [{ ...elements[0], box: { x: 0, y: 0, width: 2, height: 40 } }] } },
      { snapshot: { path: "/settings", width: 600, height: 480, image: "iVBORw0KGgo=", elements, url: "http://127.0.0.1/" } },
      {}]) {
      reply = shape;
      await expect(client.snapshot("project:one", { width: 600, height: 480 })).rejects.toThrow("POINTING_RESPONSE_INVALID");
    }
  }, { before: [], after: [] });
}, 120_000);
