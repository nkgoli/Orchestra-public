/** Desktop lease and MCP relay route contracts using the real supervisor and fake upstream connections. */

import assert from "node:assert/strict";
import {
  buildHttpServer,
  registerDesktopControlRoutes, registerMcpAgentRoutes,
} from "../../../dist/transport/index.js";
import { DesktopControlSupervisor } from "../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { FakeMcpConnections } from "../../../../testkit/src/index.mjs";

/** Verify exact-attempt authority, lease exclusivity, Stop cancellation and stale-epoch rejection without operating the desktop. */
export async function verifyContract() {
  const packet = {
    tenantId: "tenant:local",
    agentId: "agent-one",
    attemptId: "local-e0000000-0000-4000-8000-000000000004",
    task: {
      workItemId: "task:one",
      workItemKey: "TASK-1",
      scope: { tenantId: "tenant:local", projectId: "project:one" },
    },
  };

  const second = { ...packet, agentId: "agent-two", attemptId: "local-52a7d439-3542-4270-93e0-081d5c391f01",
    task: { ...packet.task, workItemId: "task:two", workItemKey: "TASK-2" } };
  let managerActive = true;
  /** The owner's refusal, as production's mcpError raises it. */
  const refused = () => Object.assign(new Error("DESKTOP_CONTROL_AUTHORITY_REQUIRED"), { statusCode: 403, orchestraReasonCode: "DESKTOP_CONTROL_AUTHORITY_REQUIRED" });
  // ADR-410: cases shorten the hold limit, the wait, the hold check and the idle time; the defaults are production's.
  let holdLimit = 600_000, waitLimit = 45_000, checkInterval = 5_000, idleLimit = 5_000;
  const dependencies = {
    supervisor: new DesktopControlSupervisor(),
    holdMs: () => holdLimit, waitMs: () => waitLimit, holdCheckMs: () => checkInterval, idleMs: () => idleLimit,
    /** Return packet one for the foreign subject too, to test the route's independent attempt-identity fence. */
    executionTask: (subjectId) => {
      if (subjectId === `agent-attempt:${second.attemptId}`) return second;
      if (subjectId !== `agent-attempt:${packet.attemptId}` && subjectId !== "agent-attempt:attempt:foreign") {
        throw Object.assign(new Error("AGENT_BRIDGE_SESSION_NOT_FOUND"), {
          statusCode: 404,
        });
      }
      return packet;
    },
    owner: async (subjectId) => {
      // The Agent's human conversation has no desktop authority; refusals carry their reason as production's mcpError does.
      if (subjectId === "manager-context:human-turn") throw refused();
      if (subjectId === "manager-context:current-turn") return {
        attemptId: "attempt:manager-desktop:turn-1", agentId: "manager-one", taskTitle: "Manager",
        validate: async () => {
          if (!managerActive) throw Object.assign(new Error("MANAGER_CONTEXT_AUTHORITY_CHANGED"), { statusCode: 409 });
        },
      };
      const resolved = dependencies.executionTask(subjectId);
      if (subjectId !== `agent-attempt:${resolved.attemptId}`) throw refused();
      return { attemptId: resolved.attemptId, agentId: resolved.agentId,
        taskTitle: resolved.task.workItemKey, validate: async () => undefined };
    },
  };
  /** Each agent's ACP host has its own MCP runtime session. */
  const mcpHeaders = (token, session) => ({ authorization: `Bearer ${token}`, "x-orchestra-mcp-runtime-session": session.repeat(32) });

  const connections = new FakeMcpConnections(); connections.discovery.name = "Windows-MCP";
  const connection = { id: "connection:desktop", url: "http://127.0.0.1:9000/mcp", enabled: true, revision: 1, discovery: connections.discovery };
  const server = await buildHttpServer({
    authenticator: {
      /** Distinguish the owning attempt, a foreign attempt and a local human session. */
      async authenticate(request) {
        const token = request.authorizationHeader?.replace(/^Bearer /u, "");
        if (token === "manager-token" || token === "human-manager-token") {
          return { status: "authenticated", subject: {
            tenantId: "tenant:local", subjectId: token === "manager-token" ? "manager-context:current-turn" : "manager-context:human-turn",
            method: "agentAttempt",
          } };
        }
        if (token === "agent-one-token" || token === "foreign-agent-token" || token === "agent-two-token") {
          return {
            status: "authenticated",
            subject: { tenantId: "tenant:local", subjectId: token === "agent-one-token"
              ? `agent-attempt:${packet.attemptId}` : token === "agent-two-token"
                ? `agent-attempt:${second.attemptId}` : "agent-attempt:attempt:foreign", method: "agentAttempt" },
          };
        }
        if (request.localSessionHeader === "human-session") {
          return {
            status: "authenticated",
            subject: { tenantId: "tenant:local", subjectId: "human", method: "localSession" },
          };
        }
        return { status: "denied" };
      },
    },
    requestIds: { nextId: () => "request:desktop" },
    correlationIds: { nextId: () => "correlation:desktop" },
    /** Connect lease routes and the MCP relay to a synthetic gateway and upstream. */
    registerRoutes(instance) {
      registerDesktopControlRoutes(instance, dependencies);
      registerMcpAgentRoutes(instance, { desktop: dependencies, connections,
        configuration: async () => ({ projectId: "project:one", configuration: { version: 1,
          connections: [connection, { ...connection, id: "connection:search", discovery: { ...connection.discovery, name: "Search" } }],
          bundledServers: [{ id: "bundled:windows-mcp", name: "Windows-MCP", enabled: true }],
        } }),
        execution: async () => ({ projectId: "project:one", attemptId: packet.attemptId, correlationId: "correlation:desktop" }),
        // Exercise the relay execute callback without starting an SDK server or desktop process.
        gateway: { handle: async (_request, response, body, input) => {
          try { response.end(JSON.stringify(await input.execute("tools/call", body, new AbortController().signal))); }
          catch (error) { response.statusCode = error.statusCode ?? 503; response.end(JSON.stringify({ code: error.message })); }
        } },
      });
    },
  });

  try {
  // inject() dispatches only once awaited; Promise.resolve starts it now.
  const call = (token, session, name = "Snapshot") => Promise.resolve(server.inject({ method: "POST",
    url: "/agent/v1/mcp/connection:desktop", headers: mcpHeaders(token, session), payload: { name } }));
  const closeHost = (token, session) => server.inject({ method: "DELETE", url: "/agent/v1/mcp/configuration", headers: mcpHeaders(token, session) });
  const until = async (condition) => {
    for (let turn = 0; turn < 200 && !condition(); turn++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(condition(), "condition reached");
  };
  await assertContractCase("FR-TOOL-001/NFR-SEC-001: Manager discovers and invokes Windows MCP during an active turn", async () => {
    const managerCatalog = await server.inject({ method: "GET", url: "/agent/v1/mcp/configuration",
      headers: mcpHeaders("manager-token", "c") });
    assert.equal(managerCatalog.statusCode, 200, managerCatalog.body);
    assert.deepEqual(managerCatalog.json().connections.map(({ id }) => id),
      ["connection:desktop", "connection:search", "bundled:windows-mcp"]);
    const agentCatalog = await server.inject({ method: "GET", url: "/agent/v1/mcp/configuration",
      headers: mcpHeaders("agent-one-token", "a") });
    assert.deepEqual(agentCatalog.json().connections.map(({ id }) => id),
      ["connection:desktop", "connection:search", "bundled:windows-mcp"]);
    const snapshot = await call("manager-token", "c");
    assert.equal(snapshot.statusCode, 200, snapshot.body);
    assert.equal(dependencies.supervisor.observe().controller?.agentId, "manager-one");
    await closeHost("manager-token", "c");
    assert.equal(dependencies.supervisor.observe().state, "free");
    const forwarded = connections.calls.filter(entry => entry.operation === "request").length;
    managerActive = false;
    const ended = await call("manager-token", "c");
    assert.equal(ended.statusCode, 409, ended.body);
    assert.equal(ended.json().code, "MANAGER_CONTEXT_AUTHORITY_CHANGED");
    assert.equal(connections.calls.filter(entry => entry.operation === "request").length, forwarded);
    managerActive = true;
    const otherTool = await server.inject({ method: "POST", url: "/agent/v1/mcp/connection:search",
      headers: mcpHeaders("manager-token", "c"), payload: { name: "Search" } });
    assert.equal(otherTool.statusCode, 200, otherTool.body);
  });
  await assertContractCase("FR-RUNTIME-004/009: the four smoke tools reach the desktop upstream through real route authorization", async () => {
    const priorRequests = connections.calls.filter(call => call.operation === "request").length;
    for (const [name, args] of [["DisplayInventory", {}], ["Snapshot", {}], ["Process", { mode: "list" }], ["Notification", { title: "Fixture", message: "No real toast" }]]) {
      const result = await server.inject({ method: "POST", url: "/agent/v1/mcp/connection:desktop", headers: mcpHeaders("agent-one-token", "a"), payload: { name, arguments: args } });
      assert.equal(result.statusCode, 200, result.body);
    }
    assert.equal(connections.calls.filter(call => call.operation === "request").length, priorRequests + 4);
    const foreign = await server.inject({ method: "POST", url: "/agent/v1/mcp/connection:desktop", headers: mcpHeaders("foreign-agent-token", "f"), payload: { name: "Snapshot" } });
    assert.equal(foreign.statusCode, 403); assert.equal(foreign.json().code, "DESKTOP_CONTROL_AUTHORITY_REQUIRED");
    assert.equal(connections.calls.filter(call => call.operation === "request").length, priorRequests + 4, "unauthorized calls never reach upstream");
    // ADR-255: a short run of calls keeps control; closing the host gives it up.
    assert.equal(dependencies.supervisor.observe().controller?.agentId, "agent-one");
    await closeHost("agent-one-token", "a");
    assert.equal(dependencies.supervisor.observe().state, "free");
  });
  await assertContractCase("ADR-255: another agent's desktop call waits its turn instead of failing busy", async () => {
    assert.equal((await call("agent-one-token", "a")).statusCode, 200);
    const priorRequests = connections.calls.filter(entry => entry.operation === "request").length;
    const waiting = call("agent-two-token", "b");
    await until(() => dependencies.supervisor.observe().waiters === 1);
    assert.equal(connections.calls.filter(entry => entry.operation === "request").length, priorRequests, "the waiting call has not run");
    await closeHost("agent-one-token", "a");
    const turn = await waiting;
    assert.equal(turn.statusCode, 200, turn.body);
    assert.equal(dependencies.supervisor.observe().controller?.agentId, "agent-two");
    await closeHost("agent-two-token", "b");
    assert.equal(dependencies.supervisor.observe().state, "free");
  });
  await assertContractCase("ADR-281: Manager and Task calls share FIFO control; a stale queued Manager turn cannot invoke tools", async () => {
    assert.equal((await call("agent-one-token", "a")).statusCode, 200);
    const priorRequests = connections.calls.filter(entry => entry.operation === "request").length;
    const queued = call("manager-token", "c");
    await until(() => dependencies.supervisor.observe().waiters === 1);
    assert.equal(connections.calls.filter(entry => entry.operation === "request").length, priorRequests);
    managerActive = false;
    await closeHost("agent-one-token", "a");
    const stale = await queued;
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().code, "MANAGER_CONTEXT_AUTHORITY_CHANGED");
    assert.equal(connections.calls.filter(entry => entry.operation === "request").length, priorRequests);
    assert.equal(dependencies.supervisor.observe().state, "free");
    managerActive = true;
    assert.equal((await call("manager-token", "c")).statusCode, 200);
    assert.equal(dependencies.supervisor.observe().controller?.agentId, "manager-one");
    const waitingAgent = call("agent-two-token", "b");
    await until(() => dependencies.supervisor.observe().waiters === 1);
    await closeHost("manager-token", "c");
    assert.equal((await waitingAgent).statusCode, 200);
    await closeHost("agent-two-token", "b");
  });
  await assertContractCase("FR-RUNTIME-009/ADR-255: Stop cancels the active desktop request and ends every wait", async () => {
    const original = connections.request.bind(connections); let announce;
    const started = new Promise(resolve => { announce = resolve; });
    // Hold the upstream call until Stop aborts it, leaving the lease occupied for the race.
    connections.request = async (_connection, _context, _method, _params, signal) => { announce(); return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("MCP_REQUEST_CANCELLED"), { statusCode: 409 })), { once: true })); };
    try {
      const first = call("agent-one-token", "a"); await started;
      const queued = call("agent-two-token", "b");
      await until(() => dependencies.supervisor.observe().waiters === 1);
      await dependencies.supervisor.stop();
      assert.equal((await first).json().code, "MCP_REQUEST_CANCELLED");
      const ended = await queued;
      assert.equal(ended.statusCode, 409);
      assert.equal(ended.json().code, "DESKTOP_CONTROL_STOPPED");
      /** Request a lease for the same owner so the test can compare epochs across Stop. */
      const acquire = () => dependencies.supervisor.acquire({ attemptId: packet.attemptId, agentId: packet.agentId, idempotencyKey: "epoch" });
      const old = await acquire(); await dependencies.supervisor.stop(); const current = await acquire();
      assert.notEqual(current.leaseEpoch, old.leaseEpoch);
      assert.equal((await dependencies.supervisor.release({ attemptId: packet.attemptId, leaseEpoch: old.leaseEpoch })).released, false);
      assert.equal((await dependencies.supervisor.renew({ attemptId: packet.attemptId, leaseEpoch: old.leaseEpoch })).granted, false);
      assert.equal(dependencies.supervisor.observe().state, "controlled");
    } finally { connections.request = original; await dependencies.supervisor.stop(); await closeHost("agent-one-token", "a"); }
  });
  /** take_desktop and release_desktop as Orchestra's MCP tools send them, with or without the host's runtime session. */
  const take = (token, session) => Promise.resolve(server.inject({ method: "POST", url: "/agent/v1/desktop/take",
    headers: session === undefined ? { authorization: `Bearer ${token}` } : mcpHeaders(token, session), payload: {} }));
  const release = (token) => server.inject({ method: "POST", url: "/agent/v1/desktop/release", headers: { authorization: `Bearer ${token}` }, payload: {} });
  /** The desktop's timers are unref'd in production; keep the event loop alive while a case waits on one. */
  const alive = (step) => async () => { const timer = setInterval(() => undefined, 1_000); try { await step(); } finally { clearInterval(timer); } };
  await assertContractCase("ADR-410/FR-TOOL-001: take_desktop waits its turn behind a Windows-MCP call, holds the desktop and passes it on at release", alive(async () => {
    assert.equal((await call("agent-one-token", "a")).statusCode, 200);
    const waiting = take("agent-two-token", "b");
    await until(() => dependencies.supervisor.observe().waiters === 1);
    await closeHost("agent-one-token", "a");
    const taken = await waiting;
    assert.equal(taken.statusCode, 200, taken.body);
    assert.deepEqual(taken.json(), { granted: true, waiters: 0, holdSeconds: 600 });
    assert.equal(taken.headers["cache-control"], "no-store");
    assert.equal(dependencies.supervisor.observe().controller?.agentId, "agent-two");
    assert.deepEqual((await take("agent-two-token", "b")).json(), { granted: true, waiters: 0, holdSeconds: 600, alreadyHeld: true },
      "taking it again answers at once");
    const next = call("agent-one-token", "a");
    await until(() => dependencies.supervisor.observe().waiters === 1);
    assert.deepEqual((await release("agent-two-token")).json(), { released: true });
    assert.equal((await next).statusCode, 200, "the next agent in the queue gets the desktop");
    assert.equal(dependencies.supervisor.observe().controller?.agentId, "agent-one");
    await closeHost("agent-one-token", "a");
    assert.equal(dependencies.supervisor.observe().state, "free");
    assert.deepEqual((await release("agent-two-token")).json(), { released: false }, "nothing is left to give back");
  }));
  await assertContractCase("ADR-410: a taken desktop outlives its holder's Windows-MCP calls and their failures; an untaken one goes when idle", alive(async () => {
    idleLimit = 20;
    const original = connections.request.bind(connections);
    try {
      assert.equal((await take("agent-one-token")).json().granted, true, "a take without the host's session still holds");
      assert.equal((await call("agent-one-token", "a")).statusCode, 200);
      connections.request = async () => { throw Object.assign(new Error("MCP_UPSTREAM_FAILED"), { statusCode: 502 }); };
      assert.notEqual((await call("agent-one-token", "a")).statusCode, 200);
      connections.request = original;
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(dependencies.supervisor.observe().controller?.agentId, "agent-one", "still held well past the idle time");
      assert.deepEqual((await release("agent-one-token")).json(), { released: true });
      assert.equal(dependencies.supervisor.observe().state, "free");
      assert.equal((await call("agent-one-token", "a")).statusCode, 200);
      await until(() => dependencies.supervisor.observe().state === "free");
    } finally { connections.request = original; idleLimit = 5_000; await closeHost("agent-one-token", "a"); }
  }));
  await assertContractCase("ADR-410: an ended turn, a closed host, Stop and the hold limit each pass a taken desktop on", alive(async () => {
    checkInterval = 10;
    try {
      assert.equal((await take("manager-token", "c")).json().granted, true);
      assert.equal(dependencies.supervisor.observe().controller?.agentId, "manager-one");
      managerActive = false;
      await until(() => dependencies.supervisor.observe().state === "free");
      managerActive = true;
      assert.equal((await take("agent-one-token", "a")).json().granted, true);
      await closeHost("agent-one-token", "a");
      assert.equal(dependencies.supervisor.observe().state, "free", "the host's closing gives it up");
      assert.equal((await take("agent-two-token", "b")).json().granted, true);
      await dependencies.supervisor.stop();
      assert.equal(dependencies.supervisor.observe().state, "free");
      assert.deepEqual((await take("agent-two-token", "b")).json(), { granted: true, waiters: 0, holdSeconds: 600 }, "after Stop it is taken anew");
      assert.deepEqual((await release("agent-two-token")).json(), { released: true });
      holdLimit = 30;
      assert.deepEqual((await take("agent-one-token", "a")).json(), { granted: true, waiters: 0, holdSeconds: 0 });
      await until(() => dependencies.supervisor.observe().state === "free");
    } finally { checkInterval = 5_000; holdLimit = 600_000; managerActive = true; await closeHost("agent-one-token", "a"); }
  }));
  await assertContractCase("ADR-410: a take that runs out of wait keeps its place, and taking again resumes it", alive(async () => {
    waitLimit = 30;
    try {
      assert.equal((await take("agent-one-token", "a")).json().granted, true);
      const timedOut = await take("agent-two-token", "b");
      assert.equal(timedOut.statusCode, 200, timedOut.body);
      assert.deepEqual(timedOut.json(), { granted: false, reasonCode: "DESKTOP_CONTROL_WAIT_TIMEOUT", waiters: 1,
        next: "Another agent has the desktop. Call take_desktop again to keep your place, or do other work first." });
      assert.equal((await take("manager-token", "c")).json().waiters, 2, "a later agent queues behind the kept place");
      assert.deepEqual((await release("agent-one-token")).json(), { released: true });
      assert.equal(dependencies.supervisor.observe().controller?.agentId, "agent-two", "the kept place comes first");
      assert.deepEqual((await take("agent-two-token", "b")).json(), { granted: true, waiters: 1, holdSeconds: 600 });
      assert.deepEqual((await release("manager-token")).json(), { released: false }, "giving up a kept place");
      assert.equal(dependencies.supervisor.observe().waiters, 0);
      assert.deepEqual((await release("agent-two-token")).json(), { released: true });
      assert.equal(dependencies.supervisor.observe().state, "free");
    } finally { waitLimit = 45_000; }
  }));
  await assertContractCase("ADR-410/NFR-SEC-001: the human session, a local session, another attempt, input, a bad session and no sign-in are refused", async () => {
    for (const [headers, status, code] of [
      [{ authorization: "Bearer human-manager-token" }, 403, "DESKTOP_CONTROL_AUTHORITY_REQUIRED"],
      [{ "x-orchestra-session": "human-session" }, 403, "DESKTOP_CONTROL_AUTHORITY_REQUIRED"],
      [{ authorization: "Bearer foreign-agent-token" }, 403, "DESKTOP_CONTROL_AUTHORITY_REQUIRED"],
      [{}, 401, undefined],
    ]) {
      for (const operation of ["take", "release"]) {
        const result = await server.inject({ method: "POST", url: `/agent/v1/desktop/${operation}`, headers, payload: {} });
        assert.equal(result.statusCode, status, `${operation}: ${result.body}`);
        if (code !== undefined) assert.equal(result.json().code, code, operation);
      }
    }
    const withInput = await server.inject({ method: "POST", url: "/agent/v1/desktop/take", headers: { authorization: "Bearer agent-one-token" }, payload: { force: true } });
    assert.deepEqual([withInput.statusCode, withInput.json().code], [400, "DESKTOP_CONTROL_REQUEST_INVALID"]);
    const badSession = await server.inject({ method: "POST", url: "/agent/v1/desktop/take",
      headers: { authorization: "Bearer agent-one-token", "x-orchestra-mcp-runtime-session": "not-a-session" }, payload: {} });
    assert.deepEqual([badSession.statusCode, badSession.json().code], [400, "MCP_RUNTIME_SESSION_REQUIRED"]);
    assert.equal(dependencies.supervisor.observe().state, "free", "no refusal takes the desktop");
  });
  await assertContractCase("FR-RUNTIME-004/009: a production local attempt acquires, renews and releases its desktop lease", async () => {
    const response = await server.inject({
      method: "POST",
      url: "/agent/v1/desktop/lease/acquire",
      headers: {
        authorization: "Bearer agent-one-token",
        "idempotency-key": "desktop-lease-1",
      },
      payload: { idempotencyKey: "desktop-lease-1" },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().granted, true);
    for (const operation of ["renew", "release"]) {
      const result = await server.inject({ method: "POST", url: `/agent/v1/desktop/lease/${operation}`,
        headers: { authorization: "Bearer agent-one-token", "idempotency-key": "desktop-lease" }, payload: {} });
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.json()[operation === "renew" ? "granted" : "released"], true);
    }
  });

  await assertContractCase("NFR-SEC-001: another attempt cannot acquire, renew or release a resolved foreign Task packet", async () => {
    for (const operation of ["acquire", "renew", "release"]) {
      const result = await server.inject({ method: "POST", url: `/agent/v1/desktop/lease/${operation}`,
        headers: { authorization: "Bearer foreign-agent-token", "idempotency-key": "desktop-lease" },
        payload: operation === "acquire" ? { idempotencyKey: "desktop-lease" } : {} });
      assert.equal(result.statusCode, 403, result.body);
      assert.equal(result.json().code, "DESKTOP_CONTROL_AUTHORITY_REQUIRED");
    }
    assert.equal(dependencies.supervisor.observe().state, "free");
  });

  await assertContractCase("FR-RUNTIME-009: mismatched lease keys do not acquire control", async () => {
    const response = await server.inject({ method: "POST", url: "/agent/v1/desktop/lease/acquire",
      headers: { authorization: "Bearer agent-one-token", "idempotency-key": "header-key" },
      payload: { idempotencyKey: "body-key" } });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, "DESKTOP_CONTROL_REQUEST_INVALID");
    assert.equal(dependencies.supervisor.observe().state, "free");
  });

  await assertContractCase("FR-DESKTOP: a non-agent (local session) caller is denied desktop control authority", async () => {
    const response = await server.inject({
      method: "POST",
      url: "/agent/v1/desktop/lease/acquire",
      headers: {
        "x-orchestra-session": "human-session",
        "idempotency-key": "desktop-lease-human",
      },
      payload: { idempotencyKey: "desktop-lease-human" },
    });
    assert.equal(response.statusCode, 403, response.body);
    assert.equal(response.json().code, "DESKTOP_CONTROL_AUTHORITY_REQUIRED");
  });

  await assertContractCase("FR-DESKTOP: an unauthenticated caller is refused", async () => {
    const response = await server.inject({
      method: "POST",
      url: "/agent/v1/desktop/lease/acquire",
      headers: { "idempotency-key": "desktop-lease-none" },
      payload: { idempotencyKey: "desktop-lease-none" },
    });
    assert.equal(response.statusCode, 401, response.body);
  });
  } finally { await server.close(); }
}
