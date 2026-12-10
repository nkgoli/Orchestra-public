/** Contract case for copied worker results. */

import assert from "node:assert/strict";
import { FakeRemoteWorkerResultWorkspace } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks that captured worker results are defensive byte copies. */
export async function verifyContract() {
  await assertContractCase("FakeRemoteWorkerResultWorkspace returns defensive byte copies", async () => {
    const fake = new FakeRemoteWorkerResultWorkspace();
    fake.setSnapshot({ organizationId: "o", projectId: "p", attemptId: "a" }, {
      workspaceId: "w",
      entries: [{ normalizedRelativePath: "src/a.ts", operation: "added", bytes: new Uint8Array([1]) }],
    });
    const input = {
      organizationId: "o",
      projectId: "p",
      attemptId: "a",
      grant: { grantSha256: "g" },
      projectPackage: { manifestSha256: "m" },
    };
    const first = await fake.captureResult(input);
    first.entries[0].bytes[0] = 9;
    assert.equal((await fake.captureResult(input)).entries[0].bytes[0], 1);
  });
}
