/** Research run route contracts (ADR-354): the human reads a journal and steers a run with the local session; the exact live owner records steps through the bridge. */

import assert from "node:assert/strict";
import { buildHttpServer, registerAgentBridgeRoutes, registerResearchRunRoutes } from "../../../dist/transport/index.js";
import { ResearchRunError } from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const SPECIFICATION = { method: "sources", objective: "Compare caching strategies.", maxMinutes: 60, maxAttempts: 20 };

/** Session, agent-attempt and read tokens, as the sidecar authenticates them. */
const authenticator = { authenticate: async (request) => {
  if (request.localSessionHeader === "session") {
    return { status: "authenticated", subject: { tenantId: "tenant-1", subjectId: "local-user", method: "localSession" } };
  }
  const token = request.authorizationHeader?.replace(/^Bearer /u, "");
  return token === "agent" || token === "reader"
    ? { status: "authenticated", subject: { tenantId: "tenant-1", subjectId: "attempt:1", method: token === "agent" ? "agentAttempt" : "agentRead" } }
    : { status: "denied" };
} };

/** Verify the human routes and the agent's step route. */
export async function verifyContract() {
  await assertContractCase("ADR-354/NFR-SEC-001: the journal and the controls need the local session, exact fields and a matching replay key", async () => {
    const calls = [];
    const server = await buildHttpServer({
      authenticator,
      requestIds: { nextId: () => "request-research" }, correlationIds: { nextId: () => "correlation-research" },
      registerRoutes(instance) {
        registerResearchRunRoutes(instance, {
          journal: async (input) => { calls.push(["journal", input]); return { workItemId: input.workItemId, runVersion: 3, total: 3, questions: [], entries: [] }; },
          control: async (input) => {
            calls.push(["control", input]);
            if (input.workItemId === "task:stopped") throw Object.assign(new Error("RESEARCH_RUN_NOT_ACTIVE"), { statusCode: 409, orchestraReasonCode: "RESEARCH_RUN_NOT_ACTIVE" });
            return { workItemId: input.workItemId, action: input.action, runVersion: 4, status: "paused", finishRequested: false };
          },
          authorize: (subject, projectId) => subject.subjectId === "local-user" && projectId === "project-1",
        });
      },
    });
    const session = { "x-orchestra-session": "session" };
    const post = (url, payload, headers = {}) => server.inject({ method: "POST", url, payload, headers: { ...session, ...headers } });
    try {
      const page = await server.inject({ method: "GET", url: "/projects/project-1/tasks/task%3A1/research?after=2", headers: session });
      assert.equal(page.statusCode, 200, page.body);
      assert.deepEqual(calls.shift(), ["journal", { projectId: "project-1", workItemId: "task:1", after: 2 }]);
      for (const url of ["/projects/project-1/tasks/task%3A1/research?after=-1", "/projects/project-1/tasks/task%3A1/research?after=x",
        "/projects/project-1/tasks/task%3A1/research?view=all"]) {
        assert.equal((await server.inject({ method: "GET", url, headers: session })).statusCode, 400, url);
      }
      // Agent credentials and other projects read as not found.
      assert.equal((await server.inject({ method: "GET", url: "/projects/project-1/tasks/task%3A1/research", headers: { authorization: "Bearer agent" } })).statusCode, 404);
      assert.equal((await server.inject({ method: "GET", url: "/projects/project-2/tasks/task%3A1/research", headers: session })).statusCode, 404);
      const paused = await post("/projects/project-1/tasks/task%3A1/research/pause", { idempotencyKey: "pause-1" }, { "idempotency-key": "pause-1" });
      assert.equal(paused.statusCode, 200, paused.body);
      assert.deepEqual(calls.shift(), ["control", { projectId: "project-1", workItemId: "task:1", action: "pause", idempotencyKey: "pause-1",
        subjectId: "local-user", correlationId: "correlation-research" }]);
      const resumed = await post("/projects/project-1/tasks/task%3A1/research/resume", { idempotencyKey: "resume-1", maxMinutes: 90, maxAttempts: 30 },
        { "idempotency-key": "resume-1" });
      assert.equal(resumed.statusCode, 200, resumed.body);
      assert.deepEqual([calls[0][1].maxMinutes, calls[0][1].maxAttempts], [90, 30]);
      calls.length = 0;
      for (const [url, payload, key] of [
        ["/projects/project-1/tasks/task%3A1/research/pause", { idempotencyKey: "pause-2" }, "other"],
        ["/projects/project-1/tasks/task%3A1/research/pause", { idempotencyKey: "pause-2", maxMinutes: 90 }, "pause-2"],
        ["/projects/project-1/tasks/task%3A1/research/resume", { idempotencyKey: "resume-2", maxMinutes: 1.5 }, "resume-2"],
        ["/projects/project-1/tasks/task%3A1/research/restart", { idempotencyKey: "restart-1" }, "restart-1"],
      ]) {
        assert.equal((await post(url, payload, { "idempotency-key": key })).statusCode, 400, `${url} ${JSON.stringify(payload)}`);
      }
      assert.deepEqual(calls, [], "malformed controls never reach the run");
      const refused = await post("/projects/project-1/tasks/task%3Astopped/research/stop", { idempotencyKey: "stop-1" }, { "idempotency-key": "stop-1" });
      assert.deepEqual([refused.statusCode, refused.json().code], [409, "RESEARCH_RUN_NOT_ACTIVE"]);
      assert.equal((await server.inject({ method: "POST", url: "/projects/project-1/tasks/task%3A1/research/pause", payload: { idempotencyKey: "p" },
        headers: { authorization: "Bearer agent", "idempotency-key": "p" } })).statusCode, 404);
    } finally {
      await server.close();
    }
  });

  await assertContractCase("ADR-354/NFR-SEC-001: only the live owner of a research Task records steps, and refusals keep their typed reason", async () => {
    const recorded = [];
    let contract = { action: "work", research: SPECIFICATION };
    let failure;
    const packet = { agentId: "researcher.sub-1a2b", attemptId: "attempt:1",
      task: { workItemId: "task:research", workItemKey: "T-1", workItemVersion: 2, lifecycle: "IN_PROGRESS", scope: { projectId: "project-1", workKind: "investigation" },
        executionContract: { action: "work", research: SPECIFICATION } } };
    const session = { packet, contextReceipt: { receiptId: "receipt:1" } };
    const research = {
      record: async (input) => { if (failure) throw failure; recorded.push(input); return { status: "recorded", step: 2, kind: "brief" }; },
      context: async (input) => { recorded.push(["context", input.part]); return { section: "research", part: input.part, partCount: 1, value: { run: { cursor: 1 } } }; },
    };
    const server = await buildHttpServer({
      authenticator, requestIds: { nextId: () => "request-step" }, correlationIds: { nextId: () => "correlation-step" },
      registerRoutes(instance) {
        registerAgentBridgeRoutes(instance,
          { task: () => packet, executionTask: () => null, update: async () => null, workingSetSession: () => session, contextSession: () => session },
          undefined,
          { project: async () => ({ items: [] }), validate: async () => ({ id: "task:research", projectId: "project-1", executionContract: contract }), submit: async () => null },
          undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
          undefined, undefined, undefined, research);
      },
    });
    const step = (payload, token = "agent") => server.inject({ method: "POST", url: "/agent/v1/research/steps", payload,
      headers: { authorization: `Bearer ${token}` } });
    const body = { step: { kind: "brief", question: "Which cache?", successCriteria: ["Compare three"] }, idempotencyKey: "research-step-1" };
    try {
      const response = await step(body);
      assert.equal(response.statusCode, 201, response.body);
      assert.deepEqual(response.json(), { status: "recorded", step: 2, kind: "brief" });
      assert.deepEqual(recorded.shift(), { projectId: "project-1", taskId: "task:research", agentId: "researcher.sub-1a2b", attemptId: "attempt:1",
        specification: SPECIFICATION, step: body.step, idempotencyKey: "research-step-1" });
      assert.equal((await step(body, "reader")).statusCode, 404, "a read grant records nothing");
      assert.equal((await step({ ...body, extra: 1 })).statusCode, 400);
      assert.equal((await step({ ...body, idempotencyKey: "bad key" })).statusCode, 400);
      assert.equal((await step({ ...body, recipientAgentId: "peer" })).statusCode, 403);
      failure = new ResearchRunError("RESEARCH_RUN_PAUSED");
      assert.deepEqual([(await step(body)).statusCode, (await step(body)).json().code], [409, "RESEARCH_RUN_PAUSED"]);
      failure = new ResearchRunError("RESEARCH_SOURCE_NOT_READ");
      assert.deepEqual([(await step(body)).statusCode, (await step(body)).json().code], [400, "RESEARCH_SOURCE_NOT_READ"]);
      failure = undefined;
      // The research section is read live, and the index names it for a research Task.
      const context = await server.inject({ method: "GET", url: "/agent/v1/task/context?section=research&part=0", headers: { authorization: "Bearer agent" } });
      assert.equal(context.statusCode, 200, context.body);
      assert.deepEqual([context.json().section, recorded.shift()], ["research", ["context", 0]]);
      const index = await server.inject({ method: "GET", url: "/agent/v1/task/context", headers: { authorization: "Bearer agent" } });
      assert.equal(index.json().sections.at(-1).section, "research");
      contract = { action: "work" };
      assert.deepEqual([(await step(body)).statusCode, (await step(body)).json().code], [409, "RESEARCH_TASK_REQUIRED"]);
      assert.deepEqual(recorded, []);
    } finally {
      await server.close();
    }
  });
}
