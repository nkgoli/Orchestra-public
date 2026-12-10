/** Contract case for the backend-session continuity store. */

import assert from "node:assert/strict";
import { FakeRemoteAgentBackendSessionStore } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Creates a remote AgentBackend session, then saves its next version. */
export async function verifyContract() {
  await assertContractCase("remote continuity fake saves AgentBackend sessions under optimistic versions", async () => {
    const sessions = new FakeRemoteAgentBackendSessionStore();
    const record = {
      session: { sessionId: "session" },
      requestId: "request",
      requestIdempotencyKey: "key",
      version: 1,
    };
    assert.equal(await sessions.create(record), "saved");
    assert.equal((await sessions.load("session")).requestId, "request");
    assert.equal(await sessions.save({ record: { ...record, version: 2 }, expectedVersion: 1 }), "saved");
  });
}
