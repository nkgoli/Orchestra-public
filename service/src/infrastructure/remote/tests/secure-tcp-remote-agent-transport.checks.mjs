/** Encrypted remote transport contracts over loopback sockets with fake agent backends. */

import assert from "node:assert/strict";
import { createHash, createHmac, createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import {
  SecureTcpRemoteAgentBackendTransport,
  FilesystemRemoteWorkerResultWorkspace,
  RemoteWorkerBridgeProxy,
  startSecureRemoteAgentWorkerServer,
} from "../../../../dist/infrastructure/remote/index.js";
import {
  FakeAgentBackend,
  agentTaskManifest,
} from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify authenticated event delivery, credential isolation, frame bounds, workspace transfer and bridge routing. */
export async function verifyContract() {
  const now = 1_787_846_400_000;
  const route = {
    organizationId: "org-secure-transport",
    projectId: "project-secure-transport",
    workerNodeId: "node-secure-transport",
    workerPeerId: "worker-peer-secure-transport",
    runtimeId: "fake-runtime",
    leaseId: "lease-secure-transport",
    leaseGeneration: 1,
    contextGrantSha256: `sha256:${"a".repeat(64)}`,
    capabilityId: "fake-native-coding-agent",
    runtimeConfigurationSha256: `sha256:${"b".repeat(64)}`,
  };

  /** Wrap a command in the fixed route with a unique command and idempotency suffix. */
  function envelope(command, suffix) {
    return {
      route,
      commandId: `command-${suffix}`,
      idempotencyKey: `idempotency-${suffix}`,
      command,
    };
  }

  /** Build a start request bound to the secure-transport fixture manifest and capability. */
  function request() {
    const manifest = agentTaskManifest();
    return {
      requestId: "request-secure-transport",
      idempotencyKey: "request-secure-transport",
      capabilityId: route.capabilityId,
      binding: {
        tenantId: "tenant-secure-transport",
        projectId: route.projectId,
        taskId: "task-secure-transport",
        attemptId: manifest.workspace.attemptId,
        workReceiptId: "receipt-secure-transport",
      },
      receipt: {
        contextReceiptId: manifest.contextReceiptId,
        correlationId: "correlation-secure-transport",
        causationId: "event-secure-transport",
      },
      manifest,
      instruction: "Complete the bounded remote task.",
      instructionDigest: `sha256:${"c".repeat(64)}`,
    };
  }

  /** Hash fixture bytes or text using the digest format required by remote packages. */
  function sha256(value) {
    return `sha256:${createHash("sha256").update(value).digest("hex")}`;
  }

  await assertContractCase("FR-REMOTE-002/006/007: mutually authenticated encrypted transport carries live AgentBackend events", async (t) => {
    const secret = randomBytes(32);
    const worker = new FakeAgentBackend({ backendId: "remote-agent-backend" });
    worker.enqueueStartEvents([
      { type: "MessageDelta", text: "remote work is live", provisional: true },
    ]);
    const server = await startSecureRemoteAgentWorkerServer({
      host: "127.0.0.1",
      port: 0,
      originPeerId: "origin-peer-secure-transport",
      workerPeerId: route.workerPeerId,
      sharedSecret: secret,
      backend: worker,
      authorize: async () => "authorized",
      nowUnixMs: () => now,
    });
    t.after(() => server.close());
    const transport = new SecureTcpRemoteAgentBackendTransport({
      resolve: async () => ({
        host: server.host,
        port: server.port,
        originPeerId: "origin-peer-secure-transport",
        workerPeerId: route.workerPeerId,
        sharedSecret: secret,
      }),
    }, { nowUnixMs: () => now });

    const health = await transport.invoke(envelope({ kind: "health" }, "health"));
    assert.equal(health.kind, "health");
    assert.equal(health.health.status, "ready");
    const started = await transport.invoke(envelope({ kind: "start", request: request() }, "start"));
    assert.equal(started.kind, "session");
    const events = [];
    for await (const event of transport.events({
      route,
      sessionId: started.session.sessionId,
      afterSequence: 0,
    })) {
      events.push(event);
    }
    assert.deepEqual(events.map(({ type }) => type), ["SessionStarted", "MessageDelta"]);
    assert.equal(events[1].text, "remote work is live");
    // An authenticated event subscriber must not hold server shutdown hostage.
    let entered, release;
    const waiting = new Promise(resolve => { entered = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    worker.events = async function* () { entered(); await blocked; };
    const held = await openRemoteRequest(server, secret, "origin-peer-secure-transport", route, now,
      { type: "events", route, sessionId: started.session.sessionId, afterSequence: 0 });
    t.after(() => held.destroy());
    await waiting;
    const disconnected = new Promise(resolve => held.once("close", resolve));
    let timer;
    try {
      await Promise.race([server.close(), new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("worker shutdown retained an authenticated socket")), 1000);
      })]);
      await disconnected;
    } finally { clearTimeout(timer); release(); }
    await server.close(); // repeated shutdown joins the original operation.
  });

  await assertContractCase("FR-REMOTE-008: worker handshake resolves and authenticates one distinct credential per origin", async (t) => {
    const credentialIds = new Map([
      ["origin-peer-a", "00000000-0000-4000-8000-00000000000a"],
      ["origin-peer-b", "00000000-0000-4000-8000-00000000000b"],
    ]);
    const credentials = new Map([
      [credentialIds.get("origin-peer-a"), randomBytes(32)],
      [credentialIds.get("origin-peer-b"), randomBytes(32)],
    ]);
    const authenticated = [];
    const authorized = [];
    const transports = new Map();
    const worker = new FakeAgentBackend({ backendId: "remote-agent-backend" });
    const server = await startSecureRemoteAgentWorkerServer({
      host: "127.0.0.1",
      port: 0,
      workerPeerId: route.workerPeerId,
      resolveCredential: async (originPeerId, credentialId) =>
        credentialIds.get(originPeerId) === credentialId
          ? credentials.get(credentialId) ?? null
          : null,
      credentialAuthenticated: async (originPeerId, credentialId) =>
        authenticated.push({ originPeerId, credentialId }),
      backend: worker,
      authorize: async input => { authorized.push(input); return "authorized"; },
      nowUnixMs: () => now,
    });
    t.after(() => server.close());

    for (const originPeerId of ["origin-peer-a", "origin-peer-b"]) {
      const transport = new SecureTcpRemoteAgentBackendTransport({
        resolve: async () => ({
          host: server.host,
          port: server.port,
          originPeerId,
          workerPeerId: route.workerPeerId,
          credentialId: credentialIds.get(originPeerId),
          sharedSecret: credentials.get(credentialIds.get(originPeerId)),
        }),
      }, { nowUnixMs: () => now });
      transports.set(originPeerId, transport);
      assert.equal(
        (await transport.invoke(envelope({ kind: "health" }, originPeerId))).kind,
        "health",
      );
    }
    assert.deepEqual(authenticated, [
      {
        originPeerId: "origin-peer-a",
        credentialId: "00000000-0000-4000-8000-00000000000a",
      },
      {
        originPeerId: "origin-peer-b",
        credentialId: "00000000-0000-4000-8000-00000000000b",
      },
    ]);

    const unknown = new SecureTcpRemoteAgentBackendTransport({
      resolve: async () => ({
        host: server.host,
        port: server.port,
        originPeerId: "origin-peer-unknown",
        workerPeerId: route.workerPeerId,
        credentialId: "00000000-0000-4000-8000-00000000000a",
        sharedSecret: randomBytes(32),
      }),
    }, { nowUnixMs: () => now });
    await assert.rejects(unknown.invoke(envelope({ kind: "health" }, "unknown-origin")));
    assert.equal(worker.healthCalls, 2);
    assert.deepEqual([...new Set(authorized.map(({ principal }) => JSON.stringify(principal)))], authenticated.map(principal => JSON.stringify(principal)));
    const owner = transports.get("origin-peer-a"), other = transports.get("origin-peer-b");
    const started = await owner.invoke(envelope({ kind: "start", request: request() }, "owned-start"));
    assert.equal(started.kind, "session");
    const sessionId = started.session.sessionId;
    for (const kind of ["send", "cancel", "resume", "close"]) {
      const refused = await other.invoke(envelope({ kind, sessionId, input: {} }, "foreign-" + kind));
      assert.equal(refused.kind, "error");
      assert.equal(refused.code, "SESSION_CLOSED");
    }
    await assert.rejects(async () => {
      for await (const _event of other.events({ route, sessionId, afterSequence: 0 })) assert.fail("foreign event leaked");
    }, { code: "SESSION_CLOSED" });
    const reordered = Object.fromEntries(Object.entries(route).reverse());
    assert.equal((await owner.invoke({ ...envelope({ kind: "resume", sessionId }, "reordered-route"), route: reordered })).kind, "session");
    const crossRoute = await owner.invoke({ ...envelope({ kind: "cancel", sessionId }, "cross-project"), route: { ...route, projectId: "other-project" } });
    assert.equal(crossRoute.code, "SESSION_CLOSED");
    const mismatchedStart = request(); mismatchedStart.binding.projectId = "other-project";
    assert.equal((await owner.invoke(envelope({ kind: "start", request: mismatchedStart }, "bad-start"))).code, "SESSION_CLOSED");
    assert.deepEqual(worker.cancelCalls, []);
    assert.deepEqual(worker.closeCalls, []);
    assert.deepEqual(worker.sendCalls, []);
    assert.deepEqual(worker.eventsCalls, []);
    assert.equal((await owner.invoke(envelope({ kind: "resume", sessionId }, "same-owner"))).kind, "session");
    // Current replacement credentials retain the stable origin's sessions.
    credentialIds.set("origin-peer-a", "00000000-0000-4000-8000-00000000000c");
    credentials.set(credentialIds.get("origin-peer-a"), randomBytes(32));
    assert.equal((await owner.invoke(envelope({ kind: "resume", sessionId }, "rotated-owner"))).kind, "session");
    assert.equal((await owner.invoke(envelope({ kind: "close", sessionId }, "owned-close"))).kind, "accepted");
  });

  await assertContractCase("FR-REMOTE-006: wrong enrollment secret fails closed before any backend command", async (t) => {
    const secret = randomBytes(32);
    const worker = new FakeAgentBackend({ backendId: "remote-agent-backend" });
    const server = await startSecureRemoteAgentWorkerServer({
      host: "127.0.0.1",
      port: 0,
      originPeerId: "origin-peer-secure-transport",
      workerPeerId: route.workerPeerId,
      sharedSecret: secret,
      backend: worker,
      authorize: async () => "authorized",
      nowUnixMs: () => now,
    });
    t.after(() => server.close());
    const transport = new SecureTcpRemoteAgentBackendTransport({
      resolve: async () => ({
        host: server.host,
        port: server.port,
        originPeerId: "origin-peer-secure-transport",
        workerPeerId: route.workerPeerId,
        sharedSecret: randomBytes(32),
      }),
    }, { nowUnixMs: () => now });

    await assert.rejects(
      transport.invoke(envelope({ kind: "health" }, "wrong-secret")),
    );
    assert.equal(worker.healthCalls, 0);
  });

  await assertContractCase("NFR-SEC-001: unauthenticated peers cannot allocate post-authentication frame bounds", async (t) => {
    const worker = new FakeAgentBackend({ backendId: "remote-agent-backend" });
    const server = await startSecureRemoteAgentWorkerServer({
      host: "127.0.0.1",
      port: 0,
      originPeerId: "origin-peer-secure-transport",
      workerPeerId: route.workerPeerId,
      sharedSecret: randomBytes(32),
      backend: worker,
      authorize: async () => "authorized",
      nowUnixMs: () => now,
    });
    t.after(() => server.close());

    const socket = connect({ host: server.host, port: server.port });
    t.after(() => socket.destroy());
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const header = Buffer.alloc(4);
    header.writeUInt32BE(64 * 1024 + 1);
    socket.write(header);
    await new Promise((resolve) => socket.once("close", resolve));
    assert.equal(worker.healthCalls, 0);
  });

  await assertContractCase("NFR-SEC-001: malformed dynamic credential coordinates fail before native resolution", async (t) => {
    let resolverCalls = 0;
    const worker = new FakeAgentBackend({ backendId: "remote-agent-backend" });
    const server = await startSecureRemoteAgentWorkerServer({
      host: "127.0.0.1",
      port: 0,
      workerPeerId: route.workerPeerId,
      resolveCredential: async () => {
        resolverCalls += 1;
        return null;
      },
      backend: worker,
      authorize: async () => "authorized",
      nowUnixMs: () => now,
    });
    t.after(() => server.close());

    const socket = connect({ host: server.host, port: server.port });
    t.after(() => socket.destroy());
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const hello = Buffer.from(JSON.stringify({
      protocol: "orchestra.remote-agent.secure-tcp.v2",
      originPeerId: "",
      workerPeerId: route.workerPeerId,
      credentialId: "not-a-credential-id",
      issuedAtUnixMs: now,
      nonce: randomBytes(32).toString("base64"),
      proof: randomBytes(32).toString("base64"),
    }), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(hello.byteLength);
    socket.end(Buffer.concat([header, hello]));
    await new Promise((resolve) => socket.once("close", resolve));

    assert.equal(resolverCalls, 0);
    assert.equal(worker.healthCalls, 0);
  });

  await assertContractCase("FR-REMOTE-003/006: worker revocation rejects an exact route without fallback", async (t) => {
    const secret = randomBytes(32);
    const worker = new FakeAgentBackend({ backendId: "remote-agent-backend" });
    const server = await startSecureRemoteAgentWorkerServer({
      host: "127.0.0.1",
      port: 0,
      originPeerId: "origin-peer-secure-transport",
      workerPeerId: route.workerPeerId,
      sharedSecret: secret,
      backend: worker,
      authorize: async () => "revoked",
      nowUnixMs: () => now,
    });
    t.after(() => server.close());
    const transport = new SecureTcpRemoteAgentBackendTransport({
      resolve: async () => ({
        host: server.host,
        port: server.port,
        originPeerId: "origin-peer-secure-transport",
        workerPeerId: route.workerPeerId,
        sharedSecret: secret,
      }),
    }, { nowUnixMs: () => now });

    const response = await transport.invoke(envelope({ kind: "health" }, "revoked"));
    assert.deepEqual(response, {
      kind: "error",
      code: "SESSION_CLOSED",
      retryable: false,
      correlationId: "remote-authorization",
    });
    assert.equal(worker.healthCalls, 0);
  });

  await assertContractCase("FR-REMOTE-004/005/006: signed Project Package uses encrypted chunks and materializes in an opaque Git-less workspace", async (t) => {
    const secret = randomBytes(32);
    const worker = new FakeAgentBackend({ backendId: "remote-agent-backend" });
    const root = await mkdtemp(join(tmpdir(), "orchestra-secure-workspace-"));
    // Package signature verification is stubbed here; this case exercises transfer and custody.
    const workspace = new FilesystemRemoteWorkerResultWorkspace({
      executionRoot: root,
      cryptography: { digest: sha256, sign: () => ({ signingKeyId: "test", issuerSignature: "test" }), verify: () => true },
      maximumFileCount: 20,
      maximumFileBytes: 1_000_000,
    });
    const source = new TextEncoder().encode("export const remote = true;\n");
    const chunkByteLimit = 8;
    const chunkSha256 = [];
    for (let offset = 0; offset < source.byteLength; offset += chunkByteLimit) {
      chunkSha256.push(sha256(source.slice(offset, offset + chunkByteLimit)));
    }
    const grantSha256 = route.contextGrantSha256;
    const manifestSha256 = sha256("manifest");
    const grant = {
      organizationId: route.organizationId,
      projectId: route.projectId,
      workerNodeId: route.workerNodeId,
      workerPeerId: route.workerPeerId,
      runtimeId: route.runtimeId,
      leaseId: route.leaseId,
      leaseGeneration: route.leaseGeneration,
      attemptId: "attempt-secure-workspace",
      grantId: "grant-secure-workspace",
      grantVersion: 1,
      grantSha256,
      projectPackageManifestSha256: manifestSha256,
      budgets: { diskLimitBytes: 1_000_000, resultLimitBytes: 1_000_000 },
      writePaths: ["src"],
      classification: "internal",
    };
    const projectPackage = {
      organizationId: route.organizationId,
      projectId: route.projectId,
      attemptId: grant.attemptId,
      workerPeerId: route.workerPeerId,
      runtimeId: route.runtimeId,
      leaseId: route.leaseId,
      leaseGeneration: route.leaseGeneration,
      contextGrantId: grant.grantId,
      contextGrantVersion: grant.grantVersion,
      manifestSha256,
      chunkByteLimit,
      totalFileCount: 1,
      totalByteLength: source.byteLength,
      entries: [{
        normalizedRelativePath: "src/remote.ts",
        byteLength: source.byteLength,
        contentSha256: sha256(source),
        chunkSha256,
        executable: false,
        classification: "internal",
      }],
    };
    const releasedRoutes = [];
    const authorizedActions = [];
    let workspaceGrantVerified = false;
    const server = await startSecureRemoteAgentWorkerServer({
      host: "127.0.0.1",
      port: 0,
      originPeerId: "origin-peer-secure-transport",
      workerPeerId: route.workerPeerId,
      sharedSecret: secret,
      backend: worker,
      workspace,
      digest: sha256,
      verifyWorkspace: async () => {
        workspaceGrantVerified = true;
        return true;
      },
      releaseWorkspace: async (releasedRoute) => {
        releasedRoutes.push(releasedRoute);
      },
      authorize: async ({ action }) => {
        authorizedActions.push(action);
        if (action === "workspaceProvision" && !workspaceGrantVerified) return "revoked";
        return "authorized";
      },
      nowUnixMs: () => now,
    });
    t.after(() => server.close());
    const transport = new SecureTcpRemoteAgentBackendTransport({
      resolve: async () => ({
        host: server.host,
        port: server.port,
        originPeerId: "origin-peer-secure-transport",
        workerPeerId: route.workerPeerId,
        sharedSecret: secret,
      }),
    }, { nowUnixMs: () => now });

    const materialized = await transport.provisionWorkspace({
      route,
      grant,
      projectPackage,
      originSigningPublicKeyPem: "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----\n",
      files: [{
        normalizedRelativePath: "src/remote.ts",
        bytes: source,
        executable: false,
        classification: "internal",
      }],
    });
    assert.match(materialized.workspaceId, /^remote-[a-f0-9]{32}$/u);
    assert.equal(
      new TextDecoder().decode(await readFile(join(materialized.workspacePath, "src", "remote.ts"))),
      "export const remote = true;\n",
    );
    await assert.rejects(readFile(join(materialized.workspacePath, ".git")));
    await transport.releaseWorkspace(route);
    assert.deepEqual(releasedRoutes, [route]);
    assert.ok(authorizedActions.includes("workspaceProvision"));
    assert.ok(authorizedActions.includes("workspaceRelease"));
    // Shutdown during either admission await cannot register a late result workspace.
    for (const stage of ["verification", "materialization"]) {
      let entered, release, materializations = 0, registrations = 0;
      const waiting = new Promise(resolve => { entered = resolve; });
      const blocked = new Promise(resolve => { release = resolve; });
      const racing = await startSecureRemoteAgentWorkerServer({
        host: "127.0.0.1", port: 0, originPeerId: "origin-peer-secure-transport", workerPeerId: route.workerPeerId,
        sharedSecret: secret, backend: worker, digest: sha256, nowUnixMs: () => now,
        authorize: async () => "authorized",
        async verifyWorkspace() {
          if (stage === "verification") { entered(); await blocked; }
          return true;
        },
        workspace: { async materializeProjectPackage() {
          materializations += 1;
          if (stage === "materialization") { entered(); await blocked; }
          return { workspaceId: "race", workspaceManifestSha256: manifestSha256, workspacePath: root };
        } },
        result: { async registerWorkspace() { registrations += 1; } },
      });
      t.after(() => racing.close());
      const sender = new SecureTcpRemoteAgentBackendTransport({ resolve: async () => ({
        host: racing.host, port: racing.port, originPeerId: "origin-peer-secure-transport", workerPeerId: route.workerPeerId, sharedSecret: secret,
      }) }, { nowUnixMs: () => now });
      const pending = sender.provisionWorkspace({ route, grant, projectPackage,
        originSigningPublicKeyPem: "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----\n",
        files: [{ normalizedRelativePath: "src/remote.ts", bytes: source, executable: false, classification: "internal" }],
      });
      const rejected = assert.rejects(pending);
      await waiting;
      await racing.close();
      release();
      await rejected;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(registrations, 0, stage + " cannot publish after shutdown");
      assert.equal(materializations, stage === "verification" ? 0 : 1);
    }
  });

  await assertContractCase("FR-REMOTE-002/006/007: worker-local bridge traffic reaches only the exact origin route over the encrypted lane", async (t) => {
    const secret = randomBytes(32);
    const worker = new FakeAgentBackend({ backendId: "remote-agent-backend" });
    const bridge = new RemoteWorkerBridgeProxy();
    const binding = await bridge.register({
      attemptId: "attempt-secure-bridge",
      route,
    });
    t.after(() => bridge.close());
    const authorizedActions = [];
    const server = await startSecureRemoteAgentWorkerServer({
      host: "127.0.0.1",
      port: 0,
      originPeerId: "origin-peer-secure-transport",
      workerPeerId: route.workerPeerId,
      sharedSecret: secret,
      backend: worker,
      bridge,
      authorize: async ({ action }) => {
        authorizedActions.push(action);
        return "authorized";
      },
      nowUnixMs: () => now,
    });
    t.after(() => server.close());
    const transport = new SecureTcpRemoteAgentBackendTransport({
      resolve: async () => ({
        host: server.host,
        port: server.port,
        originPeerId: "origin-peer-secure-transport",
        workerPeerId: route.workerPeerId,
        sharedSecret: secret,
      }),
    }, { nowUnixMs: () => now });
    const controller = new AbortController();
    const relayed = [];
    const relay = transport.relayBridge({
      route,
      signal: controller.signal,
      handle: async (request) => {
        relayed.push(request);
        return {
          statusCode: 200,
          contentType: "application/json",
          bodyBase64: Buffer.from('{"ok":true}', "utf8").toString("base64"),
        };
      },
    });
    const response = await fetch(`${binding.url}/agent/v1/task`, {
      headers: { Authorization: `Bearer ${binding.token}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    controller.abort();
    await relay;
    assert.equal(relayed.length, 1);
    assert.equal(relayed[0].path, "/agent/v1/task");
    assert.ok(authorizedActions.every((action) => action === "bridge"));
  });
}

/** Open an authenticated raw peer that deliberately does not close its own TCP connection. */
async function openRemoteRequest(server, secret, originPeerId, route, now, request) {
  const protocol = "orchestra.remote-agent.secure-tcp.v2";
  const socket = connect(server.port, server.host);
  let buffer = Buffer.alloc(0);
  const frames = [], waiters = [];
  socket.on("error", () => undefined);
  socket.on("data", chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
      const length = buffer.readUInt32BE(0), frame = JSON.parse(buffer.subarray(4, 4 + length));
      buffer = buffer.subarray(4 + length);
      const waiter = waiters.shift(); if (waiter) waiter(frame); else frames.push(frame);
    }
  });
  const read = () => frames.length ? Promise.resolve(frames.shift()) : new Promise(resolve => waiters.push(resolve));
  const write = value => {
    const bytes = Buffer.from(JSON.stringify(value)), head = Buffer.alloc(4); head.writeUInt32BE(bytes.length);
    socket.write(Buffer.concat([head, bytes]));
  };
  const nonce = randomBytes(32);
  write({ protocol, originPeerId, workerPeerId: route.workerPeerId, credentialId: null, issuedAtUnixMs: now,
    nonce: nonce.toString("base64"), proof: createHmac("sha256", secret).update(
      ["client", originPeerId, route.workerPeerId, "", String(now), nonce.toString("base64")].join("\0")).digest("base64") });
  const hello = await read(), salt = Buffer.concat([nonce, Buffer.from(hello.nonce, "base64")]);
  const key = Buffer.from(hkdfSync("sha256", secret, salt, protocol, 32)), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from([protocol, salt.toString("base64"), "origin", "1"].join("\0")));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(request)), cipher.final()]);
  write({ sequence: 1, iv: iv.toString("base64"), ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64") });
  return socket;
}
