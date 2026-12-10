/** Preview lifecycle route contracts with a recording supervisor fake. */

import assert from "node:assert/strict";
import { FakeDeliveryPreviewSupervisor } from "@orchestra/testkit";
import {
  buildHttpServer,
  registerDeliveryPreviewRoutes,
} from "../../../dist/transport/index.js";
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
}
