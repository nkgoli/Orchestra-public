/** Preview lifecycle route contracts with a recording supervisor fake. */

import assert from "node:assert/strict";
import { FakeDeliveryPreviewSupervisor } from "@orchestra/testkit";
import { PreviewSnapshotService } from "../../../dist/application/index.js";
import {
  buildHttpServer,
  registerDeliveryPreviewRoutes,
} from "../../../dist/transport/index.js";
import { FakeDesignScreenRenderer, fakeDesignScreenPng, fakePointableElements } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify authenticated project-scoped commands and descriptor forwarding while rejecting caller-selected paths. */
export async function verifyContract() {
  await assertContractCase("ADR-074: preview lifecycle routes authenticate and never accept a path or command", async () => {
    const projection = {
      projectId: "project:one",
      state: "absent",
      sessionGeneration: 0,
      files: [],
      logs: [],
    };
    const supervisor = new FakeDeliveryPreviewSupervisor([projection]);
    const server = await buildHttpServer({
      authenticator: {

        /** Accept only the fixture local-session header. */
        async authenticate(request) {
          return request.localSessionHeader === "session"
            ? {
                status: "authenticated",
                subject: {
                  tenantId: "local",
                  subjectId: "local-user",
                  method: "localSession",
                },
              }
            : { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:1" },
      correlationIds: { nextId: () => "correlation:1" },

      /** Attach Preview routes to the recording supervisor and project visibility rule. */
      registerRoutes(instance) {
        registerDeliveryPreviewRoutes(instance, {
          supervisor,
          review: async (projectId, approvalId) => {
            assert.equal(projectId, projection.projectId);
            return approvalId === "approval:play" ? projection : undefined;
          },
          authorizer: {
            /** Permit Preview access only to the fixture project. */
            async authorize({ projectId }) {
              return projectId === "project:one";
            },
          },
        });
      },
    });
    try {
      const denied = await server.inject({
        method: "GET",
        url: "/phase5/delivery-preview?projectId=project:one",
      });
      assert.equal(denied.statusCode, 401);

      const observed = await server.inject({
        method: "GET",
        url: "/phase5/delivery-preview?projectId=project:one",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(observed.statusCode, 200);

      const review = (payload, session = "session") => server.inject({ method: "POST",
        url: "/phase5/delivery-preview/review", headers: { "x-orchestra-session": session }, payload });
      const play = { projectId: projection.projectId, approvalId: "approval:play" };
      assert.equal((await review(play, "wrong")).statusCode, 401);
      assert.equal((await review({ ...play, projectId: "project:hidden" })).statusCode, 404);
      assert.equal((await review({ ...play, path: "other/index.html" })).statusCode, 400);
      assert.equal((await review({ ...play, approvalId: "approval:expired" })).statusCode, 409);
      assert.deepEqual((await review(play)).json(), projection);

      const latest = (payload, session = "session") => server.inject({ method: "POST",
        url: "/phase5/delivery-preview/latest", headers: { "x-orchestra-session": session }, payload });
      const target = { projectId: projection.projectId };
      assert.equal((await latest(target, "wrong")).statusCode, 401);
      assert.equal((await latest({ projectId: "project:hidden" })).statusCode, 404);
      assert.equal((await latest({ ...target, path: "other/index.html" })).statusCode, 400);
      assert.deepEqual((await latest(target)).json(), { ...projection, state: "ready", sessionGeneration: 1 });

      const started = await server.inject({
        method: "POST",
        url: "/phase5/delivery-preview/start",
        headers: { "x-orchestra-session": "session" },
        payload: { projectId: "project:one" },
      });
      assert.equal(started.statusCode, 200);

      const node = await server.inject({
        method: "POST",
        url: "/phase5/delivery-preview/node",
        headers: { "x-orchestra-session": "session" },
        payload: {
          projectId: "project:one",
          descriptor: {
            kind: "nodeWeb",
            packageRoot: ".",
            packageScript: "preview",
            initialRoute: "/",
            readinessPath: "/health",
            expectedStatusClass: 2,
          },
        },
      });
      assert.equal(node.statusCode, 200);
      assert.equal(node.json().descriptor.kind, "nodeWeb");

      const pathInjection = await server.inject({
        method: "POST",
        url: "/phase5/delivery-preview/start",
        headers: { "x-orchestra-session": "session" },
        payload: {
          projectId: "project:one",
          path: "C:\\user-selected",
        },
      });
      assert.equal(pathInjection.statusCode, 400);

      const hidden = await server.inject({
        method: "GET",
        url: "/phase5/delivery-preview?projectId=project:other",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(hidden.statusCode, 404);
      assert.deepEqual(supervisor.calls, [
        ["observe", "project:one"],
        ["observe", "project:one"],
        ["start", "project:one"],
        ["start", "project:one"],
        [
          "publishNodeWeb",
          "project:one",
          {
            kind: "nodeWeb",
            packageRoot: ".",
            packageScript: "preview",
            initialRoute: "/",
            readinessPath: "/health",
            expectedStatusClass: 2,
          },
        ],
      ]);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-498/NFR-SEC-001: a ready Preview's page is drawn at the pane's size for pointing, its capability never in the path returned", async () => {
    const renderer = new FakeDesignScreenRenderer();
    let preview = { state: "starting" };
    const snapshots = new PreviewSnapshotService({ observe: (projectId) => (projectId === "project:one" ? preview : { state: "absent" }), renderer });
    const server = await buildHttpServer({
      authenticator: {
        /** Accept only the fixture local-session header. */
        async authenticate(request) {
          return request.localSessionHeader === "session"
            ? { status: "authenticated", subject: { tenantId: "local", subjectId: "local-user", method: "localSession" } }
            : { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:1" },
      correlationIds: { nextId: () => "correlation:1" },
      /** Attach Preview routes with the snapshot service. */
      registerRoutes(instance) {
        registerDeliveryPreviewRoutes(instance, {
          supervisor: new FakeDeliveryPreviewSupervisor([]),
          authorizer: { async authorize({ projectId }) { return projectId === "project:one"; } },
          snapshot: (projectId, request) => snapshots.snapshot(projectId, request),
        });
      },
    });
    const get = (query, session = true) => server.inject({ method: "GET", url: `/phase5/delivery-preview/snapshot?${query}`,
      headers: session ? { "x-orchestra-session": "session" } : {} });
    try {
      assert.equal((await get("projectId=project:one&width=1024&height=700", false)).statusCode, 401);
      assert.equal((await get("projectId=project:other&width=1024&height=700")).statusCode, 404);
      const waiting = await get("projectId=project:one&width=1024&height=700");
      assert.deepEqual([waiting.statusCode, waiting.json().error?.code ?? waiting.json().reasonCode ?? waiting.json().code], [409, "PREVIEW_NOT_READY"]);
      preview = { state: "ready", url: "http://127.0.0.1:43211/preview/cap-secret-123/" };
      // The WebView's path keeps the capability; the page is drawn there and the path comes back without it.
      const drawn = await get(`projectId=project:one&width=1024&height=700&path=${encodeURIComponent("/preview/cap-secret-123/settings")}`);
      assert.equal(drawn.statusCode, 200);
      assert.deepEqual(drawn.json(), { snapshot: { path: "/settings", width: 1024, height: 700,
        image: Buffer.from(fakeDesignScreenPng("page", 1024)).toString("base64"), elements: fakePointableElements("page", 1024) } });
      assert.equal(drawn.headers["cache-control"], "no-store");
      assert.deepEqual(renderer.snapshots.map(({ url, width, height }) => ({ url, width, height })),
        [{ url: "http://127.0.0.1:43211/preview/cap-secret-123/settings", width: 1024, height: 700 }]);
      // A path the page reached by its own links is drawn inside the capability folder; no path is the Preview's first page.
      await get(`projectId=project:one&width=800&height=600&path=${encodeURIComponent("/about")}`);
      await get("projectId=project:one&width=800&height=600");
      assert.deepEqual(renderer.snapshots.slice(1).map(({ url }) => url),
        ["http://127.0.0.1:43211/preview/cap-secret-123/about", "http://127.0.0.1:43211/preview/cap-secret-123/"]);
      // A page that lands anywhere naming the capability comes back as the Preview's root.
      renderer.pagePath = "/elsewhere/cap-secret-123/x";
      assert.equal((await get("projectId=project:one&width=800&height=600")).json().snapshot.path, "/");
      renderer.pagePath = undefined;
      // Sizes out of range, a step up a folder, a query in the path and unknown keys are refused before anything is drawn.
      const before = renderer.snapshots.length;
      for (const query of ["projectId=project:one&width=100&height=700", "projectId=project:one&width=1024&height=99999",
        `projectId=project:one&width=1024&height=700&path=${encodeURIComponent("/a/../b")}`,
        `projectId=project:one&width=1024&height=700&path=${encodeURIComponent("/a?b=1")}`,
        `projectId=project:one&width=1024&height=700&path=${encodeURIComponent("//evil.example/x")}`,
        "projectId=project:one&width=1024&height=700&url=http://example.com"]) {
        assert.equal((await get(query)).statusCode, 400, query);
      }
      assert.equal(renderer.snapshots.length, before);
      renderer.failSnapshots = true;
      assert.equal((await get("projectId=project:one&width=1024&height=700")).statusCode, 503);
    } finally {
      await server.close();
    }
    // Without a renderer that draws pages, the route says so.
    const plain = await buildHttpServer({
      authenticator: { async authenticate() { return { status: "authenticated", subject: { tenantId: "local", subjectId: "local-user", method: "localSession" } }; } },
      requestIds: { nextId: () => "request:2" }, correlationIds: { nextId: () => "correlation:2" },
      /** Attach Preview routes without the snapshot service. */
      registerRoutes(instance) {
        registerDeliveryPreviewRoutes(instance, { supervisor: new FakeDeliveryPreviewSupervisor([]), authorizer: { async authorize() { return true; } } });
      },
    });
    try {
      assert.equal((await plain.inject({ method: "GET", url: "/phase5/delivery-preview/snapshot?projectId=project:one&width=1024&height=700" })).statusCode, 503);
    } finally {
      await plain.close();
    }
  });
}
