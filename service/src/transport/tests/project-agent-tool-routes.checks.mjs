/** ADR-346 route contracts: only the local human reads and changes a project's blocked servers and reads a Task's calls to the agents' own servers. */

import assert from "node:assert/strict";
import { buildHttpServer, registerProjectAgentToolRoutes } from "../../../dist/transport/index.js";
import { parseProjectAgentToolSettings } from "../../../dist/domain/index.js";
import { parseProjectAgentTools, parseTaskAgentToolCalls } from "../../../../schemas/wire/agent-tools.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify the human-only agent tool routes and their typed refusals. */
export async function verifyContract() {
  await assertContractCase("P10TOOLCALLS-01/ADR-346/NFR-SEC-001: only the local human reads and changes the blocked servers; agents and malformed commands are refused", async () => {
    let saved = { version: 0, blocked: [], servers: [{ name: "github", firstSeenAt: "2026-10-03T12:00:00.000Z", blocked: false }] };
    const updates = [];
    const server = await buildHttpServer({
      authenticator: { async authenticate(request) {
        return ["session", "agent", "read"].includes(request.localSessionHeader) ? { status: "authenticated", subject: {
          tenantId: "local", subjectId: "local-user", method: request.localSessionHeader === "agent" ? "agentAttempt"
            : request.localSessionHeader === "read" ? "agentRead" : "localSession" } } : { status: "denied" };
      } },
      requestIds: { nextId: () => "request:tools" }, correlationIds: { nextId: () => "correlation:tools" },
      registerRoutes(instance) {
        registerProjectAgentToolRoutes(instance, {
          authorize: (subject, projectId) => subject.tenantId === "local" && subject.subjectId === "local-user" && projectId === "project:one",
          view: async () => saved,
          async update(projectId, command) {
            updates.push({ projectId, ...command });
            if (command.expectedVersion !== saved.version) throw Object.assign(new Error("AGENT_TOOLS_CHANGED"), { statusCode: 409, orchestraReasonCode: "AGENT_TOOLS_CHANGED" });
            const { blocked } = parseProjectAgentToolSettings({ blocked: command.blocked });
            saved = { version: saved.version + 1, blocked, servers: [...saved.servers.map((entry) => ({ ...entry, blocked: blocked.includes(entry.name) })),
              ...blocked.filter((name) => !saved.servers.some((entry) => entry.name === name)).map((name) => ({ name, blocked: true }))] };
            return saved;
          },
          taskCalls: async (_projectId, workItemId) => ({ workItemId, truncated: false, calls: [{ server: "github", tool: "create_issue",
            calls: 2, failed: 1, lastAt: "2026-10-03T12:03:00.000Z", lastOutcome: "failed", lastReasonCode: "TOOL_NOT_FOUND", blocked: true }] }),
        });
      },
    });
    const url = "/projects/project:one/agent-tools";
    const put = (payload, headers = {}) => server.inject({ method: "PUT", url, payload,
      headers: { "x-orchestra-session": "session", "idempotency-key": "tools:1", ...headers } });
    try {
      assert.equal((await server.inject({ method: "GET", url })).statusCode, 401);
      for (const header of ["agent", "read"]) {
        assert.equal((await server.inject({ method: "GET", url, headers: { "x-orchestra-session": header } })).statusCode, 404,
          "agent credentials never see which servers the human allows");
        assert.equal((await put({ expectedVersion: 0, idempotencyKey: "tools:1", blocked: [] }, { "x-orchestra-session": header })).statusCode, 404);
        assert.equal((await server.inject({ method: "GET", url: "/projects/project:one/tasks/task-1/agent-tool-calls",
          headers: { "x-orchestra-session": header } })).statusCode, 404);
      }
      assert.equal((await server.inject({ method: "GET", url: url.replace("project:one", "project:other"),
        headers: { "x-orchestra-session": "session" } })).statusCode, 404);
      const view = await server.inject({ method: "GET", url, headers: { "x-orchestra-session": "session" } });
      assert.equal(view.statusCode, 200, view.body);
      assert.deepEqual(parseProjectAgentTools(JSON.parse(view.body)).limits, { blocked: 64, name: 128 });
      for (const payload of [{ expectedVersion: 0, blocked: [] }, { expectedVersion: 0, idempotencyKey: "other", blocked: [] },
        { expectedVersion: -1, idempotencyKey: "tools:1", blocked: [] }, { expectedVersion: 0, idempotencyKey: "tools:1", blocked: [], force: true }]) {
        const response = await put(payload);
        assert.equal(response.statusCode, 400, JSON.stringify(payload));
        assert.match(response.body, /AGENT_TOOLS_REQUEST_INVALID/u);
      }
      const reserved = await put({ expectedVersion: 0, idempotencyKey: "tools:1", blocked: ["orchestra"] });
      assert.equal(reserved.statusCode, 400);
      assert.match(reserved.body, /AGENT_TOOLS_NAME_RESERVED/u, "a refused list names its reason");
      const changed = await put({ expectedVersion: 0, idempotencyKey: "tools:1", blocked: ["github", "notion"] });
      assert.equal(changed.statusCode, 200, changed.body);
      const after = parseProjectAgentTools(JSON.parse(changed.body));
      assert.deepEqual(after.blocked, ["github", "notion"]);
      assert.deepEqual(after.servers.map(({ name, blocked }) => [name, blocked]), [["github", true], ["notion", true]]);
      assert.equal(updates.at(-1).subjectId, "local-user");
      assert.equal((await put({ expectedVersion: 0, idempotencyKey: "tools:1", blocked: [] })).statusCode, 409);
      const calls = await server.inject({ method: "GET", url: "/projects/project:one/tasks/task-1/agent-tool-calls",
        headers: { "x-orchestra-session": "session" } });
      assert.equal(calls.statusCode, 200, calls.body);
      assert.equal(parseTaskAgentToolCalls(JSON.parse(calls.body), "task-1").calls[0].lastReasonCode, "TOOL_NOT_FOUND");
      assert.equal((await server.inject({ method: "GET", url: "/projects/project:one/tasks/bad%20id/agent-tool-calls",
        headers: { "x-orchestra-session": "session" } })).statusCode, 400);
      assert.equal((await server.inject({ method: "GET", url: "/projects/project:one/tasks/task-1/agent-tool-calls?all=1",
        headers: { "x-orchestra-session": "session" } })).statusCode, 400);
    } finally {
      await server.close();
    }
  });
}
