/** ADR-368 phone access routes: the local human reads and changes phone access; agents never do, and the pairing link is never cached. */

import assert from "node:assert/strict";
import { buildHttpServer, createLocalSessionAuthenticator, registerRemoteChatAccessRoutes } from "../../../dist/transport/index.js";
import { RemoteChatAccessService } from "../../../dist/application/index.js";
import { parseRemoteChatAccess } from "@orchestra/schemas/wire/remote-chat-access";
import { FakeEventStore, FakeRemoteChatAccessBridge, FakeRemoteChatAccessBridges, FakeRemoteChatKeys } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const TOKEN = "remote-chat-access-route-token-of-thirty-two-bytes";
const headers = { "x-orchestra-session": TOKEN };
const HANDLE = { credentialRef: "6f1c2a8e-0b7d-4c3e-9a21-5d4f3b2c1a09", vaultVersion: 1 };
const NOW = Date.parse("2026-10-06T12:00:00.000Z");
const PAIRING_URL = `https://gateway.example/chat.html#pairingToken=${"p".repeat(43)}`;

/** A server over the real service with a scripted bridge, authenticated as the local human or as an agent. */
async function fixture({ method = "localSession" } = {}) {
  const bridge = new FakeRemoteChatAccessBridge({ pairings: [{ pairingUrl: PAIRING_URL, expiresAt: NOW + 120_000 },
    { pairingUrl: PAIRING_URL.replace("ppp", "qqq"), expiresAt: NOW + 240_000 }] });
  const keys = new FakeRemoteChatKeys();
  keys.store(HANDLE, "gateway-enrollment-key-".padEnd(44, "k"));
  let id = 0;
  const access = new RemoteChatAccessService({ events: new FakeEventStore(), clock: { now: () => new Date(NOW).toISOString() },
    ids: { nextId: () => `id-${++id}` }, settingsOwner: { tenantId: "tenant-1", subjectId: "user:owner" },
    bridges: new FakeRemoteChatAccessBridges([bridge]), keys });
  const local = createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "user:owner" });
  const server = await buildHttpServer({
    authenticator: method === "localSession" ? local
      : { authenticate: async (request) => request.authorizationHeader === "Bearer other-token"
        ? { status: "authenticated", subject: { tenantId: "tenant-1", subjectId: method === "oidc" ? "user:owner" : "attempt:1", method } }
        : { status: "denied" } },
    requestIds: { nextId: () => "request-phone-1" },
    correlationIds: { nextId: () => "correlation-phone-1" },
    registerRoutes(instance) {
      registerRemoteChatAccessRoutes(instance, { access,
        authorize: (subject, projectId) => subject.subjectId === "user:owner" && (projectId === undefined || projectId === "project-1") });
    },
  });
  return { server, access, bridge };
}

const send = (server, method, url, { payload, key } = {}) => server.inject({ method, url,
  headers: { ...headers, ...(key === undefined ? {} : { "idempotency-key": key }) }, ...(payload === undefined ? {} : { payload }) });

/** Verify the view, versioned settings, the bridge controls, typed refusals and deny-by-default authority. */
export async function verifyContract() {
  await assertContractCase("ADR-368/UI-174: the human sets phone access up, pairs a phone and turns it off, reading one authored view", async () => {
    const context = await fixture();
    try {
      const empty = await send(context.server, "GET", "/remote-chat/access");
      assert.equal(empty.statusCode, 200);
      assert.equal(empty.headers["cache-control"], "no-store");
      assert.deepEqual(parseRemoteChatAccess(empty.json()), { version: 0, keyStorage: "available", access: { state: "off" } });
      const notSetUp = await send(context.server, "POST", "/remote-chat/access", { key: "on-0", payload: { idempotencyKey: "on-0", projectId: "project-1" } });
      assert.deepEqual([notSetUp.statusCode, notSetUp.json().code], [409, "REMOTE_CHAT_ACCESS_NOT_SET_UP"]);

      const saved = await send(context.server, "PUT", "/remote-chat/access/settings", { key: "settings-1",
        payload: { expectedVersion: 0, idempotencyKey: "settings-1", gatewayOrigin: "https://gateway.example", key: HANDLE } });
      assert.equal(saved.statusCode, 200);
      assert.deepEqual(parseRemoteChatAccess(saved.json()), { version: 1, gatewayOrigin: "https://gateway.example", key: HANDLE,
        keyStorage: "available", access: { state: "off" } });

      const on = await send(context.server, "POST", "/remote-chat/access", { key: "on-1", payload: { idempotencyKey: "on-1", projectId: "project-1" } });
      assert.equal(on.statusCode, 200);
      assert.equal(on.headers["cache-control"], "no-store", "the pairing link is a credential");
      assert.deepEqual(parseRemoteChatAccess(on.json()).access, { state: "on", projectId: "project-1", connected: true, settingsChanged: false,
        pairing: { pairingUrl: PAIRING_URL, expiresAt: "2026-10-06T12:02:00.000Z" }, phones: [] });

      context.bridge.sessionList = [{ sessionId: "session-1", projectId: "project-1", pairedAt: NOW + 30_000, expiresAt: NOW + 3_630_000 }];
      const paired = parseRemoteChatAccess((await send(context.server, "GET", "/remote-chat/access")).json()).access;
      assert.deepEqual(paired, { state: "on", projectId: "project-1", connected: true, settingsChanged: false,
        phones: [{ sessionId: "session-1", pairedAt: "2026-10-06T12:00:30.000Z", expiresAt: "2026-10-06T13:00:30.000Z" }] }, "the used code is gone");

      const code = await send(context.server, "POST", "/remote-chat/access/pairings", { key: "code-1" });
      assert.equal(parseRemoteChatAccess(code.json()).access.pairing.expiresAt, "2026-10-06T12:04:00.000Z");
      const disconnected = await send(context.server, "DELETE", "/remote-chat/access/phones/session-1", { key: "disconnect-1" });
      assert.equal(disconnected.statusCode, 200);
      assert.equal(context.bridge.calls.includes("revoke:session-1"), true);
      const off = await send(context.server, "DELETE", "/remote-chat/access", { key: "off-1" });
      assert.deepEqual(parseRemoteChatAccess(off.json()).access, { state: "off" });
      assert.equal(context.bridge.closed, true);
    } finally {
      await context.server.close();
      await context.access.close();
    }
  });

  await assertContractCase("ADR-368/NFR-SEC-001: agents, unregistered projects and malformed or unkeyed requests are refused without acting", async () => {
    const requests = [["GET", "/remote-chat/access"], ["PUT", "/remote-chat/access/settings"], ["POST", "/remote-chat/access"],
      ["POST", "/remote-chat/access/pairings"], ["DELETE", "/remote-chat/access/phones/session-1"], ["DELETE", "/remote-chat/access"]]
      .map(([method, url]) => ({ method, url, headers: { authorization: "Bearer other-token", "idempotency-key": "other-1" },
        ...(method === "PUT" ? { payload: { expectedVersion: 0, idempotencyKey: "other-1", gatewayOrigin: null, key: null } }
          : method === "POST" && url === "/remote-chat/access" ? { payload: { idempotencyKey: "other-1", projectId: "project-1" } } : {}) }));
    // The server keeps agent credentials to the bridge namespace, so the routes stay invisible to them.
    for (const method of ["agentAttempt", "agentRead"]) {
      const agent = await fixture({ method });
      try {
        for (const request of requests) {
          const response = await agent.server.inject(request);
          assert.deepEqual([response.statusCode, response.json().code], [404, "RESOURCE_NOT_FOUND"], `${method} ${request.method} ${request.url}`);
        }
        assert.deepEqual(agent.bridge.calls, []);
      } finally { await agent.server.close(); }
    }
    // Any other credential reaches the routes, which accept only the local human session.
    const signIn = await fixture({ method: "oidc" });
    try {
      for (const request of requests) {
        const response = await signIn.server.inject(request);
        assert.deepEqual([response.statusCode, response.json().code], [403, "REMOTE_CHAT_ACCESS_AUTHORITY_REQUIRED"], `${request.method} ${request.url}`);
      }
      assert.deepEqual(signIn.bridge.calls, []);
    } finally { await signIn.server.close(); }

    const context = await fixture();
    try {
      await send(context.server, "PUT", "/remote-chat/access/settings", { key: "settings-1",
        payload: { expectedVersion: 0, idempotencyKey: "settings-1", gatewayOrigin: "https://gateway.example", key: HANDLE } });
      const other = await send(context.server, "POST", "/remote-chat/access", { key: "on-2", payload: { idempotencyKey: "on-2", projectId: "project-2" } });
      assert.deepEqual([other.statusCode, other.json().code], [403, "REMOTE_CHAT_ACCESS_AUTHORITY_REQUIRED"], "only a registered project can be shared");
      for (const request of [
        { method: "PUT", url: "/remote-chat/access/settings", key: "mismatch", payload: { expectedVersion: 1, idempotencyKey: "other", gatewayOrigin: null, key: null } },
        { method: "PUT", url: "/remote-chat/access/settings", key: "extra", payload: { expectedVersion: 1, idempotencyKey: "extra", gatewayOrigin: null, key: null, label: "x" } },
        { method: "POST", url: "/remote-chat/access", payload: { idempotencyKey: "unkeyed", projectId: "project-1" } },
        { method: "POST", url: "/remote-chat/access/pairings" },
        { method: "DELETE", url: "/remote-chat/access" },
        { method: "GET", url: "/remote-chat/access?debug=1" },
      ]) {
        const response = await send(context.server, request.method, request.url, request);
        assert.deepEqual([response.statusCode, response.json().code], [400, "REMOTE_CHAT_ACCESS_REQUEST_INVALID"], `${request.method} ${request.url}`);
      }
      const address = await send(context.server, "PUT", "/remote-chat/access/settings", { key: "address",
        payload: { expectedVersion: 1, idempotencyKey: "address", gatewayOrigin: "http://gateway.example", key: HANDLE } });
      assert.deepEqual([address.statusCode, address.json().code], [400, "REMOTE_CHAT_GATEWAY_ADDRESS_INVALID"]);
      const offCode = await send(context.server, "POST", "/remote-chat/access/pairings", { key: "code-off" });
      assert.deepEqual([offCode.statusCode, offCode.json().code], [409, "REMOTE_CHAT_ACCESS_OFF"]);
      assert.deepEqual(context.bridge.calls, [], "no refused request reached the gateway");
    } finally {
      await context.server.close();
      await context.access.close();
    }
  });
}
