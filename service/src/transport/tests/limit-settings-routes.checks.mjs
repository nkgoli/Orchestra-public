/** ADR-327 limit settings routes: the local human reads every limit and changes Settings limits at the version seen; agents never do. */

import assert from "node:assert/strict";
import { buildHttpServer, createLocalSessionAuthenticator, registerLimitSettingsRoutes } from "../../../dist/transport/index.js";
import { LimitSettingsService } from "../../../dist/application/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, FILE_LIMIT_KEYS, SETTINGS_LIMIT_KEYS } from "../../../dist/domain/index.js";
import { parseLimitSettings } from "@orchestra/schemas/wire/limits";
import { FakeEventStore, FakeLimitSettings } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const TOKEN = "limit-settings-route-token-with-thirty-two-bytes";
const headers = { "x-orchestra-session": TOKEN };

/** A server over the real Settings record, or a scripted one, authenticated as the local human or as an agent. */
async function fixture({ settings, method = "localSession", allowed = true } = {}) {
  const changes = [];
  const record = settings ?? new LimitSettingsService({ events: new FakeEventStore(), clock: { now: () => "2026-10-01T09:00:00.000Z" },
    ids: { nextId: () => `limit-event-${changes.length}` }, settingsOwner: { tenantId: "tenant-1", subjectId: "user:owner" },
    file: { status: "read", values: { toolCallSeconds: 300 }, rejected: [{ key: "turnHours", code: "LIMIT_SET_IN_SETTINGS" }] } });
  await record.load?.();
  const local = createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "user:owner" });
  const server = await buildHttpServer({
    authenticator: method === "localSession" ? local
      : { authenticate: async (request) => request.authorizationHeader === "Bearer other-token"
        ? { status: "authenticated", subject: { tenantId: "tenant-1", subjectId: method === "oidc" ? "user:owner" : "attempt:1", method } }
        : { status: "denied" } },
    requestIds: { nextId: () => "request-limits-1" },
    correlationIds: { nextId: () => "correlation-limits-1" },
    registerRoutes(instance) {
      registerLimitSettingsRoutes(instance, { settings: record, changed: () => changes.push("changed"),
        authorize: (subject) => allowed && subject.subjectId === "user:owner" });
    },
  });
  return { server, record, changes };
}

/** A Settings change request; the replay key header matches the body unless given, and `null` leaves it out. */
const put = (payload, key) => ({ method: "PUT", url: "/settings/limits",
  headers: { ...headers, ...(key === null ? {} : { "idempotency-key": key ?? payload.idempotencyKey }) }, payload });

/** Verify reads, versioned changes, typed refusals and deny-by-default authority. */
export async function verifyContract() {
  await assertContractCase("ADR-327/UI-157: the human reads every limit in the shared view and saves Settings limits at the version seen", async () => {
    const context = await fixture();
    try {
      const read = await context.server.inject({ method: "GET", url: "/settings/limits", headers });
      assert.equal(read.statusCode, 200);
      const view = parseLimitSettings(read.json());
      assert.equal(view.version, 0);
      assert.deepEqual(view.groups.map(({ id }) => id), ["recovery", "time", "context", "files", "capacity", "logs"]);
      assert.deepEqual(view.limits.filter(({ source }) => source === "settings").map(({ key }) => key).sort(), [...SETTINGS_LIMIT_KEYS].sort());
      assert.equal(view.limits.filter(({ source }) => source === "file").length, FILE_LIMIT_KEYS.length);
      assert.deepEqual(view.limits.find(({ key }) => key === "toolCallSeconds"), { key: "toolCallSeconds", group: "time", label: "Tool call timeout",
        description: "How long one MCP tool call may run in OpenCode, Claude and Codex agents and the service transport.", unitLabel: "seconds", source: "file",
        appliesLabel: "Applies after Orchestra restarts.", default: 120, minimum: 30, maximum: 3600, value: 300, changed: true });
      assert.deepEqual({ ...view.file, template: undefined }, { name: "limits.json", status: "read",
        rejected: [{ key: "turnHours", code: "LIMIT_SET_IN_SETTINGS" }], template: undefined });
      assert.equal(JSON.parse(view.file.template).toolCallSeconds, 120, "the template lists defaults, not the values in force");

      const saved = await context.server.inject(put({ expectedVersion: 0, idempotencyKey: "limits-1", values: { parallelSubagents: 3, taskRetries: null } }));
      assert.equal(saved.statusCode, 200);
      const after = parseLimitSettings(saved.json());
      assert.equal(after.version, 1);
      assert.deepEqual(after.limits.find(({ key }) => key === "parallelSubagents"), { ...view.limits.find(({ key }) => key === "parallelSubagents"),
        value: 3, changed: true });
      assert.equal(context.record.limits.value("parallelSubagents"), 3);
      assert.deepEqual(context.changes, ["changed"], "live consumers hear of the change once");
      const replay = await context.server.inject(put({ expectedVersion: 0, idempotencyKey: "limits-1", values: { parallelSubagents: 3, taskRetries: null } }));
      assert.deepEqual([replay.statusCode, parseLimitSettings(replay.json()).version], [200, 1], "a retried save returns the record");
      const stale = await context.server.inject(put({ expectedVersion: 0, idempotencyKey: "limits-2", values: { parallelSubagents: 2 } }));
      assert.deepEqual([stale.statusCode, stale.json().code], [409, "LIMIT_SETTINGS_CHANGED"]);
      assert.equal(context.record.limits.value("parallelSubagents"), 3);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("ADR-327/NFR-SEC-001: malformed requests and refused values keep their codes and change nothing", async () => {
    const context = await fixture();
    try {
      for (const [payload, key] of [
        [{ expectedVersion: 0, idempotencyKey: "k-1", values: {} }, "k-2"],
        [{ expectedVersion: 0, idempotencyKey: "k-1", values: {} }, null],
        [{ expectedVersion: -1, idempotencyKey: "k-1", values: {} }, "k-1"],
        [{ expectedVersion: 0.5, idempotencyKey: "k-1", values: {} }, "k-1"],
        [{ expectedVersion: 0, idempotencyKey: "bad key", values: {} }, "bad key"],
        [{ expectedVersion: 0, idempotencyKey: "k-1", values: {}, force: true }, "k-1"],
      ]) {
        const response = await context.server.inject(put(payload, key));
        assert.deepEqual([response.statusCode, response.json().code], [400, "LIMIT_SETTINGS_REQUEST_INVALID"], JSON.stringify(payload));
      }
      for (const [values, code] of [[{ taskRetries: 11 }, "LIMIT_VALUE_INVALID"], [{ toolCallSeconds: 300 }, "LIMIT_NOT_IN_SETTINGS"],
        [{ nope: 1 }, "LIMIT_UNKNOWN"], ["all", "LIMIT_VALUE_INVALID"]]) {
        const response = await context.server.inject(put({ expectedVersion: 0, idempotencyKey: `value-${code}`, values }));
        assert.deepEqual([response.statusCode, response.json().code], [400, code], JSON.stringify(values));
      }
      const query = await context.server.inject({ method: "GET", url: "/settings/limits?view=raw", headers });
      assert.deepEqual([query.statusCode, query.json().code], [400, "LIMIT_SETTINGS_REQUEST_INVALID"]);
      assert.deepEqual([(await context.record.settings()).version, context.changes], [0, []]);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("ADR-327/NFR-SEC-001: agent credentials, other sign-ins, other people and unauthenticated calls never read or change a limit", async () => {
    const settings = new FakeLimitSettings({ fallback: DEFAULT_ADJUSTABLE_LIMITS });
    const auth = { authorization: "Bearer other-token" };
    const change = { method: "PUT", url: "/settings/limits", headers: { ...auth, "idempotency-key": "other-1" },
      payload: { expectedVersion: 0, idempotencyKey: "other-1", values: { parallelSubagents: 16 } } };
    // The server keeps agent credentials to the bridge namespace, so the route stays invisible to them.
    for (const method of ["agentAttempt", "agentRead"]) {
      const agent = await fixture({ settings, method });
      try {
        for (const request of [{ method: "GET", url: "/settings/limits", headers: auth }, change]) {
          const response = await agent.server.inject(request);
          assert.deepEqual([response.statusCode, response.json().code], [404, "RESOURCE_NOT_FOUND"], `${method} ${request.method}`);
        }
      } finally {
        await agent.server.close();
      }
    }
    // Any other credential reaches the route, which accepts only the local human session.
    const signIn = await fixture({ settings, method: "oidc" });
    try {
      for (const request of [{ method: "GET", url: "/settings/limits", headers: auth }, change]) {
        const response = await signIn.server.inject(request);
        assert.deepEqual([response.statusCode, response.json().code], [403, "LIMIT_SETTINGS_AUTHORITY_REQUIRED"], request.method);
      }
    } finally {
      await signIn.server.close();
    }
    const other = await fixture({ settings, allowed: false });
    try {
      const refused = await other.server.inject(put({ expectedVersion: 0, idempotencyKey: "other-2", values: { parallelSubagents: 16 } }));
      assert.deepEqual([refused.statusCode, refused.json().code], [403, "LIMIT_SETTINGS_AUTHORITY_REQUIRED"]);
      assert.equal((await other.server.inject({ method: "GET", url: "/settings/limits" })).statusCode, 401);
    } finally {
      await other.server.close();
    }
    assert.deepEqual(settings.updates, [], "no refused caller reached the record");
  });

  await assertContractCase("ADR-327: a failed save is reported and live consumers are not told of a change", async () => {
    const settings = new FakeLimitSettings({ fallback: DEFAULT_ADJUSTABLE_LIMITS });
    settings.failNextUpdate(Object.assign(new Error("LIMIT_SETTINGS_CHANGED"), { statusCode: 409, orchestraReasonCode: "LIMIT_SETTINGS_CHANGED" }));
    const context = await fixture({ settings });
    try {
      const response = await context.server.inject(put({ expectedVersion: 0, idempotencyKey: "fail-1", values: { turnHours: 6 } }));
      assert.deepEqual([response.statusCode, response.json().code], [409, "LIMIT_SETTINGS_CHANGED"]);
      assert.deepEqual(context.changes, []);
      assert.equal(settings.limits.value("turnHours"), 24);
    } finally {
      await context.server.close();
    }
  });
}
