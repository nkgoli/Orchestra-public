/** Runtime readiness route contracts using a fixed provider observation rather than a provider process. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  registerCodingAgentReadinessRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Check cached reads, local reconnect, explicit refresh, bounded response fields and removal of the old prewarm route. */
export async function verifyContract() {
  await assertContractCase("ADR-066: runtime readiness is authenticated, redacted, and explicitly refreshable", async () => {
    let refreshes = 0;
    let rechecks = 0;
    let recheckError;
    let discovering;
    const observation = {
      runtimeKind: "codex-cli",
      displayName: "Codex",
      state: "available",
      reason: "authenticated",
      version: "codex-cli 0.145.0",
      configuredModel: "gpt-5.6-sol",
    };
    const unchecked = { runtimeKind: "muse-code-cli", displayName: "Muse Code", state: "unavailable",
      reason: "backendUnavailable", discoveryState: "notChecked" };
    const server = await buildHttpServer({
      authenticator: {

        /** Distinguish authenticated non-local users from the desktop session. */
        async authenticate(request) {
          if (request.authorizationHeader === "Bearer sign-in") {
            return { status: "authenticated", subject: { tenantId: "local", subjectId: "local-user", method: "oidc" } };
          }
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

      /** Install readiness routes over this case's synthetic inventory and refresh callback. */
      registerRoutes(instance) {
        registerCodingAgentReadinessRoutes(instance, {
          starting: kind => kind === "codex-cli",
          discovering: () => discovering,
          snapshot: () => [observation, unchecked],

          /** Model a local installation check, independent of the full Settings refresh. */
          async recheckInstalled() {
            rechecks += 1;
            if (recheckError) throw recheckError;
          },

          /** Count explicit refreshes and return the fixed observation. */
          async refresh() {
            refreshes += 1;
            return [observation, { ...unchecked, discoveryState: "checked" }];
          },
        });
      },
    });
    try {
      const denied = await server.inject({
        method: "GET",
        url: "/runtime/coding-agents",
      });
      assert.equal(denied.statusCode, 401);

      const current = await server.inject({
        method: "GET",
        url: "/runtime/coding-agents",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(current.statusCode, 200);
      assert.equal(current.json().discovering, true);
      assert.equal(refreshes, 0, "reading startup status never refreshes providers");
      discovering = false;
      const idle = await server.inject({ method: "GET", url: "/runtime/coding-agents", headers: { "x-orchestra-session": "session" } });
      assert.equal(idle.json().discovering, false, "aggregate state overrides the legacy Codex proxy");
      assert.deepEqual(current.json().runtimes, [observation, unchecked]);
      assert.equal(current.json().runtimes[0].configuredModel, "gpt-5.6-sol");
      assert.doesNotMatch(current.body, /program|path|token|credential|stdout/iu);

      const reconnect = { method: "POST", url: "/runtime/coding-agents/reconnect" };
      const local = { ...reconnect, headers: { "x-orchestra-session": "session" } };
      assert.equal((await server.inject(reconnect)).statusCode, 401);
      const remote = await server.inject({ ...reconnect, headers: { authorization: "Bearer sign-in" } });
      assert.deepEqual([remote.statusCode, remote.json().code], [403, "RUNTIME_RECONNECT_AUTHORITY_REQUIRED"]);
      assert.equal((await server.inject({ ...local, payload: { runtimeKind: "custom-api" } })).statusCode, 400);
      assert.equal(rechecks, 0, "cached reads and rejected requests never trigger discovery");

      const connected = await server.inject(local);
      assert.equal(connected.statusCode, 204);
      assert.equal(connected.body, "");
      assert.equal(rechecks, 1);
      recheckError = new Error("private installation detail");
      const failed = await server.inject(local);
      assert.equal(failed.statusCode, 500, "the route must await the installation check");
      assert.doesNotMatch(failed.body, /private installation detail/u);
      assert.equal(refreshes, 0, "reconnect never falls back to probing all providers");

      const refreshed = await server.inject({
        method: "POST",
        url: "/runtime/coding-agents/refresh",
        headers: { "x-orchestra-session": "session" },
      });
      assert.equal(refreshed.statusCode, 200);
      assert.equal(refreshed.json().runtimes[1].discoveryState, "checked");
      assert.equal(refreshed.json().runtimes[1].state, "unavailable", "a failed check remains distinguishable from an unchecked provider");
      assert.equal(refreshes, 1);

    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-238/NFR-SEC-001: removed prewarm route returns ordinary not found", async () => {
    const server = await buildHttpServer({
      authenticator: {

        /** Authenticate this case unconditionally so a 404 proves the old route is absent. */
        async authenticate() {
          return {
            status: "authenticated",
            subject: {
              tenantId: "local",
              subjectId: "local-user",
              method: "localSession",
            },
          };
        },
      },
      requestIds: { nextId: () => "request:2" },
      correlationIds: { nextId: () => "correlation:2" },

      /** Install readiness routes over this case's synthetic inventory and refresh callback. */
      registerRoutes(instance) {
        registerCodingAgentReadinessRoutes(instance, {
          snapshot: () => [],

          /** Supply an empty refresh result without restoring the removed prewarm route. */
          async refresh() {
            return [];
          },
        });
      },
    });
    try {
      const reconnect = await server.inject({ method: "POST", url: "/runtime/coding-agents/reconnect" });
      assert.equal(reconnect.statusCode, 204, "services without installed runtimes can reconnect");
      const response = await server.inject({
        method: "POST",
        url: "/runtime/coding-agents/prewarm",
        payload: {
          runtimeKind: "llamacpp-local",
          configuredModel: "gemma4-26b-a4b-32k",
        },
      });
      assert.equal(response.statusCode, 404);
    } finally {
      await server.close();
    }
  });
}
