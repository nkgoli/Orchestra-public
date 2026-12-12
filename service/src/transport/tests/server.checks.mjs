/** Shared HTTP server contracts for authentication, CORS, safe errors, diagnostics and loopback recovery. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../dist/composition/sidecar/runtime.js";
import { TaskCheckoutMaintenance } from "../../../dist/application/task-checkout-maintenance.js";
import { registerServiceMaintenanceRoutes } from "../../../dist/transport/service-maintenance-routes.js";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  listenLocal,
  parseSupervisedRecoveryPort,
} from "../../../dist/transport/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify the transport security envelope using injected requests and temporary loopback listeners. */
export async function verifyContract() {
  await assertContractCase("FR-GIT-001/NFR-SEC-001/NFR-REL-001: explicit checkout maintenance requires local human authority and exact identity, queues while busy, and replays without stopping work", async () => {
    let requests = 0, fences = 0, stops = 0, busy = true, unavailable = false;
    const server = await buildHttpServer({
      authenticator: { async authenticate(input) {
        if (!input.localSessionHeader) return { status: "denied" };
        return { status: "authenticated", subject: { tenantId: "local", subjectId: "human",
          method: input.localSessionHeader === "human" ? "localSession" : input.localSessionHeader === "agent" ? "agentAttempt" : "oidc" } };
      } }, requestIds: { nextId: () => "req" }, correlationIds: { nextId: () => "corr" }, browserOrigins: ["http://tauri.localhost"],
      registerRoutes(app) { registerServiceMaintenanceRoutes(app, { instanceId: "current", busy: () => busy,
        fence: () => { fences++; }, stop: () => { stops++; }, requestTaskCheckoutMaintenance: () => {
          if (unavailable) throw new Error("private failure"); requests++;
        } }); },
    });
    const request = { method: "POST", url: "/local/service/maintenance/task-checkouts",
      headers: { "x-orchestra-session": "human", "idempotency-key": "cleanup-123456" }, payload: { instanceId: "current" } };
    try {
      assert.equal((await server.inject({ ...request, headers: {} })).statusCode, 401);
      assert.equal((await server.inject({ ...request,
        headers: { ...request.headers, "x-orchestra-session": "remote" } })).statusCode, 403);
      assert.equal((await server.inject({ ...request,
        headers: { ...request.headers, "x-orchestra-session": "agent" } })).statusCode, 404, "agent authority cannot discover local human maintenance");
      assert.equal((await server.inject({ ...request, headers: { ...request.headers, origin: "http://tauri.localhost" } })).statusCode, 403);
      assert.equal((await server.inject({ ...request, payload: { instanceId: "old" } })).statusCode, 409);
      for (const payload of [null, [], "private", {}, { instanceId: "current", path: "private" },
        { instanceId: "current", projectId: "p" }, { instanceId: "current", retentionHours: 0 }]) {
        assert.equal((await server.inject({ ...request, payload })).statusCode, 400);
      }
      for (const key of [undefined, "short", "invalid_key", "a".repeat(129)]) {
        const headers = { "x-orchestra-session": "human", ...(key === undefined ? {} : { "idempotency-key": key }) };
        assert.equal((await server.inject({ ...request, headers })).statusCode, 400);
      }
      assert.equal(requests, 0); assert.equal(fences, 0); assert.equal(stops, 0);
      unavailable = true;
      const failed = await server.inject(request); assert.equal(failed.statusCode, 503); assert.doesNotMatch(failed.body, /private failure/u);
      unavailable = false;
      const accepted = await server.inject(request); assert.equal(accepted.statusCode, 202);
      assert.deepEqual(accepted.json(), { instanceId: "current", status: "queued" });
      for (let i = 0; i < 20; i++) assert.equal((await server.inject(request)).statusCode, 202);
      assert.equal(requests, 1, "one exact request never becomes another pass on retry");
      for (let i = 1; i < 256; i++) assert.equal((await server.inject({ ...request,
        headers: { ...request.headers, "idempotency-key": `cleanup-${i}-unique` } })).statusCode, 202);
      assert.equal(requests, 256);
      assert.equal((await server.inject({ ...request, headers: { ...request.headers, "idempotency-key": "capacity-extra-key" } })).statusCode, 429);
      assert.equal((await server.inject(request)).statusCode, 202, "a retained receipt still replays at capacity");
      assert.equal(requests, 256); assert.equal(fences, 0); assert.equal(stops, 0);
      assert.equal((await server.inject({ ...request, url: "/local/service/stop" })).json().code, "SERVICE_WORK_ACTIVE");
      busy = false;
      assert.equal((await server.inject({ ...request, url: "/local/service/stop" })).statusCode, 202);
      assert.equal((await server.inject(request)).statusCode, 503, "shutdown fences even a cleanup replay");
      assert.equal(requests, 256); assert.equal(fences, 1); assert.equal(stops, 1);
    } finally { await server.close(); }
  });
  await assertContractCase("FR-GIT-001/NFR-PERF-001: human cleanup replies while its service worker is stalled and cancellation discards coalesced hints without stopping Tasks", async () => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), timers = new Map();
    let next = 0, archives = 0, effects = 0, fences = 0, stops = 0, selectedSignal;
    const worker = new TaskCheckoutMaintenance({ now: () => "2026-10-31T12:00:00.000Z",
      schedule: (run, delay) => { const id = ++next; timers.set(id, { run, delay }); return id; }, unschedule: id => { timers.delete(id); },
      retentionHours: () => 24, intervalMs: () => 60_000, batchSize: () => 1,
      projectIds: async () => ["p"], eligible: async () => [{ workspaceId: "old" }], validate: async () => {}, warning: () => {},
      archive: async (_project, _workspace, validate, signal) => {
        archives++; selectedSignal = signal; entered.resolve(); await release.promise; await validate(); effects++;
      },
    });
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: "human-test-token-at-least-thirty-two-bytes", tenantId: "local", subjectId: "human" }),
      requestIds: { nextId: () => "req" }, correlationIds: { nextId: () => "corr" },
      registerRoutes: app => registerServiceMaintenanceRoutes(app, { instanceId: "current", busy: () => true,
        fence: () => { fences++; }, stop: () => { stops++; }, requestTaskCheckoutMaintenance: () => worker.requestSweep({ immediate: true }) }),
    });
    const send = key => server.inject({ method: "POST", url: "/local/service/maintenance/task-checkouts",
      headers: { "x-orchestra-session": "human-test-token-at-least-thirty-two-bytes", "idempotency-key": key }, payload: { instanceId: "current" } });
    try {
      worker.start(); assert.equal([...timers.values()][0].delay, 60_000);
      assert.equal((await send("human-cleanup-key-one")).statusCode, 202);
      assert.equal((await send("human-cleanup-key-one")).statusCode, 202);
      assert.equal(timers.size, 1); assert.equal([...timers.values()][0].delay, 0); assert.equal(archives, 0);
      const [id, timer] = [...timers][0]; timers.delete(id); timer.run(); await entered.promise;
      const pending = [...worker.pending()];
      assert.equal((await send("human-cleanup-key-two")).statusCode, 202, "HTTP receipt never waits for a stalled archive");
      assert.equal((await send("human-cleanup-key-three")).statusCode, 202);
      assert.equal(worker.pending().length, 1); assert.equal(timers.size, 0); assert.equal(archives, 1);
      await worker.close(); assert.equal(selectedSignal.aborted, true);
      release.resolve(); await Promise.all(pending);
      assert.equal(timers.size, 0); assert.equal(effects, 0); assert.equal(fences, 0); assert.equal(stops, 0);
    } finally { release.resolve(); await worker.close(); await Promise.all(worker.pending()); await server.close(); }
  });
  await assertContractCase("NFR-REL-001/NFR-SEC-001: service stop requires local authority, exact instance and idle work; replay is idempotent", async () => {
    let busy = true; let fences = 0; let stops = 0;
    const server = await buildHttpServer({
      authenticator: { async authenticate(input) {
        if (!input.localSessionHeader) return { status: "denied" };
        return { status: "authenticated", subject: { tenantId: "local", subjectId: "human", method: input.localSessionHeader === "human" ? "localSession" : "oidc" } };
      } }, requestIds: { nextId: () => "req" }, correlationIds: { nextId: () => "corr" },
      browserOrigins: ["http://tauri.localhost"],
      registerRoutes(app) {
        registerServiceMaintenanceRoutes(app, { instanceId: "current", busy: () => busy, fence: () => { fences++; }, stop: () => { stops++; } });
        app.post("/mutation", async () => ({ ok: true }));
      },
    });
    const request = { method: "POST", url: "/local/service/stop", headers: { "x-orchestra-session": "human", "idempotency-key": "stop-123456" }, payload: { instanceId: "current" } };
    try {
      assert.equal((await server.inject({ ...request, headers: {} })).statusCode, 401);
      assert.equal((await server.inject({ ...request, headers: { ...request.headers, "x-orchestra-session": "remote" } })).statusCode, 403);
      assert.equal((await server.inject({ ...request, headers: { ...request.headers, origin: "http://tauri.localhost" } })).statusCode, 403);
      assert.equal((await server.inject({ ...request, payload: { instanceId: "old" } })).statusCode, 409);
      assert.equal((await server.inject({ ...request, headers: { "x-orchestra-session": "human" } })).statusCode, 400);
      assert.equal((await server.inject({ ...request, payload: null })).statusCode, 400);
      assert.equal((await server.inject(request)).json().code, "SERVICE_WORK_ACTIVE");
      assert.equal(fences, 0); assert.equal(stops, 0);
      busy = false;
      const accepted = await server.inject(request);
      assert.equal(accepted.statusCode, 202);
      assert.deepEqual(accepted.json(), { instanceId: "current", status: "stopping" });
      assert.equal((await server.inject(request)).statusCode, 202);
      assert.equal((await server.inject({ ...request, headers: { ...request.headers, "idempotency-key": "different-key" } })).statusCode, 409);
      assert.equal((await server.inject({ ...request, url: "/mutation" })).statusCode, 503);
      assert.equal(fences, 1); assert.equal(stops, 1);
    } finally { await server.close(); }
  });
  await assertContractCase("NFR-REL-001: graceful maintenance closes real stores and removes its owned rendezvous", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-refresh-close-"));
    let closing;
    const runtime = await startSidecar({ dataRoot: root, onStopRequested: () => { closing = runtime.close(); } });
    try {
      const headers = { "x-orchestra-session": runtime.sessionToken };
      const status = await fetch(`http://127.0.0.1:${runtime.port}/local/service/status`, { headers }).then(response => response.json());
      assert.deepEqual(status, { instanceId: runtime.instanceId, busy: false, stopping: false });
      const response = await fetch(`http://127.0.0.1:${runtime.port}/local/service/stop`, { method: "POST",
        headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": "refresh-fixture-123" },
        body: JSON.stringify({ instanceId: runtime.instanceId }) });
      assert.equal(response.status, 202); await response.json();
      assert.ok(closing); await closing;
      await assert.rejects(readFile(runtime.rendezvousPath), { code: "ENOENT" });
    } finally { if (!closing) await runtime.close(); await rm(root, { recursive: true, force: true }); }
  });
  const SESSION_TOKEN = "test-token-with-at-least-thirty-two-bytes";

  /** Generate predictable IDs for response and diagnostic correlation. */
  class SequentialIds {
    #prefix;
    #next = 1;

    /** Select the prefix for this request or correlation sequence. */
    constructor(prefix) {
      this.#prefix = prefix;
    }

    /** Return the next prefixed identifier. */
    nextId() {
      return `${this.#prefix}-${this.#next++}`;
    }
  }

  /** Create the common authenticated test server with optional diagnostics and fixed error routes. */
  async function fixture(diagnostics) {
    return buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: SESSION_TOKEN,
        tenantId: "tenant-local",
        subjectId: "user-local",
      }),
      requestIds: new SequentialIds("req"),
      correlationIds: new SequentialIds("corr"),
      browserOrigins: ["http://tauri.localhost"],
      ...(diagnostics === undefined ? {} : { diagnostics }),

      /** Install bounded fixture routes for identity, body-size and safe-error assertions. */
      registerRoutes(server) {
        server.get("/api/v1/test-subject", async (request) => ({
          tenantId: request.orchestraAuth.tenantId,
          subjectId: request.orchestraAuth.subjectId,
        }));
        server.post("/api/v1/test-body", async () => ({ accepted: true }));
        server.get("/api/v1/test-error", async () => {
          throw new Error("sensitive internal detail");
        });
        server.get("/api/v1/test-git-error/:reason", async (request) => {
          throw Object.assign(new Error("sensitive Git output and host path"), {
            name: "ProjectGitWorkspaceError", reasonCode: request.params.reason,
          });
        });
      },
    });
  }

  await assertContractCase("FR-GIT-001/004: custody failures preserve typed receipts without native details", async () => {
    const server = await fixture();
    try {
      for (const [reason, status, code] of [["PROJECT_GIT_TARGET_CONFLICT", 409, "PROJECT_GIT_TARGET_CONFLICT"],
        ["PROJECT_GIT_UNAVAILABLE", 503, "PROJECT_GIT_UNAVAILABLE"], ["not-a-safe-code", 500, "INTERNAL_ERROR"]]) {
        const response = await server.inject({ method: "GET", url: `/api/v1/test-git-error/${reason}`,
          headers: { "x-orchestra-session": SESSION_TOKEN } });
        assert.equal(response.statusCode, status);
        assert.equal(response.json().code, code);
        assert.doesNotMatch(response.body, /sensitive Git|host path/u);
      }
    } finally { await server.close(); }
  });

  await assertContractCase("NFR-SEC-001: every route denies missing and invalid local credentials", async () => {
    const server = await fixture();
    try {
      for (const headers of [
        {},
        { "x-orchestra-session": "wrong" },
        { authorization: `Bearer ${SESSION_TOKEN}` },
      ]) {
        const response = await server.inject({
          method: "GET",
          url: "/api/v1/test-subject",
          headers,
        });
        assert.equal(response.statusCode, 401);
        assert.equal(response.headers["content-type"], "application/problem+json; charset=utf-8");
        const body = response.json();
        assert.equal(body.code, "AUTHENTICATION_REQUIRED");
        assert.equal(body.retryable, false);
        assert.match(body.requestId, /^req-/);
        assert.match(body.correlationId, /^corr-/);
      }
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-006: valid rendezvous session authenticates a server-derived principal", async () => {
    const server = await fixture();
    try {
      const response = await server.inject({
        method: "GET",
        url: "/api/v1/test-subject",
        headers: { "x-orchestra-session": SESSION_TOKEN },
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), {
        tenantId: "tenant-local",
        subjectId: "user-local",
      });
      assert.match(response.headers["x-request-id"], /^req-/);
      assert.match(response.headers["x-correlation-id"], /^corr-/);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-028: packaged WebView CORS is exact-origin and preflight is credential-free", async () => {
    const server = await fixture();
    try {
      const preflight = await server.inject({
        method: "OPTIONS",
        url: "/api/v1/test-subject",
        headers: {
          origin: "http://tauri.localhost",
          "access-control-request-method": "GET",
          "access-control-request-headers": "x-orchestra-session",
        },
      });
      assert.equal(preflight.statusCode, 204);
      assert.equal(
        preflight.headers["access-control-allow-origin"],
        "http://tauri.localhost",
      );
      assert.equal(
        preflight.headers["access-control-allow-methods"],
        "DELETE, GET, POST, PUT",
      );
      assert.equal(preflight.headers.vary, "Origin");

      const putPreflight = await server.inject({
        method: "OPTIONS",
        url: "/api/v1/test-subject",
        headers: {
          origin: "http://tauri.localhost",
          "access-control-request-method": "PUT",
          "access-control-request-headers":
            "content-type, x-orchestra-session",
        },
      });
      assert.equal(putPreflight.statusCode, 204);

      const budgetSavePreflight = await server.inject({
        method: "OPTIONS",
        url: "/settings/token-budget",
        headers: {
          origin: "http://tauri.localhost",
          "access-control-request-method": "PUT",
          "access-control-request-headers": "content-type, idempotency-key, x-orchestra-session",
        },
      });
      assert.equal(budgetSavePreflight.statusCode, 204,
        "the first-party token settings Save must pass the exact browser preflight");

      const deletePreflight = await server.inject({
        method: "OPTIONS",
        url: "/projects/project-1",
        headers: {
          origin: "http://tauri.localhost",
          "access-control-request-method": "DELETE",
          "access-control-request-headers":
            "content-type, x-orchestra-session",
        },
      });
      assert.equal(deletePreflight.statusCode, 204);

      const attachmentPreflight = await server.inject({
        method: "OPTIONS",
        url: "/projects/project-1/chat-attachments",
        headers: {
          origin: "http://tauri.localhost",
          "access-control-request-method": "POST",
          "access-control-request-headers":
            "content-type, x-orchestra-cockpit-sections, x-orchestra-declared-media-type, " +
            "x-orchestra-file-name, x-orchestra-idempotency-key, " +
            "x-orchestra-session",
        },
      });
      assert.equal(attachmentPreflight.statusCode, 204);
      assert.equal(
        attachmentPreflight.headers["access-control-allow-headers"],
        "Accept, Content-Type, Idempotency-Key, X-Orchestra-Cockpit-Sections, X-Orchestra-Declared-Media-Type, " +
          "X-Orchestra-File-Name, X-Orchestra-Idempotency-Key, " +
          "X-Orchestra-Session",
      );

      const response = await server.inject({
        method: "GET",
        url: "/api/v1/test-subject",
        headers: {
          origin: "http://tauri.localhost",
          "x-orchestra-session": SESSION_TOKEN,
        },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(
        response.headers["access-control-allow-origin"],
        "http://tauri.localhost",
      );
    } finally {
      await server.close();
    }
  });

  await assertContractCase("NFR-SEC-001: arbitrary browser origins and widened preflights fail closed", async () => {
    const server = await fixture();
    try {
      for (const headers of [
        {
          origin: "https://attacker.example",
          "access-control-request-method": "GET",
        },
        {
          origin: "http://tauri.localhost",
          "access-control-request-method": "PATCH",
        },
        {
          origin: "http://tauri.localhost",
          "access-control-request-method": "GET",
          "access-control-request-headers": "x-orchestra-session, x-host-path",
        },
      ]) {
        const response = await server.inject({
          method: "OPTIONS",
          url: "/api/v1/test-subject",
          headers,
        });
        assert.equal(response.statusCode, 403);
        assert.equal(response.headers["access-control-allow-origin"], undefined);
        assert.equal(response.json().code, "BROWSER_ORIGIN_DENIED");
      }
    } finally {
      await server.close();
    }
  });

  await assertContractCase("NFR-SEC-001: unknown routes still authenticate before returning a safe 404", async () => {
    const server = await fixture();
    try {
      const denied = await server.inject({
        method: "GET",
        url: "/api/v1/unknown",
      });
      assert.equal(denied.statusCode, 401);

      const missing = await server.inject({
        method: "GET",
        url: "/api/v1/unknown",
        headers: { "x-orchestra-session": SESSION_TOKEN },
      });
      assert.equal(missing.statusCode, 404);
      assert.equal(missing.json().code, "RESOURCE_NOT_FOUND");
    } finally {
      await server.close();
    }
  });

  await assertContractCase("NFR-SEC-001: agent-attempt credentials are confined to the agent bridge namespace", async () => {
    let humanRouteCalls = 0;
    const server = await buildHttpServer({
      authenticator: {

        /** Accept only the fixture agent bearer token for namespace-confinement checks. */
        async authenticate(request) {
          return request.authorizationHeader === "Bearer agent-token"
            ? {
                status: "authenticated",
                subject: {
                  tenantId: "tenant-local",
                  subjectId: "attempt:one",
                  method: "agentAttempt",
                },
              }
            : { status: "denied" };
        },
      },
      requestIds: new SequentialIds("req"),
      correlationIds: new SequentialIds("corr"),

      /** Install bounded fixture routes for identity, body-size and safe-error assertions. */
      registerRoutes(instance) {

        /** Count any forbidden execution of a route outside the agent bridge namespace. */
        const humanOnly = async () => {
          humanRouteCalls += 1;
          return { leaked: true };
        };
        instance.get("/runtime/human-only", humanOnly);
        instance.post("/runtime/human-only", humanOnly);
        instance.get("/agent/v1-administrative", humanOnly);
        instance.get("/agent/v10/task", humanOnly);
        instance.get("/agent/v1/task", async () => ({ task: "bounded" }));
      },
    });
    try {
      const headers = { authorization: "Bearer agent-token" };
      for (const [method, url] of [
        ["GET", "/runtime/human-only"],
        ["POST", "/runtime/human-only"],
        ["GET", "/runtime/human-only?next=/agent/v1/task"],
        ["GET", "/agent/v1-administrative"],
        ["GET", "/agent/v10/task"],
      ]) {
        const denied = await server.inject({ method, url, headers });
        assert.equal(denied.statusCode, 404, `${method} ${url}`);
        assert.equal(denied.json().code, "RESOURCE_NOT_FOUND");
      }
      assert.equal(humanRouteCalls, 0, "rejected credentials must never execute a human route");

      const bridge = await server.inject({ method: "GET", url: "/agent/v1/task", headers });
      assert.equal(bridge.statusCode, 200);
      assert.deepEqual(bridge.json(), { task: "bounded" });
    } finally {
      await server.close();
    }
  });

  await assertContractCase("NFR-SEC-001: request bounds reject oversized bodies before application code", async () => {
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({
        sessionToken: SESSION_TOKEN,
        tenantId: "tenant-local",
        subjectId: "user-local",
      }),
      requestIds: new SequentialIds("req"),
      correlationIds: new SequentialIds("corr"),
      bodyLimitBytes: 16,

      /** Install bounded fixture routes for identity, body-size and safe-error assertions. */
      registerRoutes(instance) {
        instance.post("/api/v1/test-body", async () => ({ accepted: true }));
      },
    });
    try {
      const response = await server.inject({
        method: "POST",
        url: "/api/v1/test-body",
        headers: {
          "content-type": "application/json",
          "x-orchestra-session": SESSION_TOKEN,
        },
        payload: { value: "this body is too large" },
      });
      assert.equal(response.statusCode, 413);
      assert.equal(response.json().code, "PAYLOAD_TOO_LARGE");
    } finally {
      await server.close();
    }
  });

  await assertContractCase("NFR-SUP-001: unexpected failures never expose stack traces or exception text", async () => {
    const records = [];
    const server = await fixture({

      /** Capture an unexpected-handler diagnostic and return its public coordinate. */
      async record(event) {
        records.push(structuredClone(event));
        return { diagnosticId: `diagnostic-${records.length}` };
      },
    });
    try {
      const response = await server.inject({
        method: "GET",
        url: "/api/v1/test-error",
        headers: { "x-orchestra-session": SESSION_TOKEN },
      });
      assert.equal(response.statusCode, 500);
      const text = response.body;
      assert.doesNotMatch(text, /sensitive internal detail|stack/i);
      assert.equal(response.json().code, "INTERNAL_ERROR");
      assert.equal(response.json().retryable, false);
      assert.equal(response.json().diagnosticId, "diagnostic-1");
      assert.deepEqual(records, [{
        severity: "error",
        code: "HTTP_HANDLER_FAILED",
        reasonCode: "INTERNAL_ERROR",
        stage: "Error",
        subsystem: "http",
        requestId: "req-1",
        correlationId: "corr-1",
        routeId: "/api/v1/test-error",
        method: "GET",
        statusCode: 500,
      }]);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("NFR-SUP-001: transport diagnostics contain route coordinates, never request content", async () => {
    const records = [];
    const server = await fixture({

      /** Capture a diagnostic for content-redaction assertions. */
      async record(event) {
        records.push(structuredClone(event));
        return { diagnosticId: `diagnostic-${records.length}` };
      },
    });
    try {
      await server.inject({
        method: "GET",
        url: "/api/v1/test-error?token=must-not-appear",
        headers: {
          "x-orchestra-session": SESSION_TOKEN,
          authorization: "Bearer must-not-appear",
        },
      });
      assert.deepEqual(records, [{
        severity: "error",
        code: "HTTP_HANDLER_FAILED",
        reasonCode: "INTERNAL_ERROR",
        stage: "Error",
        subsystem: "http",
        requestId: "req-1",
        correlationId: "corr-1",
        routeId: "/api/v1/test-error",
        method: "GET",
        statusCode: 500,
      }]);
      assert.doesNotMatch(JSON.stringify(records), /must-not-appear|authorization|token/i);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("NFR-SUP-001: routine successful reads are suppressed while mutations remain visible", async () => {
    const records = [];
    const server = await fixture({

      /** Capture successful mutation telemetry while routine reads stay silent. */
      async record(event) {
        records.push(structuredClone(event));
        return { diagnosticId: `diagnostic-${records.length}` };
      },
    });
    try {
      await server.inject({
        method: "GET",
        url: "/api/v1/test-subject",
        headers: { "x-orchestra-session": SESSION_TOKEN },
      });
      await server.inject({
        method: "POST",
        url: "/api/v1/test-body",
        headers: {
          "x-orchestra-session": SESSION_TOKEN,
          "content-type": "application/json",
        },
        payload: { accepted: true },
      });
      await new Promise((resolve) => setImmediate(resolve));

      assert.deepEqual(records, [{
        severity: "info",
        code: "HTTP_REQUEST_COMPLETED",
        subsystem: "http",
        requestId: "req-2",
        correlationId: "corr-2",
        routeId: "/api/v1/test-body",
        method: "POST",
        statusCode: 200,
      }]);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-006: local listener uses 127.0.0.1 and an OS-assigned ephemeral port", async () => {
    const server = await fixture();
    try {
      const listener = await listenLocal(server);
      assert.equal(listener.host, "127.0.0.1");
      assert.ok(listener.port > 0);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-142: supervised recovery reclaims the previously negotiated loopback port", async () => {
    const initialServer = await fixture();
    const initial = await listenLocal(initialServer);
    await initialServer.close();

    const replacementServer = await fixture();
    try {
      const replacement = await listenLocal(replacementServer, initial.port);
      assert.deepEqual(replacement, initial);
    } finally {
      await replacementServer.close();
    }
  });

  await assertContractCase("ADR-142: supervised recovery accepts only a strict high TCP port coordinate", () => {
    assert.equal(parseSupervisedRecoveryPort(undefined), undefined);
    assert.equal(parseSupervisedRecoveryPort("49152"), 49152);
    for (const value of ["80", "65536", "49152x", " 49152", ""]) {
      assert.throws(
        () => parseSupervisedRecoveryPort(value),
        /SIDECAR_RECOVERY_PORT_INVALID/,
      );
    }
  });

  await assertContractCase("ADR-142: supervised recovery fails closed when the negotiated port is unavailable", async () => {
    const incumbent = await fixture();
    const listener = await listenLocal(incumbent);
    const replacement = await fixture();
    try {
      await assert.rejects(
        () => listenLocal(replacement, listener.port),
        /SIDECAR_RECOVERY_PORT_UNAVAILABLE/,
      );
    } finally {
      await replacement.close();
      await incumbent.close();
    }
  });
}
