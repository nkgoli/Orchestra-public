import { registerServiceMaintenanceRoutes } from "../../../dist/transport/service-maintenance-routes.js";
/** Authenticated service handshake contracts for identity, version range and declared capabilities. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  registerHandshakeRoutes,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Check handshake response shape, cache prevention and changed process identity using injected HTTP requests. */
export async function verifyContract() {
  const TOKEN = "handshake-test-token-with-thirty-two-bytes";

  const IDENTITY = {
    instanceId: "instance-1",
    startGeneration: 3,
    serviceVersion: "0.4.0",
    contractVersion: "1.2.0",
    supportedContractRange: { min: "1.0.0", max: "1.4.0" },
    schema: { baseline: "schemas-v1.0.0", version: "1.3.0" },
    capabilities: { committedFeed: true, provisionalFeed: false },
  };

  /** Create a server with the real local-session authenticator and a selected fixture identity. */
  async function buildServer(identity = IDENTITY) {
    return buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: TOKEN,
        tenantId: "tenant-1",
        subjectId: "subject-1",
      }),
      requestIds: { nextId: () => "request-1" },
      correlationIds: { nextId: () => "correlation-1" },
      registerRoutes: (server) => {
        registerHandshakeRoutes(server, { identity: () => identity });
      },
    });
  }

  await assertContractCase("P10BROKERREBIND-01/NFR-SEC-001: native broker replacement authenticates and fences service identity", async () => {
    let calls = 0, refuse = false;
    const old = "native-broker-" + "a".repeat(32), next = "native-broker-" + "b".repeat(32);
    const server = await buildHttpServer({ authenticator: createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "subject-1" }),
      requestIds: { nextId: () => "request-1" }, correlationIds: { nextId: () => "correlation-1" },
      registerRoutes: server => registerServiceMaintenanceRoutes(server, { instanceId: "instance-1", busy: () => true, fence() {}, stop() {},
        brokerInstanceId: () => old, async rebindBroker(broker, expected) { if (refuse) throw new Error("offline"); calls++; assert.equal(expected, old); assert.equal(broker.instanceId, next); } }) });
    const body = { instanceId: "instance-1", expectedBrokerInstanceId: old, broker: { port: 1234, token: "42".repeat(32), instanceId: next } };
    const send = (payload = body, headers = { "x-orchestra-session": TOKEN }) => server.inject({ method: "POST", url: "/local/service/credential-broker", headers, payload });
    try {
      assert.equal((await send(body, {})).statusCode, 401);
      assert.notEqual((await send(body, { "x-orchestra-session": TOKEN, origin: "http://localhost" })).statusCode, 200);
      assert.equal((await send({ ...body, instanceId: "stale" })).statusCode, 409);
      assert.equal((await send({ ...body, broker: { ...body.broker, port: 65536 } })).statusCode, 400);
      assert.equal((await send({ ...body, extra: true })).statusCode, 400);
      assert.equal(calls, 0);
      refuse = true; assert.equal((await send()).statusCode, 409); assert.equal(calls, 0);
      refuse = false; const result = await send(); assert.equal(result.statusCode, 200); assert.equal(result.json().brokerInstanceId, next); assert.equal(calls, 1);
    } finally { await server.close(); }
  });
  await assertContractCase("ADR-021 §6: the handshake reports identity, contract range, and explicit capabilities", async () => {
    const server = await buildServer();
    try {
      const response = await server.inject({
        method: "GET",
        url: "/handshake",
        headers: { "x-orchestra-session": TOKEN },
      });

      assert.equal(response.statusCode, 200);
      const body = response.json();
      assert.equal(body.instanceId, "instance-1");
      assert.equal(body.startGeneration, 3);
      assert.equal(body.serviceVersion, "0.4.0");
      assert.equal(body.contractVersion, "1.2.0");
      assert.deepEqual(body.supportedContractRange, { min: "1.0.0", max: "1.4.0" });
      assert.deepEqual(body.schema, {
        baseline: "schemas-v1.0.0",
        version: "1.3.0",
      });
      // Capabilities are explicit flags; the client never infers them from a version.
      assert.equal(body.capabilities.committedFeed, true);
      assert.equal(body.capabilities.provisionalFeed, false);
      // Process identity must be read fresh, not served from a cache.
      assert.equal(response.headers["cache-control"], "no-store");
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-021 §6: rendezvous presence alone is not identity — the handshake is authenticated", async () => {
    const server = await buildServer();
    try {
      const anonymous = await server.inject({ method: "GET", url: "/handshake" });
      assert.equal(anonymous.statusCode, 401);

      const wrongToken = await server.inject({
        method: "GET",
        url: "/handshake",
        headers: { "x-orchestra-session": "not-the-session-token-at-all-padding" },
      });
      assert.equal(wrongToken.statusCode, 401);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-021 §6: a restarted process reports a new instance identity", async () => {
    const restarted = {
      ...IDENTITY,
      instanceId: "instance-2",
      startGeneration: 4,
    };
    const server = await buildServer(restarted);
    try {
      const response = await server.inject({
        method: "GET",
        url: "/handshake",
        headers: { "x-orchestra-session": TOKEN },
      });
      const body = response.json();
      // This route exposes the replacement identity; client cache handling is tested separately.
      assert.equal(body.instanceId, "instance-2");
      assert.equal(body.startGeneration, 4);
    } finally {
      await server.close();
    }
  });
}
