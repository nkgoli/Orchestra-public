/** Remote worker administration route contracts with recording enrollment and discovery ports. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  registerRemoteWorkerRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Check human-only administration, exact command forwarding and validation before discovery or enrollment effects. */
export async function verifyContract() {
  await assertContractCase("FR-REMOTE-002/006: remote worker enrollment controls are authenticated and human-addressed", async () => {
    const calls = [];
    const worker = {
      nodeId: "worker:11111111-1111-4111-8111-111111111111",
      displayName: "Studio computer",
      enrollmentStatus: "enrolled",
      connectionState: "online",
      runtimeProfiles: [{
        runtimeId: "codex",
        capabilityId: "codex-capability",
        runtimeKind: "codex-cli",
        displayName: "Codex",
        configuredModel: "gpt-5.6-sol",
        version: "1.0.0",
      }],
      lastConnectedAt: "2026-08-27T00:00:00.000Z",
    };
    const sharingProfile = {
      ...worker.runtimeProfiles[0],
      qualificationStatus: "qualified",
      reasonCode: "REMOTE_SHARE_QUALIFIED",
      evaluatedAt: "2026-08-28T12:00:00.000Z",
      expiresAt: "2026-09-04T12:00:00.000Z",
    };
    const server = await buildHttpServer({
      authenticator: {

        /** Require the fixture local-session header. */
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
      requestIds: { nextId: () => "request:remote-workers" },
      correlationIds: { nextId: () => "correlation:remote-workers" },

      /** Install remote-worker routes with this case's admission rule and synthetic operations. */
      registerRoutes(instance) {
        registerRemoteWorkerRoutes(instance, {

          /** Capture the advertised host and return a synthetic pairing code. */
          async pairingCode(host) {
            calls.push(["pair", host]);
            return "a".repeat(32);
          },

          /** Capture the submitted pairing code and return the enrolled worker fixture. */
          async importAndApprove(code) {
            calls.push(["enroll", code]);
            return worker;
          },

          /** Record listing and return one enrolled worker. */
          async listWorkers() {
            calls.push(["list"]);
            return [worker];
          },

          /** Record the read and return one synthetic qualified profile. */
          async sharingProfiles() {
            calls.push(["sharingProfiles"]);
            return [sharingProfile];
          },

          /** Return synthetic nearby-worker metadata without broadcasting on the network. */
          async scanNearbyWorkers() {
            calls.push(["scan"]);
            return {
              localDiscoveryId: "11111111aaaa",
              nearby: [{
                discoveryId: "22222222bbbb",
                displayName: "Orchestra computer BBBB",
                address: "192.168.1.20",
                lastSeenAt: "2026-08-28T12:00:00.000Z",
              }],
            };
          },

          /** Capture the exact worker ID selected for revocation. */
          async revoke(nodeId) {
            calls.push(["revoke", nodeId]);
          },

          /** Record an explicit stop-sharing command. */
          async stopSharing() {
            calls.push(["stop"]);
          },
        }, { authorize: (subject) => subject.method === "localSession" });
      },
    });
    try {
      assert.equal((await server.inject({ method: "GET", url: "/runtime/remote-workers" })).statusCode, 401);
      const headers = { "x-orchestra-session": "session" };
      assert.deepEqual((await server.inject({
        method: "GET",
        url: "/runtime/remote-workers",
        headers,
      })).json(), { workers: [worker] });
      assert.deepEqual((await server.inject({
        method: "GET",
        url: "/runtime/remote-workers/sharing-profiles",
        headers,
      })).json(), { profiles: [sharingProfile] });
      assert.equal((await server.inject({
        method: "POST",
        url: "/runtime/remote-workers/nearby-scan",
        headers,
        payload: {},
      })).statusCode, 200);
      assert.equal((await server.inject({
        method: "POST",
        url: "/runtime/remote-workers/pairing-code",
        headers,
        payload: { advertiseHost: "worker.local" },
      })).statusCode, 200);
      // Invalid host shape or length must not reach pairing-code generation.
      for (const advertiseHost of ["a".repeat(254), "", 42, ["worker.local"]]) {
        assert.equal((await server.inject({
          method: "POST",
          url: "/runtime/remote-workers/pairing-code",
          headers,
          payload: { advertiseHost },
        })).statusCode, 400, JSON.stringify(advertiseHost));
      }
      assert.equal((await server.inject({
        method: "POST",
        url: "/runtime/remote-workers/enroll",
        headers,
        payload: { pairingCode: "b".repeat(32) },
      })).statusCode, 201);
      assert.equal((await server.inject({
        method: "POST",
        url: `/runtime/remote-workers/${encodeURIComponent(worker.nodeId)}/revoke`,
        headers,
      })).statusCode, 204);
      assert.equal((await server.inject({
        method: "POST",
        url: "/runtime/remote-workers/stop-sharing",
        headers,
      })).statusCode, 204);
      assert.deepEqual(calls, [
        ["list"],
        ["sharingProfiles"],
        ["scan"],
        ["pair", "worker.local"],
        ["enroll", "b".repeat(32)],
        ["revoke", worker.nodeId],
        ["stop"],
      ]);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("remote worker controls reject expanded or malformed commands", async () => {
    const server = await buildHttpServer({
      authenticator: {

        /** Authenticate as a local human so malformed command tests reach validation. */
        async authenticate() {
          return {
            status: "authenticated",
            subject: { tenantId: "local", subjectId: "local-user", method: "localSession" },
          };
        },
      },
      requestIds: { nextId: () => "request:invalid-remote-worker" },
      correlationIds: { nextId: () => "correlation:invalid-remote-worker" },

      /** Install remote-worker routes with this case's admission rule and synthetic operations. */
      registerRoutes(instance) {
        registerRemoteWorkerRoutes(instance, {

          /** Provide an unused pairing result for the malformed-input fixture. */
          async pairingCode() { return "unused"; },

          /** Fail if malformed enrollment reaches the import port. */
          async importAndApprove() { throw new Error("unused"); },

          /** Provide an empty worker inventory for validation-only cases. */
          async listWorkers() { return []; },

          /** Provide no sharing profiles in validation-only cases. */
          async sharingProfiles() { return []; },

          /** Fail if malformed scan input reaches discovery. */
          async scanNearbyWorkers() { throw new Error("unused"); },

          /** Provide the unused revoke port for malformed-ID validation. */
          async revoke() {},

          /** Provide an inert stop port for validation-only cases. */
          async stopSharing() {},
        }, { authorize: (subject) => subject.method === "localSession" });
      },
    });
    try {
      assert.equal((await server.inject({
        method: "POST",
        url: "/runtime/remote-workers/nearby-scan",
        payload: { automaticTrust: true },
      })).statusCode, 400);
      assert.equal((await server.inject({
        method: "POST",
        url: "/runtime/remote-workers/pairing-code",
        payload: { advertiseHost: null, automaticTrust: true },
      })).statusCode, 400);
      assert.equal((await server.inject({
        method: "POST",
        url: "/runtime/remote-workers/enroll",
        payload: { pairingCode: "short" },
      })).statusCode, 400);
      assert.equal((await server.inject({
        method: "POST",
        url: "/runtime/remote-workers/not-a-worker/revoke",
      })).statusCode, 400);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("NFR-SEC-001: agent bearer tokens cannot reach remote pairing administration", async () => {
    let calls = 0;
    const server = await buildHttpServer({
      authenticator: {

        /** Authenticate only the fixture agent attempt to test administrative denial. */
        async authenticate(request) {
          return request.authorizationHeader === "Bearer agent-token"
            ? {
                status: "authenticated",
                subject: {
                  tenantId: "local",
                  subjectId: "attempt:one",
                  method: "agentAttempt",
                },
              }
            : { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:agent-remote-worker" },
      correlationIds: { nextId: () => "correlation:agent-remote-worker" },

      /** Install remote-worker routes with this case's admission rule and synthetic operations. */
      registerRoutes(instance) {
        registerRemoteWorkerRoutes(instance, {

          /** Count forbidden pairing calls so accidental disclosure is observable. */
          async pairingCode() { calls += 1; return "secret-must-not-be-returned"; },

          /** Count and reject any enrollment reached by the denied agent. */
          async importAndApprove() { calls += 1; throw new Error("unreachable"); },

          /** Count any inventory access by the denied agent. */
          async listWorkers() { calls += 1; return []; },

          /** Count any sharing-profile access by the denied agent. */
          async sharingProfiles() { calls += 1; return []; },

          /** Count and reject any discovery reached by the denied agent. */
          async scanNearbyWorkers() { calls += 1; throw new Error("unreachable"); },

          /** Count any revocation reached by the denied agent. */
          async revoke() { calls += 1; },

          /** Count any sharing shutdown reached by the denied agent. */
          async stopSharing() { calls += 1; },
        }, { authorize: () => false });
      },
    });
    try {
      const headers = { authorization: "Bearer agent-token" };
      for (const request of [
        { method: "GET", url: "/runtime/remote-workers" },
        { method: "POST", url: "/runtime/remote-workers/pairing-code", payload: {} },
        { method: "POST", url: "/runtime/remote-workers/stop-sharing", payload: {} },
      ]) {
        const response = await server.inject({ ...request, headers });
        assert.equal(response.statusCode, 404);
        assert.equal(response.json().code, "RESOURCE_NOT_FOUND");
      }
      assert.equal(calls, 0);
    } finally {
      await server.close();
    }
  });
}
