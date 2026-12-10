/** FR-REMOTE-010/UI-174 gateway HTTP authority, bounded forwarding and static-host security checks. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRemoteChatGateway } from "../../../dist/transport/remote-chat-gateway.js";
import { startRemoteChatGateway } from "../../../dist/composition/remote-chat/gateway-main.js";
import { FakeRemoteChatClock, FakeRemoteChatIds, FakeRemoteChatSecrets } from "../../../../testkit/src/fake-remote-chat.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const origin = "https://chat.example";
const enrollmentKey = "fixture-operator-enrollment-credential";
const base = "/remote-chat/v1";
const headers = token => ({ authorization: `Bearer ${token}`, origin });

async function fixture() {
  const clock = new FakeRemoteChatClock(1_700_000_000_000);
  const app = await buildRemoteChatGateway({ publicOrigin: origin, clock,
    ids: new FakeRemoteChatIds(), secrets: new FakeRemoteChatSecrets(),
    authorizeEnrollment: value => value === enrollmentKey,
    loadAsset: async path => path === "/chat.html" ? { contentType: "text/html", bytes: new TextEncoder().encode("<!doctype html><title>Chat fixture</title>") } : undefined,
  });
  const enroll = await app.inject({ method: "POST", url: `${base}/computers`, headers: headers(enrollmentKey), payload: { installationId: "installation-one", label: "My computer" } });
  assert.equal(enroll.statusCode, 200);
  const computer = enroll.json();
  const pairing = await app.inject({ method: "POST", url: `${base}/computers/${computer.computerId}/pairings`, headers: headers(computer.computerToken), payload: { projectId: "project-one" } });
  const redeemed = await app.inject({ method: "POST", url: `${base}/sessions`, headers: { origin }, payload: { pairingToken: pairing.json().pairingToken } });
  assert.equal(redeemed.statusCode, 200);
  return { app, clock, computer, session: redeemed.json() };
}

export async function verifyContract() {
  await assertContractCase("NFR-SEC-001: every desktop and browser route denies missing/wrong credential audience", async () => {
    const { app, clock, computer, session } = await fixture();
    try {
      for (const [method, url, payload] of [
        ["POST", `${base}/computers`, { installationId: "other", label: "Other" }],
        ["POST", `${base}/computers/${computer.computerId}/pairings`, { projectId: "other" }],
        ["POST", `${base}/computers/${computer.computerId}/poll`, { connectionId: "connection-one" }],
        ["POST", `${base}/computers/${computer.computerId}/authorize`, { connectionId: "connection-one", sessionId: session.sessionId, requestId: "one" }],
        ["POST", `${base}/computers/${computer.computerId}/results`, {}],
        ["GET", `${base}/computers/${computer.computerId}/sessions`],
        ["DELETE", `${base}/computers/${computer.computerId}/sessions/${session.sessionId}`],
        ["DELETE", `${base}/computers/${computer.computerId}`],
        ["GET", `${base}/connection`], ["DELETE", `${base}/sessions`],
        ["POST", `${base}/requests`, { requestId: "request-one", operation: "snapshot" }],
      ]) {
        const options = { method, url, headers: { origin }, ...(payload === undefined ? {} : { payload }) };
        assert.equal((await app.inject(options)).statusCode, 401, `${method} ${url}`);
        assert.equal((await app.inject({ ...options, headers: headers("fixture-invalid-remote-credential") })).statusCode, 401);
      }
      assert.equal((await app.inject({ method: "GET", url: `${base}/connection`, headers: headers(computer.computerToken) })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: `${base}/computers/${computer.computerId}/sessions`, headers: headers(session.sessionToken) })).statusCode, 401);
    } finally { await app.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("NFR-SEC-001: pairing exchange is single-use and browser origins/query credentials are denied", async () => {
    const { app, clock, computer, session } = await fixture();
    try {
      const issued = await app.inject({ method: "POST", url: `${base}/computers/${computer.computerId}/pairings`, headers: headers(computer.computerToken), payload: { projectId: "project-one" } });
      const exchange = { method: "POST", url: `${base}/sessions`, headers: { origin }, payload: { pairingToken: issued.json().pairingToken } };
      assert.equal((await app.inject({ ...exchange, headers: {} })).statusCode, 403);
      assert.equal((await app.inject({ ...exchange, headers: { origin: "https://attacker.example" } })).statusCode, 403);
      assert.equal((await app.inject(exchange)).statusCode, 200);
      assert.equal((await app.inject(exchange)).statusCode, 401);
      for (const attempted of [
        { origin: "https://attacker.example" }, { origin, "sec-fetch-site": "cross-site" },
      ]) assert.equal((await app.inject({ method: "GET", url: `${base}/connection`, headers: { ...headers(session.sessionToken), ...attempted } })).statusCode, 403);
      assert.equal((await app.inject({ method: "OPTIONS", url: `${base}/requests`, headers: { origin } })).statusCode, 403);
      assert.equal((await app.inject({ method: "GET", url: `${base}/connection?token=never-allowed`, headers: headers(session.sessionToken) })).statusCode, 400);
      assert.equal((await app.inject({ method: "GET", url: `${base}/connection`, headers: { origin, cookie: `session=${session.sessionToken}` } })).statusCode, 401);
    } finally { await app.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("FR-REMOTE-010: offline/unknown routes, caller scope injection and arbitrary operations never forward", async () => {
    const { app, clock, session } = await fixture();
    try {
      const request = { method: "POST", url: `${base}/requests`, headers: headers(session.sessionToken), payload: { requestId: "request-one", operation: "snapshot" } };
      assert.equal((await app.inject(request)).json().code, "COMPUTER_OFFLINE");
      for (const payload of [
        { ...request.payload, projectId: "other" }, { ...request.payload, route: "/local/service/stop" },
        { ...request.payload, operation: "executeShell" }, { ...request.payload, url: "http://127.0.0.1:1" },
      ]) assert.equal((await app.inject({ ...request, payload })).statusCode, 400);
      assert.equal((await app.inject({ method: "POST", url: "/local/service/stop", headers: headers(session.sessionToken), payload: {} })).statusCode, 404);
      assert.equal((await app.inject({ ...request, payload: { ...request.payload, payload: { content: "x".repeat(256 * 1024) } } })).statusCode, 413);
    } finally { await app.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("FR-REMOTE-010/NFR-REL-001: gateway round-trip preserves original fences/local refusal and authorizes current delivery", async () => {
    const { app, clock, computer, session } = await fixture();
    try {
      const computerBase = `${base}/computers/${computer.computerId}`;
      const polling = app.inject({ method: "POST", url: `${computerBase}/poll`, headers: headers(computer.computerToken), payload: { connectionId: "connection-one" } });
      await new Promise(setImmediate);
      const original = { requestId: "request-one", operation: "send", payload: { expectedVersion: 4, idempotencyKey: "unchanged-command-key", content: "fixture message" } };
      const response = app.inject({ method: "POST", url: `${base}/requests`, headers: headers(session.sessionToken), payload: original });
      const poll = await polling;
      assert.equal(poll.statusCode, 200);
      const [delivery] = poll.json().requests;
      assert.deepEqual(delivery.payload, original.payload);
      assert.equal(delivery.projectId, "project-one");
      const authorization = await app.inject({ method: "POST", url: `${computerBase}/authorize`, headers: headers(computer.computerToken), payload: { connectionId: "connection-one", sessionId: session.sessionId, requestId: delivery.requestId } });
      assert.equal(authorization.statusCode, 200);
      const result = await app.inject({ method: "POST", url: `${computerBase}/results`, headers: headers(computer.computerToken), payload: { connectionId: "connection-one", result: { sessionId: session.sessionId, requestId: delivery.requestId, status: 409, body: { code: "LOCAL_VERSION_CONFLICT" } } } });
      assert.equal(result.statusCode, 200);
      const finished = await response;
      assert.equal(finished.statusCode, 200);
      assert.deepEqual(finished.json(), { requestId: "request-one", status: 409, body: { code: "LOCAL_VERSION_CONFLICT" } });
      assert.equal((await app.inject({ method: "POST", url: `${base}/requests`, headers: headers(session.sessionToken), payload: original })).json().code, "REMOTE_CHAT_REQUEST_ALREADY_SUBMITTED");
      assert.equal((await app.inject({ method: "DELETE", url: `${base}/sessions`, headers: headers(session.sessionToken) })).statusCode, 200);
      assert.equal((await app.inject({ method: "GET", url: `${base}/connection`, headers: headers(session.sessionToken) })).statusCode, 401);
    } finally { await app.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("UI-174/NFR-SEC-001: static host serves only chat/build assets with restrictive CSP and no-store", async () => {
    const { app, clock } = await fixture();
    try {
      const home = await app.inject({ method: "GET", url: "/" });
      assert.equal(home.statusCode, 200); assert.match(home.body, /Chat fixture/u);
      assert.equal(home.headers["cache-control"], "no-store");
      assert.equal(home.headers["referrer-policy"], "no-referrer");
      assert.equal(home.headers["x-content-type-options"], "nosniff");
      assert.match(home.headers["content-security-policy"], /connect-src 'self'/u);
      assert.match(home.headers["content-security-policy"], /img-src 'self' data: blob:/u);
      assert.doesNotMatch(home.headers["content-security-policy"], /img-src[^;]*(?:https:|http:|\*)/u);
      assert.doesNotMatch(home.headers["content-security-policy"], /unsafe-inline|unsafe-eval/u);
      assert.equal(home.headers["access-control-allow-origin"], undefined);
      for (const path of ["/index.html", "/.env", "/assets/../../.env", "/assets/source.map", "/remote-chat/v1/secrets"]) assert.equal((await app.inject({ method: "GET", url: path })).statusCode, 404);
    } finally { await app.close(); assert.equal(clock.pendingCount, 0); }
  });
  await assertContractCase("NFR-SEC-001: non-TLS hosting is explicit and limited to local development origins", async () => {
    const common = { clock: new FakeRemoteChatClock(), ids: new FakeRemoteChatIds(), secrets: new FakeRemoteChatSecrets(), authorizeEnrollment: () => false };
    for (const publicOrigin of ["http://chat.example", "https://chat.example/path", "https://user@chat.example", "https://chat.example/?token=bad"]) {
      await assert.rejects(buildRemoteChatGateway({ ...common, publicOrigin, allowInsecureLoopback: true }));
    }
    await assert.rejects(buildRemoteChatGateway({ ...common, publicOrigin: "http://127.0.0.1:8787" }));
    const app = await buildRemoteChatGateway({ ...common, publicOrigin: "http://127.0.0.1:8787", allowInsecureLoopback: true });
    await app.close();
  });
  await assertContractCase("ADR-368/NFR-SEC-001: a deployed gateway reads its key from a mounted secret file, never from both sources", async () => {
    const folder = await mkdtemp(join(tmpdir(), "orchestra-gateway-key-"));
    const keyFile = join(folder, "enrollment_key");
    const key = "mounted-secret-enrollment-key-".padEnd(44, "m");
    await writeFile(keyFile, `${key}\n`);
    const environment = { ORCHESTRA_REMOTE_CHAT_PUBLIC_ORIGIN: origin, ORCHESTRA_REMOTE_CHAT_PORT: "0", ORCHESTRA_REMOTE_CHAT_STATIC_ROOT: folder };
    try {
      const app = await startRemoteChatGateway({ ...environment, ORCHESTRA_REMOTE_CHAT_ENROLLMENT_KEY_FILE: keyFile });
      try {
        const enroll = (token) => app.inject({ method: "POST", url: `${base}/computers`, headers: headers(token), payload: { installationId: "installation-file", label: "Desktop" } });
        assert.equal((await enroll(`${key}\n`.trim())).statusCode, 200, "the file's closing line break is not part of the key");
        assert.equal((await enroll(`${key}x`)).statusCode, 401);
      } finally { await app.close(); }
      await assert.rejects(startRemoteChatGateway({ ...environment, ORCHESTRA_REMOTE_CHAT_ENROLLMENT_KEY_FILE: keyFile, ORCHESTRA_REMOTE_CHAT_ENROLLMENT_KEY: key }),
        /REMOTE_CHAT_CONFIGURATION_REQUIRED/u);
      await assert.rejects(startRemoteChatGateway({ ...environment, ORCHESTRA_REMOTE_CHAT_ENROLLMENT_KEY_FILE: join(folder, "missing") }),
        /REMOTE_CHAT_CONFIGURATION_REQUIRED/u);
      await writeFile(keyFile, "too-short\n");
      await assert.rejects(startRemoteChatGateway({ ...environment, ORCHESTRA_REMOTE_CHAT_ENROLLMENT_KEY_FILE: keyFile }), /REMOTE_CHAT_CONFIGURATION_REQUIRED/u);
    } finally { await rm(folder, { recursive: true, force: true }); }
  });
}
