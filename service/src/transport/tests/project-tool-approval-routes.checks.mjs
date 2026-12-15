import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { parseProjectToolApproval, parseProjectToolPermissionState } from "@orchestra/schemas/wire/tool-permissions";
import { ProjectToolApproval } from "../../../dist/application/index.js";
import { buildHttpServer, registerToolPermissionRoutes } from "../../../dist/transport/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";


export async function verifyContract() {
  await assertContractCase("project-wide consent requires a local human, persists, is scoped and never replays over Stop", async t => {
    const events = new FakeEventStore();
    const fresh = () => new ProjectToolApproval({ events, now: () => new Date().toISOString(), nextId: () => randomUUID() });
    let store = fresh();
    const takeover = new ProjectToolApproval({ events, purpose: "managerTakeover", now: () => new Date().toISOString(), nextId: randomUUID });
    const server = await buildHttpServer({
      authenticator: { authenticate: async request => ({ status: "authenticated", subject: {
        tenantId: "local", subjectId: "human", method: request.authorizationHeader ? "agentAttempt" : "localSession",
      } }) },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      registerRoutes(instance) {
        registerToolPermissionRoutes(instance, {
          authorize: (_, project) => ["first", "second"].includes(project),
          list: async () => [], autoApprovals: () => [],
          decide: async () => "expired", stopAutoApproval: () => "expired",
          managerTakeover: {
            read: project => takeover.read("local", project),
            set: (project, subject, command) => takeover.set("local", project, subject, command),
          },
          projectApproval: {
            read: project => store.read("local", project),
            set: (project, subject, command) => store.set("local", project, subject, command),
          },
        });
      },
    });
    t.after(() => server.close());
    const path = id => "/projects/" + id + "/tool-permissions";
    const read = async project => parseProjectToolPermissionState((await server.inject(path(project) + "?includeAutoApprovals=1")).json());
    const change = (project, payload, key = randomUUID(), agent = false) => server.inject({
      url: path(project) + "/project-approval", method: "POST", payload,
      headers: { "idempotency-key": key, ...(agent ? { authorization: "Bearer fixture" } : {}) },
    });
    const enable = { enabled: true, expectedVersion: 0 };
    assert.deepEqual((await read("first")).projectApproval, { enabled: false, version: 0 });
    assert.equal((await change("first", enable, randomUUID(), true)).statusCode, 404);
    assert.equal((await change("outside", enable)).statusCode, 404);
    assert.equal((await change("first", enable, "bad")).statusCode, 400);
    for (const body of [{ enabled: "true", expectedVersion: 0 }, { ...enable, projectId: "second" },
      { ...enable, expectedVersion: -1 }, { enabled: true }]) assert.equal((await change("first", body)).statusCode, 400);
    const key = randomUUID();
    const first = await change("first", enable, key);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.headers["cache-control"], "no-store");
    assert.deepEqual(parseProjectToolApproval(first.json()), { enabled: true, version: 1 });
    store = fresh();
    assert.equal((await read("first")).projectApproval.enabled, true);
    assert.equal((await read("second")).projectApproval.enabled, false);
    assert.equal((await change("first", enable)).statusCode, 409);
    const stopped = { enabled: false, version: 2 };
    const request = (project = "first", payload, options = {}) => server.inject({
      method: payload ? "POST" : "GET", url: "/projects/" + project + "/manager-takeover",
      ...(payload ? { payload } : {}), headers: { ...(payload ? { "idempotency-key": key } : {}), ...options },
    });
    for (const body of [undefined, enable]) {
      assert.equal((await request("first", body, { authorization: "Bearer fixture" })).statusCode, 404);
      assert.equal((await request("outside", body)).statusCode, 404);
    }
    assert.equal((await request("first", enable, { "idempotency-key": "bad" })).statusCode, 400);
    for (const payload of [{ ...enable, requestedBy: "human" }, { ...enable, enabled: 1 }, { enabled: true }])
      assert.equal((await request("first", payload)).statusCode, 400);
    const initial = await request();
    assert.equal(initial.headers["cache-control"], "no-store");
    assert.deepEqual(initial.json(), { enabled: false, version: 0 });
    const granted = await request("first", enable);
    assert.equal(granted.headers["cache-control"], "no-store");
    assert.deepEqual(parseProjectToolApproval(granted.json()), { enabled: true, version: 1 });
    assert.equal((await request("first", enable, { "idempotency-key": randomUUID() })).statusCode, 409);
    assert.deepEqual((await request("second")).json(), { enabled: false, version: 0 });
    assert.deepEqual((await change("first", { enabled: false, expectedVersion: 1 })).json(), stopped);
    assert.deepEqual((await change("first", enable, key)).json(), stopped);
    assert.deepEqual((await read("first")).projectApproval, stopped);
    assert.equal((await request()).json().enabled, true);
    assert.deepEqual((await request("first", { enabled: false, expectedVersion: 1 }, { "idempotency-key": randomUUID() })).json(), stopped);
    assert.deepEqual((await request("first", enable)).json(), stopped);
    assert.deepEqual((await server.inject(path("first"))).json(), []);
  });

  await assertContractCase("older services keep manual controls and malformed records never imply approval", () => {
    assert.deepEqual(parseProjectToolPermissionState([]), { requests: [], autoApprovals: [] });
    const state = { requests: [], autoApprovals: [] };
    assert.deepEqual(parseProjectToolPermissionState(state), state);
    for (const projectApproval of [null, { enabled: true }, { enabled: true, version: 0 },
      { enabled: "true", version: 1 }, { enabled: false, version: -1 }]) {
      assert.throws(() => parseProjectToolPermissionState({ ...state, projectApproval }));
    }
  });
}
