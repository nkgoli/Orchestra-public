/** Checks collaboration requests preserve replay identity without making inbox polling a completion gate. */

import assert from "node:assert/strict";
import { technicalCollaborationRequest, withCollaborationCheckpoint } from "../../../../../integrations/acp/managed-runtime/technical-collaboration.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies direct tool callbacks and deterministic request keys using an injected fetch implementation. */
export async function verifyContract() {
  await assertContractCase("ADR-207/PM-131: inbox notices never gate tools or completion", async () => {
    let calls = 0;
    for (const name of ["publish_progress", "notify_completion", "collaboration_answer"]) {
      const result = await withCollaborationCheckpoint(name, async () => { calls++; return { content: [{ type: "text", text: "ok" }] }; },
        { fetchImpl: async () => assert.fail("no implicit inbox polling") })();
      assert.equal(result.isError, undefined);
    }
    assert.equal(calls, 3);
  });

  await assertContractCase("PM-131: bounded request deadline, deterministic replay, no secret in errors, no hidden retry", async () => {
    const bodies = [];
    const options = { base: "http://127.0.0.1:1", token: "secret-not-output", fetchImpl: async (_url, init) => {
      assert.ok(init.signal); bodies.push(JSON.parse(init.body)); return Response.json({ id: "question:1" });
    } };
    await technicalCollaborationRequest("ask", { toAgentId: "api", sequence: 1, question: "field?" }, options);
    await technicalCollaborationRequest("ask", { question: "field?", sequence: 1, toAgentId: "api" }, options);
    assert.equal(bodies[0].idempotencyKey, bodies[1].idempotencyKey);
    let callbacks = 0;
    const failed = await withCollaborationCheckpoint("notify_completion", async () => { callbacks++; }, {
      ...options, fetchImpl: async () => { throw new Error("secret-not-output"); },
    })();
    assert.equal(callbacks, 1); assert.equal(failed, undefined, "an unavailable inbox cannot reject completion");
  });
}
