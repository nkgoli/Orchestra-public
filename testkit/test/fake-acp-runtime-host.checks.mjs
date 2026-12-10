/** Contract case for the scripted ACP host client, run by the runtime scenario. */

import assert from "node:assert/strict";
import { FakeAcpRuntimeHostClient } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks request recording, delivery of a queued event, and iterator completion after closing the client. */
export async function verifyContract() {
  await assertContractCase("FakeAcpRuntimeHostClient scripts requests and ordered observations", async () => {
    const client = new FakeAcpRuntimeHostClient(async ({ method }) => ({ method }));
    assert.deepEqual(await client.request("health", {}), { method: "health" });
    client.emit({ kind: "event", payload: { requestId: "turn-1" } });
    const iterator = client.events()[Symbol.asyncIterator]();
    assert.deepEqual(await iterator.next(), {
      done: false,
      value: { kind: "event", payload: { requestId: "turn-1" } },
    });
    await client.close();
    assert.equal((await iterator.next()).done, true);
    assert.deepEqual(client.requests, [{ method: "health", params: {} }]);
  });
}
