/** Native credential client wire contract against a loopback broker stub; no OS vault is accessed. */

import assert from "node:assert/strict";
import { createServer } from "node:net";
import {
  NativeRemotePairingCredentialStore,
  nativeRemoteChatKeysFromEnvironment,
} from "../../../../dist/infrastructure/remote/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify broker authentication, secret copying, handle materialization and idempotent deletion. */
export async function verifyContract() {
  const token = "native-broker-test-token-".padEnd(64, "x");

  await assertContractCase("FR-REMOTE-008: native broker client keeps secrets behind exact authenticated handles", async (t) => {
    let record;
    const server = createServer((socket) => {
      const chunks = [];
      socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      socket.on("end", () => {
        const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        assert.equal(request.token, token);
        if (request.operation === "create") {
          record = {
            credentialRef: "00000000-0000-4000-8000-000000000001",
            vaultVersion: 1,
            secretBase64: request.secretBase64,
          };
          socket.end(`${JSON.stringify({
            status: "ok",
            credentialRef: record.credentialRef,
            vaultVersion: record.vaultVersion,
          })}\n`);
          return;
        }
        if (record === undefined || request.credentialRef !== record.credentialRef) {
          socket.end('{"status":"error","code":"CREDENTIAL_UNAVAILABLE"}\n');
          return;
        }
        if (request.operation === "materialize") {
          socket.end(`${JSON.stringify({
            status: "ok",
            secretBase64: record.secretBase64,
          })}\n`);
          return;
        }
        record = undefined;
        socket.end('{"status":"ok"}\n');
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const store = new NativeRemotePairingCredentialStore({
      port: address.port,
      token,
    });

    const input = new Uint8Array(32).fill(11);
    const handle = await store.create(input);
    input.fill(99);
    assert.deepEqual(await store.materialize(handle), new Uint8Array(32).fill(11));
    assert.equal(await store.delete(handle), "deleted");
    assert.equal(await store.delete(handle), "missing");
  });

  await assertContractCase("ADR-368/NFR-SEC-001: the gateway key is read by exact reference and version, and only a key the gateway accepts comes back", async (t) => {
    const stored = new Map();
    const requests = [];
    const server = createServer((socket) => {
      const chunks = [];
      socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      socket.on("end", () => {
        const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        requests.push({ operation: request.operation, credentialRef: request.credentialRef, vaultVersion: request.vaultVersion });
        const secret = stored.get(`${request.credentialRef}@${request.vaultVersion}`);
        socket.end(secret === undefined ? '{"status":"error","code":"CREDENTIAL_UNAVAILABLE"}\n'
          : `${JSON.stringify({ status: "ok", secretBase64: Buffer.from(secret).toString("base64") })}\n`);
      });
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const keys = nativeRemoteChatKeysFromEnvironment({ ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT: String(address.port), ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN: token });
    assert.ok(keys !== undefined);
    assert.equal(nativeRemoteChatKeysFromEnvironment({}), undefined, "without the shell's broker there is no key storage");
    const handle = (n) => ({ credentialRef: `00000000-0000-4000-8000-00000000000${n}`, vaultVersion: 2 });
    const key = "pasted-gateway-key-".padEnd(44, "g");
    stored.set(`${handle(1).credentialRef}@2`, ` ${key}\r\n`);
    stored.set(`${handle(2).credentialRef}@2`, "short");
    stored.set(`${handle(3).credentialRef}@2`, `${"x".repeat(20)} ${"y".repeat(20)}`);
    stored.set(`${handle(4).credentialRef}@2`, new Uint8Array(32).fill(7));
    assert.equal(await keys.read(handle(1)), key, "surrounding spaces from a paste are not part of the key");
    for (const n of [2, 3, 4]) await assert.rejects(keys.read(handle(n)), (error) => error.code === "REMOTE_CHAT_KEY_INVALID", `stored value ${n}`);
    await assert.rejects(keys.read({ ...handle(1), vaultVersion: 1 }), (error) => error.code === "CREDENTIAL_UNAVAILABLE", "a replaced key is not read");
    await assert.rejects(keys.read({ credentialRef: "not-a-reference", vaultVersion: 2 }), (error) => error.code !== undefined);
    assert.deepEqual(requests[0], { operation: "materialize", credentialRef: handle(1).credentialRef, vaultVersion: 2 });
  });
}
